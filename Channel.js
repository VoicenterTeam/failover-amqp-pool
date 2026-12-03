const EventEmitter = require('events').EventEmitter,
      uuid = require('uuid').v4,
      hash = require('object-hash'),
      os = require('os'),
      { Backoff } = require('./backoff'),
      { countSent, countConsumed, countSettled, thrownType } = require('./telemetry/metrics'),
      { publishing, processing } = require('./telemetry/spans')

// message -> the amqplib channel that delivered it; a delivery tag is valid only there
const deliveredOn = new WeakMap();

// how long a dynamic queue lives without a consumer, ms
const DYNAMIC_QUEUE_EXPIRES = 1800000;

// the consumer timeout a quorum queue is declared with, ms
const QUORUM_CONSUMER_TIMEOUT = 7200000;

// the longest wait setTimeout takes, ms; a longer one would fire at once
const MAX_WAIT = 2147483647;

// A process warning that must not throw itself; the same as index.js's. emitWarning throws on a
// value that is neither a string nor an Error, and String() can throw. Node prints an Error's
// warning a tick later, reading its fields: it gets a copy made of strings read here instead.
function warn(value) {
  try {
    if (!(value instanceof Error)) return process.emitWarning(String(value));
    const copy = new Error(String(value.message));
    copy.name = String(value.name);
    const { code, stack } = value;
    if (code) copy.code = String(code);
    if (typeof stack === 'string') copy.stack = stack;
    process.emitWarning(copy);
  } catch {
    process.emitWarning('unprintable value');
  }
}

// The pool's private hook on a Channel: a function it sets under this key, called with true for
// an ack and false for a nack, and with the entry that was published. Not an event, so an app
// cannot listen to it.
const CONFIRM_HOOK = Symbol('confirmHook');
// The key of the pool's refusal mark on an entry. A symbol, so it is not among an entry's keys
// for an app, and `{ ...entry }` still carries it on.
const MARK = Symbol('refusalMark');

class Channel extends EventEmitter {
  #isAlive= false;
  #isConnecting = false;
  #closed = false;
  #checking = null;   // the amqplib channel a create is passively checking a queue on
  #readyEmitted = false;
  #consumingOn = null;
  #retryTimer = null;
  #backoff = new Backoff(() => ({
    interval: this.connection.reconnectInterval,
    max: this.connection.config?.channelRetryMaxInterval ?? 60000,
    jitter: this.connection.config?.retryJitter,
    capWins: true
  }));
  #temporaryQueue = false;
  #createFailure = null;   // the channel error a create in flight holds back for its own report
  #connectionFailure = null;   // the broker's connection close that failed a create in flight
  // amqplib channel -> the messages published on it that the broker has not confirmed (#79)
  #unconfirmed = new WeakMap();
  // amqplib channels this Channel closed itself: their unconfirmed messages are not handed back
  #closedByChannel = new WeakSet();
  #held = new Set();          // the pending Sets of amqplib channels not yet closed
  #confirmWaiters = new Set();   // waitConfirmed() calls, each settled once nothing is held
  #attempts = 0;   // the re-send count resend() gives the send in progress
  #refusals = 0;   // the refusal count resend() carries on to the send in progress
  #mark;           // the pool's refusal mark resend() carries on, as refusals: left out if unset
  constructor(connection, channelConfig) {
    super();
    this.hash = hash(channelConfig)
    this._id = this.#createID();
    this.connection = connection;
    this.amqpChannel = null;
    this.directives = ["ea", "qa"];
    this.exchange = channelConfig?.exchange;
    this.binding = channelConfig?.binding;
    this.queue = channelConfig?.queue || {};
    this.prefetch = false;
    this.topic = channelConfig?.topic || "";
    this.options = channelConfig?.options || {};
    this.alive = false;
    this.msg = channelConfig.msg
    this._cacheAck = [];
    this.autoConsume = channelConfig?.autoConsume || false;
    

    if (channelConfig.hasOwnProperty('prefetch')  && channelConfig.prefetch) {
      const prefetch = parseInt(channelConfig.prefetch);
      this.prefetch = !isNaN(prefetch) ? prefetch : false;
    }
  }
  // The exchange as telemetry names it: the configured one. A per-call exchange that differs is
  // _OTHER, so a caller's props cannot grow a series per value.
  #exchangeName(options){
    const configured = this.exchange?.name;
    return !options?.exchange || options.exchange === configured ? configured : '_OTHER';
  }
  // The queue as telemetry names it; a queue the channel named for itself is temporary
  get #destination(){
    return { name: this.queue?.name, temporary: this.#temporaryQueue }
  }
  get isConsumable(){
    return this.queue && this.queue.name
  }

  get alive(){
    // a failed create already has its retry scheduled; a dead connection re-creates its channels
    // on reconnect; create() does nothing once the channel is closed
    if(!this.#isAlive && !this.#isConnecting && !this.#retryTimer && this.connection.alive)
      this.create();
    return this.#isAlive;
  }
  set alive(isAlive){
    this.#isAlive = isAlive;
    if (!isAlive) this.#backoff.stop();
  }
  // true once close() was called: final, no re-create follows
  get isClosed(){
    return this.#closed;
  }
  // alive without its side effect: reading `alive` re-creates a dead channel
  get isAlive(){
    return this.#isAlive;
  }
  get exchangeOptions(){
    return {
      exclusive: this?.exchange?.options?.exclusive || false,
      durable: this?.exchange?.options?.durable || false,
      autoDelete: this?.exchange?.options?.autoDelete || false,
      alternateExchange : this?.exchange?.options?.alternateExchange
    }
  }
  // The caller's arguments as they are. A quorum queue also gets the consumer timeout, unless the
  // caller set one: a classic queue takes the broker's own (consumer_timeout on 3.13, none on
  // 4.3).
  #queueArguments(given){
    const quorum = given?.['x-queue-type'] === 'quorum';
    if(!quorum || given['x-consumer-timeout'] !== undefined) return given || undefined;
    return { ...given, 'x-consumer-timeout': QUORUM_CONSUMER_TIMEOUT };
  }
  get queueOptions(){
    let messageTtl = 3600000;
    if(this?.queue?.options?.messageTtl === 'none') messageTtl = undefined
    if(Number.isInteger(this?.queue?.options?.messageTtl))
      messageTtl = this?.queue?.options?.messageTtl

    // A queue the channel names for itself would outlive its consumer: it expires after 30
    // minutes unused unless queue.options.expires says otherwise ('none' keeps it). Named
    // queues are as set.
    let expires = this?.queue?.options?.expires;
    if(this.#temporaryQueue){
      if(expires === undefined) expires = DYNAMIC_QUEUE_EXPIRES;
      if(expires === 'none') expires = undefined;
    }

    // A queue the channel names for itself belongs to its connection and is transient; a named
    // queue is durable. A quorum or stream queue is neither exclusive nor transient, so it is
    // declared like a named one. What the caller sets in queue.options is kept.
    const given = this?.queue?.options;
    const type = given?.arguments?.['x-queue-type'];
    const connectionBound = this.#temporaryQueue && type !== 'quorum' && type !== 'stream';
    return {
      exclusive: given?.exclusive ?? connectionBound,
      durable: given?.durable ?? !connectionBound,
      arguments: this.#queueArguments(given?.arguments),
      noAck: !this.prefetch,
      expires,
      messageTtl: messageTtl ,
      deadLetterExchange: this?.queue?.options?.deadLetterExchange,
      deadLetterRoutingKey: this?.queue?.options?.deadLetterRoutingKey,
      maxLength: this?.queue?.options?.maxLength,
      maxPriority: this?.queue?.options?.maxPriority,
      overflow: this?.queue?.options?.overflow,
      queueMode: this?.queue?.options?.queueMode,
      autoDelete: this?.queue?.options?.autoDelete,
      consumerTag: this?.queue?.options?.consumerTag,
      noLocal: this?.queue?.options?.noLocal
    }
  }
  // Final: no read, retry, reconnect or create in flight brings the channel back. Resolves true
  // when amqplib closed its channel or there was none to close, false when close() rejected: the
  // channel is already closed, so no 'close' event will come.
  close(){
    this.#closed = true;
    clearTimeout(this.#retryTimer);
    this.#retryTimer = null;
    this.#backoff.stop();
    const wasAlive = this.#isAlive;
    this.#isAlive = false;
    if(wasAlive) this.emit('info', {message: `Channel closed`, id: this._id})
    // a create in flight has its amqplib channel too: it must not outlive the close
    if(!this.amqpChannel || !(wasAlive || this.#isConnecting)) return Promise.resolve(true);
    this.#closedByChannel.add(this.amqpChannel);
    try {
      return Promise.resolve(this.amqpChannel.close()).then(() => true, () => false);
    } catch (error) {
      return Promise.resolve(false);   // already closed
    }
  }
  // The broker closed the connection while a create is in flight: the Connection reports that
  // refusal once, so the create it fails adds no error of its own (#74)
  _connectionRefused(error){
    if (this.#isConnecting) this.#connectionFailure ??= error;
  }
  #createID(){
    return `${os.hostname}.${uuid()}`
  }
  async #createChannel(){
    if (this.connection.alive) {
      this.#isConnecting = true;
      return this.connection.amqpConnection.createConfirmChannel()
        .then((amqpChannel) => {
          if (this.#closed) {
            // closed while it was being created: nothing is waiting for this channel
            amqpChannel.on('error', () => {});
            try { Promise.resolve(amqpChannel.close()).catch(() => {}); } catch (e) {}   // closed
            throw new Error('channel closed while it was being created');
          }
          this.#trackConfirms(amqpChannel);
          let old_id = this._id;
          this._id = this.#createID();
          // set before the event: a listener that closes the channel must find it to close
          this.amqpChannel = amqpChannel;
          this.emit('info', {message: `Channel created`, id: this._id, old_id})
          // a replaced amqplib channel can still close or error late; only the current one counts
          // the expected 404 closes the checking channel, and that close is not news either
          let expectedClose = false;
          this.amqpChannel.on('close', () => {
            if (amqpChannel !== this.amqpChannel) return;
            this.alive = false;
            if (expectedClose) return;
            this.emit('close')
          });
          this.amqpChannel.on('error', (err) => {
            if (amqpChannel !== this.amqpChannel) return;
            this.alive = false;
            // the 404 the create's own checkQueue draws for a missing queue: the create declares
            // it next, so it is not an error. Any other 404 on this channel still is.
            if (err?.code === 404 && this.#checking === amqpChannel) {
              expectedClose = true;
              this.emit('info', {
                message: 'queue not found, declaring it',
                queue: this.queue?.name, channelId: this._id
              });
              return;
            }
            // a create in flight reports its failure once, from its catch: the call this error
            // refused rejects there. Held back here in case the create goes on (see finally).
            if (this.#isConnecting) {
              this.#createFailure ??= err;
              return;
            }
            this.emit('error', err);
          });

          if (this.prefetch) {
            return this.amqpChannel.prefetch(this.prefetch);
          }

          return amqpChannel;
        })
      }
      else {
        this.emit('error', { message: 'my connection is dead!!!'})
        throw new Error('my connection is dead!!!')
      }
  }
  create() {
    if (this.#closed) return;
    clearTimeout(this.#retryTimer);
    this.#retryTimer = null;
    // the channel is down from here until the create succeeds: an earlier success's 30 s timer
    // must not reset the count while it hangs
    this.#backoff.stop();
    this.#createFailure = null;
    let created = false;
    this.#createChannel()
    .then(() => {
          if (this?.exchange?.name && this?.exchange?.type) {
            const { name, type } = this.exchange;
            const asserted = this.amqpChannel.assertExchange(name, type, this.exchangeOptions);
            return asserted.catch( error => {
              if(error.code === 406 && error.classId === 40){
                this.emit('info', {message: `Durable Escape for connect`})
                // the escape recovers from this error: it is reported here, not lost to a
                // later failure
                if (this.#createFailure) this.emit('error', this.#createFailure);
                this.#createFailure = null;
                return this.#createChannel();
              }
              // a close() rejects the pending assert: not an error to report
              if (this.#closed) return;
              throw error;   // the create's catch reports it, once
            });
          }
          if (this?.exchange?.name) {
            return this.amqpChannel.checkExchange(this.exchange.name);
          }
          return true;
        })
        .then(() => {
          if(this.isConsumable){
            return this.#createQueue(this.queue.name, this.queueOptions)
          }
          return true;
        })
        .then(() => {
          // a dynamic queue is bound by its first consume; a new connection lost it with the old
          const bind = this?.binding?.enabled || this.#temporaryQueue;
          if (bind && this?.queue?.name && this?.exchange?.name) {
            return this.#bindQueue(this.queue.name, this.exchange.name,
              this?.binding?.pattern || '', this?.binding?.options || {});
          }
          return true;
        })
        .then(() => {
          created = true;
          return true;
        })
        .catch((err) => {
          if (this.#closed) return;   // its create was cut short by the close: no error to report
          // a connection the broker closed rejects the call with a generic error; the refusal
          // was the connection's, and the Connection reported it
          const refused = this.#connectionFailure;
          if (!refused) this.emit('error', {message: 'cant establish a channel', err: err});
          this.emit('info', {
            message: 'channel create failed', channelId: this._id,
            queue: this.queue?.name, exchange: this.exchange?.name,
            error: (refused ?? err)?.message
          });
          this.alive = false;
          return this.connection
        }).finally( _ => {
          this.#isConnecting = false;
          this.#connectionFailure = null;
          // an error the create held back and then went on past (a recovered durable escape)
          const held = this.#createFailure;
          this.#createFailure = null;
          clearTimeout(this.#retryTimer);
          this.#retryTimer = null;
          // close() closed the amqplib channel: no 'ready', no retry (create() refuses it)
          if (this.#closed) return;
          if (!created) {
            if (this.amqpChannel) this.#closedByChannel.add(this.amqpChannel);
            try { this.amqpChannel?.close()?.catch?.(() => {}); } catch (e) {}   // already closed
            // retry while the connection is up; a dead connection re-creates its channels on
            // reconnect. The wait doubles per consecutive failure, with jitter, up to
            // channelRetryMaxInterval.
            if (this.connection.alive) {
              const delay = this.#backoff.next();
              this.#retryTimer = setTimeout(() => {
                this.#retryTimer = null;
                if (this.connection.alive) this.create();
              }, delay);
              this.#retryTimer.unref?.();
            }
            return;
          }
          if (held) this.emit('error', held);
          this.alive = true;
          this.#backoff.succeeded();
          this.emit('info', {message: 'channel created', id: this._id})
          // 'ready' fires once per Channel; a re-create emits 'recreated' so 'ready' listeners
          // that attach 'message' handlers do not stack up
          const event = this.#readyEmitted ? 'recreated' : 'ready';
          this.#readyEmitted = true;
          this.emit(event, this);
          // a channel that was consuming resumes on the new amqplib channel
          if(this.autoConsume || this.#consumingOn) this.consume()
        });
  }
  // Holds what is published on this amqplib channel until the broker confirms it. Prepended, so
  // it runs before amqplib's own 'close' listener, which fails each pending confirm callback:
  // the pending messages come back in one event, and those callbacks find nothing left.
  #trackConfirms(amqpChannel){
    const pending = new Set();
    this.#unconfirmed.set(amqpChannel, pending);
    this.#held.add(pending);
    // amqplib emits a channel's own error (404, 406, ...) just before its 'close'; a connection
    // that closes closes its channels with none
    let failure = null;
    amqpChannel.on('error', (err) => { failure = err; });
    amqpChannel.prependListener('close', () => {
      const entries = [...pending];
      pending.clear();
      this.#held.delete(pending);
      this.#settleWaiters();
      const cause = failure && { code: failure.code, message: failure.message };
      if (!this.#closedByChannel.has(amqpChannel)) return this.#handBack(entries, 'closed', cause);
      // A close this Channel asked for. Answered over a live connection, the broker has every
      // message published before it, and amqplib dropped the acks that came while the channel
      // closed: nothing comes back. A connection that failed first closed the channel instead,
      // and marks itself down in the same turn: decided on the next tick, those come back.
      process.nextTick(() => {
        if (!this.connection.alive) this.#handBack(entries, 'closed', cause);
      });
    });
  }
  // The confirm callback amqplib gets with the message: an ack forgets it, a nack hands it
  // back. Neither does anything once the message has left the set.
  #confirmed(pending, entry){
    return (err) => {
      if (!pending.delete(entry)) return;
      this.#settleWaiters();
      if (err) this.#handBack([entry], 'nack');
      // the pool counts the broker's nacks in a row (#107). Its hook runs after the hand-back,
      // and a throw is a process warning: it never reaches amqplib's callback
      try {
        this[CONFIRM_HOOK]?.(!err, entry);
      } catch (hookError) {
        warn(hookError);
      }
    };
  }
  // Sends the message to amqplib with its confirm callback; tracked only once amqplib took it
  #sendTracked(entry, send){
    const pending = this.#unconfirmed.get(this.amqpChannel);
    const result = send(pending ? this.#confirmed(pending, entry) : undefined);
    pending?.add(entry);
    return result;
  }
  #markField(){
    return this.#mark === undefined ? {} : { [MARK]: this.#mark };
  }
  // Sends a handed-back entry again, as publish() or sendToQueue() sent it the first time, and
  // throws as they do. Its next hand-back carries attempts + 1, so the pool can cap re-publishes
  // per message.
  resend(entry){
    const method = entry?.method;
    if (method !== 'publish' && method !== 'sendToQueue') {
      throw new TypeError("resend: entry must be an 'unconfirmed' entry, with method 'publish' " +
        "or 'sendToQueue'");
    }
    this.#attempts = (Number.isInteger(entry.attempts) ? entry.attempts : 0) + 1;
    this.#refusals = Number.isInteger(entry.refusals) ? entry.refusals : 0;
    this.#mark = entry[MARK];
    try {
      if (method === 'publish') return this.publish(entry.msg, entry.topic, entry.props);
      return this.sendToQueue(entry.queue, entry.msg, entry.props);
    } finally {
      this.#attempts = 0;
      this.#refusals = 0;
      this.#mark = undefined;
    }
  }
  // Runs what follows a send. A listener's throw is reported as 'error', or with no 'error'
  // listener (or one that throws too) as a process warning; it never reaches the caller, who
  // would take the written message for a failed one and send it again.
  #afterSend(fn){
    try {
      fn();
    } catch (err) {
      try {
        if (this.listenerCount('error') === 0) return warn(err);
        this.emit('error', err);
      } catch (again) {
        warn(again);
      }
    }
  }
  #heldCount(){
    let count = 0;
    for (const pending of this.#held) count += pending.size;
    return count;
  }
  #settleWaiters(){
    if (this.#confirmWaiters.size === 0 || this.#heldCount() > 0) return;
    for (const settle of [...this.#confirmWaiters]) settle();
  }
  // Resolves, never rejects, with the messages still unconfirmed once nothing is held (then [])
  // or ms has passed, each with reason 'timeout'. Those leftovers are released: no later
  // confirm or close hands them back, so the caller owns them.
  waitConfirmed(ms = 5000){
    if (!Number.isInteger(ms) || ms < 0 || ms > MAX_WAIT) {
      const got = typeof ms === 'number' ? ms : typeof ms;
      throw new TypeError(`waitConfirmed: ms must be a whole number from 0 to ${MAX_WAIT}, ` +
        `got ${got}`);
    }
    if (this.#heldCount() === 0) return Promise.resolve([]);
    return new Promise((resolve) => {
      const settle = () => {
        clearTimeout(timer);
        this.#confirmWaiters.delete(settle);
        const left = [];
        for (const pending of this.#held) {
          left.push(...pending);
          pending.clear();
        }
        resolve(left.map(entry => ({ ...entry, reason: 'timeout', cause: null })));
        this.#settleWaiters();
      };
      const timer = setTimeout(settle, ms);
      this.#confirmWaiters.add(settle);
    });
  }
  // On the next tick: a listener runs after amqplib and this Channel have handled the close or
  // the confirm, and its throw cannot cut that handling short. The info says it happened even
  // when nothing listens to 'unconfirmed'.
  // A nack, or a close with the channel's own error, is the broker refusing the message: each
  // counts one in refusals. A connection that closes refuses nothing.
  #handBack(entries, reason, cause = null){
    if (entries.length === 0) return;
    const refused = reason === 'nack' || cause !== null;
    const handed = entries.map(entry =>
      ({ ...entry, refusals: entry.refusals + (refused ? 1 : 0), reason, cause }));
    const info = {
      message: 'unconfirmed messages handed back', count: handed.length, reason, cause,
      channelId: this._id
    };
    process.nextTick(() => {
      this.emit('info', info);
      this.emit('unconfirmed', handed);
    });
  }
  #createQueue(queue, options){
      // the amqplib channel whose passive check is in flight: its 404 is the expected answer
      const checked = this.amqpChannel;
      this.#checking = checked;
      return checked.checkQueue(queue).finally(() => {
        if (this.#checking === checked) this.#checking = null;
      }).then(assertion => {
          if(assertion.queue){
            this.queue.name = assertion.queue;
            return true;
          }

        }).catch(err => {
            if(err.code === 404){
                return this.#createChannel()
                  .then(_ => this.amqpChannel.assertQueue(queue, options))
                  .then((assertion) => {
                    this.emit('info', `queue ${assertion.queue} created`)
                    return true;
                  });
            }
            // the create's catch reports it, once
            throw err;
        })
  }
  #bindQueue(queue, exchange, pattern = '', options = {}){
    if(Array.isArray(options)){
      // all of them, so a refused bind reaches the caller's catch
      return Promise.all(options.map( header =>
        this.amqpChannel.bindQueue(queue, exchange, pattern, header)));
    }else {
      return this.amqpChannel.bindQueue(queue, exchange, pattern, options);
    }
  } 
  publish(msg, topic = this.topic, options = this.options) {
    if (msg) {
      if(msg instanceof Object){
        Object.assign(msg, this.msg);
        msg = JSON.stringify(msg)
      }
      // the channel's own defaults are copied, so ids and timestamps are not kept on them
      if(options === this.options) options = { ...options };
      options.messageId = options?.messageId || uuid();
      options.timestamp = options?.timestamp || Math.round(new Date().getTime()/1000);
      if (this.alive) {
        let message = Buffer.from(msg);
        const exchange = options.exchange || this.exchange.name;
        const named = this.#exchangeName(options);
        const entry = {
          method: 'publish', msg, topic, props: { ...options }, attempts: this.#attempts,
          refusals: this.#refusals, ...this.#markField()
        };
        try {
          this.#sendTracked(entry, confirmed =>
            publishing(this.connection.url, named, options, withContext =>
              this.amqpChannel.publish(exchange, topic || "", message, withContext, confirmed)));
        } catch (error) {
          countSent(this.connection.url, named, thrownType(error));
          throw error;
        }
        // amqplib has the message: a listener's throw from here on is not a failed publish
        this.#afterSend(() => {
          this.emit("info", {
            message: 'message published', options: options,
            exchange: options.exchange || this.exchange, url: this.connection.safeUrl
          })
          countSent(this.connection.url, named);
        });
      } else {
        countSent(this.connection.url, this.#exchangeName(options), 'channel_dead');
        this.emit('error', {
          message: 'channel is dead!', channelId: this._id,
          queue: this.queue?.name, exchange: this.exchange?.name
        })
        throw new Error('Channel is dead!')
      }
    }
  }
  consume(queue = this.queue.name) {
    // a backup connection publishes only: a consumer there would strand what is published on it
    if (this.connection.config?.backup === true) {
      return this.emit('error', {
        message: 'consume refused on a backup connection', channelId: this._id,
        queue: this.queue?.name
      });
    }
    if (this.alive) {
      if(!this.isConsumable){
        this.emit('info', {message: 'consume queue name is missing creating dynamic queue' })
        this.#temporaryQueue = true;
        // it names the queue itself, so it declares it directly: a passive check of a new name
        // gets a 404 that closes the channel, and the consume would find the channel dead
        const dynamicName = `${this._id}:${os.hostname}`;
        this.amqpChannel.assertQueue(dynamicName, this.queueOptions).then( asserted => {
          const name = asserted?.queue;
          if(!name){
            this.emit('error', {message: 'dynamic queue has no name', channelId: this._id})
            return;
          }
          this.queue.name = name
          this.emit('info', `Queue created dynamic: ${this.queue.name}`)
          // returned, so a refused bind reaches the catch below as an error event
          const bound = this.#bindQueue(this.queue.name, this.exchange.name,
            this?.binding?.pattern || '', this?.binding?.options || {});
          return Promise.resolve(bound).then( () => {
            this.emit('info', {message: `consume from queue: ${this.queue.name}`})
            this.consume();
          });
        }).catch(e => {
          this.emit('error', e)
        })
      }else {
        // already consuming here: the same consumerTag twice would make the broker close the
        // channel
        if (this.#consumingOn === this.amqpChannel) return;
        const amqpChannel = this.amqpChannel;
        this.#consumingOn = amqpChannel;
        this.emit('info', {message: `consume started on queue: ${queue}`})
        this.amqpChannel.consume(this.queue.name, (m) => {
          if (m == null) {
            // a replaced channel's late cancel: the current channel is not its to close
            if (amqpChannel !== this.amqpChannel) return;
            // the broker cancelled the consumer: close what is left of the channel and re-create
            // it. A close() that rejects or throws means it is already closed, which is the aim.
            this.#closedByChannel.add(amqpChannel);
            try { Promise.resolve(amqpChannel.close()).catch(() => {}); } catch (e) {}
            if (!this.#isConnecting) this.create();
            this.emit('error', {
              message: 'Message is null', channelId: this._id,
              queue: this.queue?.name, exchange: this.exchange?.name
            })
          } else {
            deliveredOn.set(m, amqpChannel);
            m.properties.channelId = this._id;
            if(!m.properties.messageId) m.properties.messageId = uuid();
            if(!m.properties.timestamp)
              m.properties.timestamp = Math.round(new Date().getTime()/1000);
            m.properties.queue = this.queue.name;
            
            countConsumed(this.connection.url, this.#destination);
            processing(this.connection.url, this.#destination, m, () => {
              this.emit('message', m);
              this.emit('channelMessage', m)
            });
          }
        }, {consumerTag: this._id}).catch(err => {
          this.emit('error', {
            message: 'consume failed', channelId: this._id,
            queue: this.queue?.name, error: err?.message
          });
        });
      }
    } else {
      this.emit('error', {
        message: 'channel is dead!', channelId: this._id,
        queue: this.queue?.name, exchange: this.exchange?.name
      })
    }
  }

  ack(msg) {
    if (msg) {
      let messageId = msg?.properties?.messageId || msg?.messageId;
      let timestamp = msg?.properties?.timestamp || msg?.timestamp;
      let deliveryTag = msg?.fields?.deliveryTag;
      if(!this.alive){
        this.emit('error', {
          message: 'channel is dead!', channelId: this._id,
          queue: this.queue?.name, exchange: this.exchange?.name
        });
      }
      else if(this.#isStale(msg, 'ack')) return false;
      else if(deliveryTag){
        this.amqpChannel.ack(msg);
        countSettled(this.connection.url, 'ack', this.#destination);
        return true;
      }else {
        this.emit('error', {
          message: `DELIVERY TAG NOT FOUND ${messageId}`, channelId: this._id,
          queue: this.queue?.name, exchange: this.exchange?.name, messageId
        });
      }
    }
    return false;
  }

  nack(msg) {
    if (msg) {

      let deliveryTag = msg?.fields?.deliveryTag;

      if (this.alive && deliveryTag && !this.#isStale(msg, 'nack')) {
        this.amqpChannel.nack(msg);
        countSettled(this.connection.url, 'nack', this.#destination);
        return true;
      }
    }
    return false;
  }

  // The message came on an amqplib channel that has since been replaced. Its delivery tag is
  // unknown on the current one (RabbitMQ would close it with 406 PRECONDITION_FAILED), and the
  // broker already requeued the message when the old channel closed, so the ack is dropped.
  #isStale(msg, op) {
    const from = deliveredOn.get(msg);
    if (!from || from === this.amqpChannel) return false;
    this.emit('info', {
      message: `stale ${op} dropped`,
      messageId: msg.properties?.messageId,
      channelId: msg.properties?.channelId,
      reason: 'delivered on a previous channel, the broker requeued it'
    });
    return true;
  }

  hasCachedAck() {
    return this._cacheAck.length > 0;
  }

  // options: amqplib's sendToQueue options (headers, persistent, ...), passed on as given. They
  // are copied before the trace context joins their headers, so the caller's object stays as is.
  sendToQueue(queue, msg, options) {
    if (!this.alive) {
      countSent(this.connection.url, undefined, 'channel_dead');
      this.emit('error', {
        message: 'channel is dead!', channelId: this._id,
        queue: this.queue?.name, exchange: this.exchange?.name,
      })
      throw new Error('Channel is dead!')
    }
    if(msg instanceof Object){
      Object.assign(msg, this.msg);
      msg = JSON.stringify(msg)
    }
    const entry = {
      method: 'sendToQueue', queue, msg, props: options && { ...options },
      attempts: this.#attempts, refusals: this.#refusals, ...this.#markField()
    };
    const content = Buffer.from(msg)
    // the default exchange has no name; telemetry names it amq.default
    try {
      // no options and no SDK: publishing hands back undefined, and amqplib gets undefined
      // options, as it got no options before, then the confirm callback
      this.#sendTracked(entry, confirmed =>
        publishing(this.connection.url, undefined, options, withContext =>
          this.amqpChannel.sendToQueue(queue, content, withContext, confirmed)));
    } catch (error) {
      countSent(this.connection.url, undefined, thrownType(error));
      throw error;
    }
    countSent(this.connection.url, undefined);
  }
}
Channel.CONFIRM_HOOK = CONFIRM_HOOK;
Channel.MARK = MARK;
module.exports = Channel;