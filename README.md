# Failover AMQP Pool Client

A robust AMQP client with connection pooling, automatic failover, and Winston transport support.

## Features

- Multiple connection support with automatic failover
- Channel pooling and management
- Automatic reconnection on connection failures
- OpenTelemetry metrics and spans
- Winston transport integration
- Support for different message publishing strategies
- Configurable queue and exchange settings
- Flexible message consumption patterns

## Changes in 4.3.1

A fix for publishers with a backup broker. No option or default changes from 4.3.0.

- **The return to main starts over after a broker restart** (#116, #117). In 4.3.0 a main
  connection that closed and connected again kept the trial-return wait, which may have doubled up
  to 16 times `returnAfterMs`. Now that reconnect starts the trial state over: publishing returns
  `returnAfterMs` after main is alive again, and a return before the reconnect no longer counts
  toward the doubling.
  - **Measured** in the #108 stall rig, with the default `returnAfterMs` of 60 s: 4.3.0 returned
    247 s after the broker came back, 4.3.1 71.4 s (60.0 s after the publisher's reconnect).
  - **What does not start it over:** a main connection's first connect, a channel re-created on a
    main connection that stayed up, and a backup connection that reconnects.
  - **Several main connections:** any one of them that closes and connects again starts it over,
    even while another stays connected.
  - **Unchanged:** while main stays connected and keeps nacking, each return still waits twice as
    long, up to 16 times. See [Backup broker (publishing only)](#backup-broker-publishing-only).
- **`test/stall-rig/`** (#118): the manual broker-stall rig from #108. `npm test` does not run it,
  and it is not in the package.

## Changes in 4.3.0

Reconnect timing changes for every user. Read the first point before you upgrade.

- **Retry waits back off with jitter, and never give up** (#107, #109, #110).
  - **Reconnect:** a reconnect after a failed connect or a closed connection no longer waits a fixed
    1.5 s. The wait doubles with each consecutive failure and varies by `retryJitter` (default
    0.25): about 1.5 to 2.5 s, 3 to 5, 6 to 10, 12 to 20, 24 to 40, then 36 to 60 s. After a broker
    comes back from a long outage, the reconnect can come up to 60 s later than on 4.2.0. It is
    never below `reconnectInterval`.
  - **Channel create retry:** it already doubled from 1.5 s on 4.2.0. Three things change: it now
    carries the same jitter; its cap, `channelRetryMaxInterval`, defaults to 60000 instead of 30000;
    and its count starts over only after a create has stayed up for 30 s, where 4.2.0 started over
    on any successful create. So a channel whose creates keep failing after short successes keeps
    backing off.
  - **Attempts:** there is no limit on attempts, as before. A reconnect's count also starts over
    only after the connection has stayed up for 30 s.
  - **Options:** new `reconnectMaxInterval` (default 60000) and `retryJitter` (default 0.25).
  - **Unchanged from 4.2.0:**
    - a reconnect never waits less than `reconnectInterval`;
    - a channel create retry never waits more than `channelRetryMaxInterval`;
    - a value given as a numeric string is read as a number.
  - **Closest to the 4.2.0 timing:** set `retryJitter: 0`, `reconnectMaxInterval` equal to
    `reconnectInterval` and `channelRetryMaxInterval: 30000`. That gives the reconnect exactly (a
    fixed `reconnectInterval`), and the channel retry exactly for consecutive failures (1.5, 3, 6,
    12, 24, 30 s). It cannot bring back the channel count starting over after a short success; no
    option does. See [Reconnect waits](#reconnect-waits).
- **A backup broker, for publishing only** (#107, #111). Mark a connection `backup: true`. The
  values below are the defaults of `failover: { nacks, downMs, returnAfterMs }` on the backup
  connection.
  - **Normal running:** publishing uses only the other ("main") connections.
  - **Failover:** publishing moves to the backup after 20 broker nacks in a row of new messages, or
    30 s with no working main channel. It also moves when a main message reaches the refusal cap
    while main has acked nothing since that message was first refused. Every trigger needs an alive
    backup channel. Messages waiting in the cache move too, to the backup channel with the same
    exchange.
  - **Return:** publishing goes back to main by itself once main has been healthy for 60 s. If it
    has to fail over again soon after, each return waits twice as long, up to 16 times. If the
    backup goes down while main works, publishing returns at once.
  - **Consumers never fail over:** a consuming channel on a backup connection is refused.
  - **Without a backup,** publishing, the cache and the 5-refusal drop are as in 4.2.0. Messages
    left on the backup after a return are for a broker shovel to move. See [Backup broker
    (publishing only)](#backup-broker-publishing-only).
- **An `'alert'` event** (#111). It only reports; nothing stops retrying because of it.
  - `channel down` fires once a channel has been down for 30 s, with or without a backup.
  - `publisher failover` and `publisher return` fire when there is a backup.
  - See [Alerts](#alerts), which also describes the
    `amqp_pool.channel.count{amqp_pool.state="down"}` alarm.

## Changes in 4.2.0

- `stop()` takes a `closeTimeout` option (ms, default 5000): past it, a connection whose close
  the broker never answers has its socket destroyed and is removed, with an `'info'` event
  `{ message: 'connection close timed out', url, closeTimeout }`. Before, `stop()` could stay
  pending forever. See [stop() waits for confirms](#stop-waits-for-confirms).

## Changes in 4.1.0

- `channel.ack()` and `channel.nack()` return `true` when they handed the message to amqplib and
  `false` when they dropped it (a stale message after a re-create, a dead channel, no delivery
  tag, or no message). The `'stale ack dropped'` event is unchanged. `amqp.ack()` and
  `amqp.nack()` still return nothing. See [Message Acknowledgement](#message-acknowledgement).

## Changes in 4.0.x

- `stop()` now ends every retry: a connection that is down or still connecting is disconnected and
  not retried, `stop()` removes every connection, and an `'error'` during teardown no longer throws.
- `index.d.ts` is a module (`export =`), declared in package.json's `types`: the config types,
  `Channel` and `Connection` are in the `AMQPPool` namespace, `stop()` takes no callback and
  returns a promise, and `sendToQueue(queue, msg, options?)` is typed. See
  [TypeScript](#typescript).
- `publish()` after `stop()` throws `Error('Pool is stopped')` with `code: 'POOL_STOPPED'`, as
  `start()`, `addConnection()`, `createConnection()` and `createChannel()` do. In 3.x it cached
  the message, sent nothing and gave no signal. The pool stops itself on SIGINT, so an app that
  keeps publishing after Ctrl-C or a process-manager stop must catch the throw.
- `winston-transport` is an optional peer dependency, needed only for the Winston transport.
  `nanoid` is no longer a dependency; nothing used it.

## Queue defaults and RabbitMQ 4.3

Queue declarations changed so a pool declares from nothing on RabbitMQ 4.3, which refuses a
transient queue that is not exclusive (`transient_nonexcl_queues`: the broker closes the
connection with `541 INTERNAL_ERROR`). Before, every queue defaulted to `durable: false`.

- A named queue is declared `durable: true` unless `queue.options.durable` says otherwise.
- A dynamic queue (no `queue.name`, the pool names it) is declared `exclusive: true` and
  `durable: false` (`exclusive: false, durable: true` for a quorum or stream queue), with the
  30 minute `x-expires` kept. `queue.options.durable` and `queue.options.exclusive` are
  honoured when set, on either kind. A dynamic stream needs more options, see below.
- `x-consumer-timeout: 7200000` is a default argument for quorum queues only
  (`arguments['x-queue-type'] === 'quorum'`), added when your `arguments` do not set it. A classic
  queue gets no default argument and your `arguments` go to the broker as given.
  On 3.13 a classic queue now takes the broker's `consumer_timeout` (30 minutes unless the broker
  sets another), where the argument made it 2 hours. On 4.3 a classic queue has no consumer
  timeout either way. `prefetch` (per consumer) is unchanged.

Migrating:

- **An existing named queue keeps working.** The pool checks a named queue first and declares it
  only when the broker answers 404, so a transient queue that already exists is not redeclared as
  durable (no `406 PRECONDITION_FAILED`). It breaks when the queue is deleted and the pool declares
  it again: it comes back durable, and any other client that declares that name with
  `durable: false` is then refused with 406. Declare it durable there, or keep it transient here
  with `queue.options.durable: false` (3.13 only: 4.3 refuses it by default).
- **An explicit `durable: false` on a named queue** is still honoured. On 4.3 it needs
  `exclusive: true`, or the broker closes the connection when the pool declares it.
- **A dynamic queue goes with its connection, and a reconnect loses messages.** After a
  reconnect the channel declares it again under the same name, binds it (`binding.enabled` or
  not) and consumes, but it is empty. Lost: messages that were delivered and not acked on the old
  connection, messages that were ready in the queue, and anything published while the pool was
  down, since no queue existed for it. (Before, the queue outlived the connection and the broker
  redelivered the unacked ones.) Within one connection (a channel re-create) the queue stays. If
  the broker still holds the old connection when the pool reconnects, the check of the queue
  answers `405 RESOURCE_LOCKED`, the create fails with `'cant establish a channel'` and is retried
  until the broker drops the old connection. Set `queue.options.exclusive: false` to keep a
  dynamic queue across connections; on 4.3 it needs `durable: true` as well.
- **A missing queue is not an `'error'`.** The check that finds no queue (`404 NOT_FOUND`) before
  the pool declares it, on a reconnect of a dynamic queue or the first declare of a named one, is
  an `'info'` event `{ message: 'queue not found, declaring it', queue, channelId }`. Any other
  404 (a publish to a deleted queue, a refused bind) is still an `'error'`. The close that 404
  causes on the checking channel is not a `'close'` either: nothing reaches the app for it. A
  real channel close still emits `'close'`.
- **A dynamic quorum or stream queue** cannot be exclusive or transient (the broker refuses it
  with 406), so a dynamic queue whose `arguments` set `x-queue-type` to `'quorum'` or `'stream'`
  defaults to `exclusive: false, durable: true`, as a named queue does. An explicit
  `queue.options.exclusive` or `durable` still wins.
  - A dynamic **quorum** queue needs no other option. It keeps the 30 minute `x-expires`, so
    the broker removes it after 30 minutes without a consumer (`expires: 'none'` keeps it).
  - A dynamic **stream** needs `messageTtl: 'none', expires: 'none'`. A stream refuses both
    `x-expires` and `x-message-ttl`, which the pool sends by default, so with the defaults, or
    with only one of the two set to `'none'`, the broker answers 406 (`invalid arg 'x-expires'`
    or `invalid arg 'x-message-ttl'`; checked on 3.13 and 4.3). A stream never expires, so it
    stays on the broker, and on every restart of the app a new dynamic stream is added, until it
    is deleted. Set its retention yourself in `arguments`, for example `'x-max-age': '1D'` or
    `'x-max-length-bytes'`, or give it a `queue.name` and keep one stream.

  ```javascript
  queue: { options: { messageTtl: 'none', expires: 'none',
                      arguments: { 'x-queue-type': 'stream', 'x-max-age': '1D' } } }
  ```

## Breaking changes in 4.0.0

- `@pm2/io` is gone, and with it the pm2 metrics (`[AMQP_POOL] [host]rabbit_*`). Metrics and
  spans go through `@opentelemetry/api`, a peer dependency (see [Telemetry](#telemetry)): the app
  installs it itself (`npm install @opentelemetry/api`), else loading the package fails with
  `Cannot find module '@opentelemetry/api'`. Nothing is recorded until the app starts an
  OpenTelemetry SDK.
- Loading the package no longer adds `@pm2/io`'s `uncaughtException` and `unhandledRejection`
  listeners. Its rejection listener only logged, so an app that relied on it to survive an
  unhandled rejection now exits, Node's default. Load `@pm2/io` in the app to keep it. A failed
  connect or a connection error that no `'error'` listener hears, or whose listener throws, does
  not exit: it is a process warning, as on SIGINT, and the pool keeps reconnecting.
- `connection.metrics` and `channel.metrics` are gone. `channel.isAlive` reads the state
  without the re-create that reading `alive` starts.
- amqplib 2.3.1 (from 0.10), Node 18 or newer. `heartbeat: 0` still means the server's value.
  A publish whose headers table is over 64 KiB throws a `RangeError`; the pool reports it as an
  `'error'` and does not cache the message for retry.
- A publish under a tracer SDK sends a copy of its options whose `headers` carry `traceparent`
  (and `tracestate`), as the app's propagator writes them.

## Breaking changes in 3.0.0

> Use 3.0.1 or later. The 3.0.0 on npm was packed from an earlier tree and lacks the channel
> retry backoff, the credential-free urls and the credential encoding described below.

- `'ready'` fires once per channel, on its first successful create. Recovery (a re-create after
  the channel or its connection closed) emits the new `'recreated'` event instead. Code that
  used `'ready'` as a "back up" or health signal must also listen to `'recreated'`
  (see [Health flag](#health-flag)).
- A channel that was consuming re-consumes by itself after a re-create, and `consume()` is
  idempotent per amqplib channel. A consumer that deliberately stopped consuming after a
  re-create now resumes.
- `ack()`/`nack()` of a message delivered on a previous channel is dropped with an `'info'`
  event `{ message: 'stale ack dropped' | 'stale nack dropped', messageId, channelId, reason }`,
  on both the channel and the pool.
- `'channel is dead!'` and `'Message is null'` errors carry `{ message, channelId, queue, exchange }`,
  and `'DELIVERY TAG NOT FOUND ...'` errors the same plus `messageId`, instead of the `Channel`
  object (the `channel`, `m` and `msg` keys are gone).
- URLs in emitted events (`url` in connection `'info'`/`'error'`/`'close'` events and in
  `'message published'` info, the pool `'close'` and `'connection'` event argument) no longer
  carry the username and password: `amqp://host:port/vhost?...`. `'my connection is dead!!!'`
  errors carry no URL.
- The pool `'close'` argument is that credential-free URL, so it does not match
  `getConnectionIndexByUrl()` (which compares the full URL), and two connections that differ
  only in username or password look the same in events.
- `username`, `password` and `vhost` are URL-encoded for you when the connection URL is built.
  If you encoded them yourself (for example `%2F` for `/`, `%40` for `@`), configure the raw
  value instead: an encoded value is encoded again, the login is refused with `ACCESS_REFUSED`
  (or the vhost is not found) and the pool retries forever. Write `vhost` as `/` for the
  default vhost or `/name`; the leading `/` is optional. For example `vhost: '/%2F'`, the URI
  form of the default vhost, must become `vhost: '/'`. A vhost that is not found surfaces only
  as amqplib's `Expected ConnectionOpenOk; got <ConnectionClose channel:0>` error.
- `'ready'`/`'recreated'` are not emitted when a create fails. A failed create leaves the
  channel not alive, emits an `'info'` event
  `{ message: 'channel create failed', channelId, queue, exchange, error }` (no
  `'channel created'` info), and retries with backoff (see [Channel re-creates](#channel-re-creates)).
- A failed create emits one `'error'`, `{ message: 'cant establish a channel', err }`, where `err`
  is the broker's refusal with its `code` (for example 403 or 406). Before, the refusal reached the
  app as well on its own (the broker's error, once from the channel and once from the queue check,
  or `'cant assert a exchange ...'` for a refused exchange), so code that read `e.code` on those
  reads `e.err.code` on this one. A refusal the create recovers from (a durable exchange that is
  declared otherwise) is still reported once, as the broker's error. A connection that drops
  mid-create can add the channel's `'my connection is dead!!!'` before the wrapper.
- A create the broker fails by closing the connection emits no `'cant establish a channel'`.
  The connection's `'error'`, `{ error, url }`, one per refusal and carrying the url, is the one
  report, and each create on that connection gets the `'channel create failed'` info. A socket
  error or a heartbeat timeout still reports as before: the connection's `{ error, url }` plus
  the create's own `'cant establish a channel'`.

## Installation

```bash
npm install @voicenter-team/failover-amqp-pool
```

## TypeScript

The package ships its types. The module is the pool class, so import it with `import = require`,
or as a default import when `esModuleInterop` is on:

```typescript
import AMQPPool = require('@voicenter-team/failover-amqp-pool');
// or: import AMQPPool from '@voicenter-team/failover-amqp-pool';

const config: AMQPPool.AmqpConfig[] = [{
  connection: { host: 'localhost', port: 5672, username: 'guest', password: 'guest' },
  channel: { exchange: { name: 'my-exchange' } }   // `type` is optional
}];

async function main(): Promise<void> {
  const amqp = new AMQPPool(config);
  amqp.on('ready', (channel: AMQPPool.Channel) => channel.sendToQueue('my-queue', 'hello'));
  await amqp.stop();
}
```

The declarations import `events` and `amqplib` types: install `@types/node` in a TypeScript
project (amqplib ships its own types).

## Basic Usage

```javascript
const AMQPPool = require('@voicenter-team/failover-amqp-pool');

const config = [{
  connection: {
    host: 'localhost',
    port: 5672,
    username: 'guest',
    password: 'guest',
    vhost: '/',
    ssl: false,
    heartbeat: 25
  },
  channel: {
    prefetch: 1,
    exchange: {
      name: 'my-exchange',
      type: 'topic',
      options: {
        durable: true
      }
    },
    queue: {
      name: 'my-queue',
      options: {
        durable: true,
        exclusive: false,
        autoDelete: false
      }
    },
    binding: {
      enabled: true,
      pattern: 'routing.key.*',
      options: {
        headers: {}
      }
    }
  }
}];

const amqp = new AMQPPool(config);

// Handle events
amqp.on('error', console.error);
amqp.on('info', console.log);
amqp.on('ready', (channel) => {
  console.log('Channel ready:', channel._id);
});

// Handle incoming messages
amqp.on('channelMessage', (msg) => {
  console.log('Received:', msg.content.toString());
  amqp.ack(msg); // Acknowledge the message
});

// Start the pool
amqp.start();
```

## Message Consumption

### Auto-Consume Setup
To enable automatic consumption when the channel is created:

```javascript
const config = [{
  connection: {...},
  channel: {
    autoConsume: true,  // Enable auto-consumption
    queue: {
      name: 'my-queue'
    },
    // ... other channel config
  }
}];
```

### Manual Channel Consumption
You can manually start consuming on specific channels:

```javascript
// Get all channels
const channels = amqp.getAllChannels();

// Consume from a specific channel
channels[0].consume();

// Get specific channel by ID
const channel = amqp.getChannelById('channel-id')[0];
if(channel) {
  channel.consume();
}

// Handle messages at channel level
channel.on('message', (msg) => {
  console.log('Channel received:', msg.content.toString());
  channel.ack(msg);
});
```

### Dynamic Queue Creation
Channels can create queues dynamically if no queue name is specified:

```javascript
const config = [{
  connection: {...},
  channel: {
    exchange: {
      name: 'my-exchange',
      type: 'topic'
    },
    binding: {
      enabled: true,
      pattern: 'routing.key.*'
    }
    // No queue name specified - will create dynamic queue
  }
}];
```

A dynamic queue is exclusive and not durable: it belongs to the channel's connection and the
broker deletes it with the connection (see [Queue defaults](#queue-defaults-and-rabbitmq-43)).
It also expires on the broker (`x-expires`) after 30 minutes without a consumer, so
queues of channels that are gone do not pile up. Set `queue.options.expires` (ms) to change
that, or `expires: 'none'` to keep a dynamic queue until it is deleted:

```javascript
queue: { options: { expires: 3600000 } }   // one hour
queue: { options: { expires: 'none' } }    // never expires
```

A queue with a name keeps its own options: no `expires` unless you set a number. `'none'` is
for dynamic queues only; the broker refuses it on a named queue (`PRECONDITION_FAILED`, invalid
argument `x-expires`). `binding.options`
may be an array, one binding per entry; the channel waits for every bind, and a refused bind
fails the create (or the dynamic consume) with an `'error'` event.

### Sending to a queue
`channel.sendToQueue(queue, msg, [options])` sends through the default exchange. `options` are
amqplib's (`headers`, `persistent`, ...) and are passed on; the caller's object is not changed.
With an OpenTelemetry SDK started, the trace context is written into a copy of `options.headers`.
On a dead channel it behaves like `publish`: an `'error'` event `'channel is dead!'`, a
`channel_dead` count, and `Error('Channel is dead!')` thrown.

### Message Acknowledgement
```javascript
// Acknowledge a message
amqp.ack(msg);

// Negative acknowledge (reject) a message
amqp.nack(msg);

// At channel level
channel.ack(msg);
channel.nack(msg);
```

`channel.ack()` and `channel.nack()` return `true` when they handed the message to amqplib,
and `false` when they dropped it: a message from a previous channel (the `'stale ack dropped'`
info event), a dead channel, a message without a delivery tag, or no message. `amqp.ack()` and
`amqp.nack()` return nothing.

## Adding New Connections

You can dynamically add new connections to the pool:

```javascript
amqp.addConnection([{
  connection: {
    host: 'another-host',
    port: 5672,
    username: 'guest',
    password: 'guest'
  },
  channel: {
    prefetch: 1,
    exchange: {
      name: 'another-exchange',
      type: 'topic'
    },
    queue: {
      name: 'another-queue'
    }
  }
}]);
```

## Publishing Messages

### Publishing Strategies

- `'all'`: Publish to all available channels
- `'rr'`: Round-robin publishing across channels
- Custom function: Provide a custom filter function

```javascript
// Publish to all channels
amqp.publish(message, 'all', routingKey);

// Round-robin publishing
amqp.publish(message, 'rr', routingKey);

// Custom filter
amqp.publish(message, (channels) => {
  return channels.filter(channel => channel.exchange.name === 'specific-exchange');
}, routingKey);

// Publishing with options
amqp.publish(message, 'all', routingKey, {
  persistent: true,
  priority: 1,
  expiration: '60000'
});
```

`publish` gives each message a `messageId` and `timestamp`. Without options, the id is new on
every publish and the channel's default options are left untouched. Options you pass are
written to in place, so a pool retry of a cached message that had your options keeps its
`messageId`; a message published without options gets a new id on each retry.

A custom filter that returns a channel closed with `close()` sends nothing there and caches
nothing for it: each closed channel it returns drops the message with one `'info'` event,
`{ message: 'cached message dropped', messageId, channelId, reason: 'channel is closed' }`.
A returned channel that is down but not closed keeps the message cached until it is alive again.

A message is cached once, however many of the channels a custom filter returns fail, and a
retry publishes it only on the returned channels that have not taken it yet.
`start(msgCacheInterval)` retries the cache every `msgCacheInterval` ms (default 2000), oldest
first, and a tick sends every cached message that a live channel takes, in publish order. A
message that cannot go out yet keeps its place, and does not hold back a newer one that a live
channel takes. A channel that fails in a tick is not tried again in that tick, so the messages
waiting for it keep their order. The tick reports only the first failed channel as an
`'error'`; a down `Channel` that the tick tries also emits its own `'channel is dead!'` error,
which the pool forwards. A message that a listener publishes during a tick and that is cached
waits behind the ones cached before it, until the next tick.

A custom filter that throws while a tick retries its message is reported as an `'error'`, with
what it threw, and the message is dropped with one `'info'` event,
`{ message: 'cached message dropped', messageId, reason: 'filter threw' }`. A filter that throws
during a `publish()` call throws to that call, and nothing is cached.

The tick runs in a timer, where a throw would end the process. So when no `'error'` listener of
yours hears one of the tick's own errors, the pool writes it as a process warning instead. A
listener that throws on the tick's own `'error'` and `'info'` events is a process warning too.
A `Channel`'s events reach your listeners from inside its `publish()`, so a listener that
throws on one of those, such as `'message published'`, fails that publish: the message is kept
cached and sent again on a later tick, though it already went out. A `publish()` call that
fails with no `'error'` listener throws that error to the call, as an `EventEmitter` does, and
caches nothing, so publishing again does not leave a cached copy behind; a channel that took
the message before the failure gets it again. With a listener, the message is cached first and
your listener hears the error after.

## Reconnect waits

A connection that fails to connect, or closes, connects again after a wait that grows with each
consecutive failure and carries jitter (`retryJitter`, default 0.25): about 1.5 to 2.5 s, then 3 to
5, 6 to 10, 12 to 20, 24 to 40, and 36 to 60 s from the sixth failure on (`reconnectMaxInterval`,
default 60000 ms). The lowest possible wait n is `reconnectInterval` times 2^(n-1), or the cap times
(1 - `retryJitter`) / (1 + `retryJitter`) when that is less (36000 ms with the defaults, from the
sixth failure on), but never below `reconnectInterval`: the jitter applies below the cap, so the
highest wait is the cap. No wait is below `reconnectInterval`, so a `reconnectInterval` at or above
`reconnectMaxInterval` waits exactly `reconnectInterval` each time, with no jitter and no growth, as
in 4.2.0. There is no limit on the attempts, and the pool never closes a connection or exits by
itself. The count starts over only after a connect that has stayed up 30 s. To keep the old fixed
wait, set `retryJitter: 0` and `reconnectMaxInterval` equal to `reconnectInterval`.

## Backup broker (publishing only)

Mark a connection with `backup: true` and the pool publishes on it only when the main brokers
(the connections without the mark) fail. Without a backup connection nothing here applies, and
the pool behaves as before, including the drop of a message the broker refused more than 5
times.

```javascript
const amqp = new AMQPPool([
  { connection: { host: 'main.example', port: 5672 }, channels: [{ exchange: { name: 'events' } }] },
  {
    connection: {
      host: 'backup.example', port: 5672, backup: true,
      failover: { nacks: 20, downMs: 30000, returnAfterMs: 60000 }   // the defaults
    },
    channels: [{ exchange: { name: 'events' } }]
  }
]);
```

In normal mode a publish uses the alive channels of the main connections only, whatever the
filter: `'rr'`, the default (the first channel), `'all'` and a filter function all see that
list. In failover mode they see the alive channels of the backup connections only.
`getAliveChannels()` still lists every alive channel.

**Triggers.** Publishing moves to the backup when one of these holds, and only while at
least one backup channel is alive (a standby that is down is never failed over to):

- `nacks` broker nacks in a row (default 20) from main channels. Only nacks of first sends
  count: a nack of a re-send of a cached message repeats a refusal already counted. An ack from
  a main channel resets the count.
- No main channel has been alive for `downMs` (default 30000 ms). It is checked on a publish,
  on `start()`'s tick, and by an unref'd timer, so it works with no publishes.
- A message refused on a main channel reaches the 5-refusal cap while main is failing broadly:
  the pool has seen no main ack since the message's first refusal (or the publisher is already
  failed over), and a backup channel with the message's exchange is alive. The pool marks the
  main ack count on the message's own entry at its first refusal, as it carries the refusal
  count, so this holds for any `messageId` (shared or missing) and for `sendToQueue()` too. It
  is not dropped: the publisher fails over (alert reason `'refusals'`) and the message moves to
  that backup channel with its refusal count reset. This keeps a slow publisher from losing
  messages before 20 nacks pile up. A message that main alone keeps refusing while it acks the
  rest (one full queue), or one with no backup channel for its exchange, is dropped at the cap
  as without a backup.
  The mark is a symbol key, `Channel.MARK`, on the entry. It appears only with a backup
  configured, on a re-sent main entry in a Channel's own `'unconfirmed'` event and in
  `waitConfirmed()`; the pool's `stop()` report strips it.

With no backup channel alive a trigger waits, and fires when one comes up. The nack count keeps
counting meanwhile; the next main nack after the backup is up fails over.

`failover` is read from the first backup connection in the config that sets it.

**The moving cache.** A message cached for a main channel (a nack handed it back, or the
channel was down) goes, in failover mode, to the first alive backup channel with the same
exchange name. With none, it stays cached for the main channel. After the return, a message
cached for a backup channel moves to the main channel with the same exchange the same way;
with none, and its own backup channel alive, it is sent on that channel. The
re-send cap still applies on the backup side, with no backup, and with no alive backup channel:
a message the broker refused more than 5 times is dropped there, as without a backup.

An `'all'` publish that every main channel nacks is cached once per channel, and each copy moves
to the same backup channel, so that channel can get the message more than once. Delivery is
at-least-once.

**Return.** Once a main channel has been alive without a break for `returnAfterMs` (default
60000 ms), publishing goes back to main by itself and the pool emits a `'publisher return'`
alert. There is no setting to hold it on the backup. The pool never disconnects or gives up,
and an alert never ends the retrying.

In failover mode, if no backup channel is alive and main has one, publishing returns to main at
once, with a `'publisher return'` alert that has `reason: 'backup down'`. That return is not a
trial: a failover within `returnAfterMs` of it neither lengthens nor resets the wait. A later
one follows the rule below.

A nack failover leaves main's channel alive (a broker that rejects every publish keeps its
channels open), so a return is a trial. If the next failover comes within `returnAfterMs` of a
return, the next return waits twice as long, and so on up to 16 times `returnAfterMs`. After
main has stayed in use for `returnAfterMs` with no failover, the wait is `returnAfterMs` again.

A main connection that closes and connects again, as after a broker restart, starts the trial
state over. The wait is `returnAfterMs` again, and only a return after the reconnect counts as a
trial. If publishing is on the backup, it returns `returnAfterMs` after main's channel is alive
on the new connection. If it is on main, the return after the next failover waits
`returnAfterMs`, however soon that failover comes after the last return. A main connection's first
connect, a channel re-created on a main connection that stayed up, and a backup connection that
reconnects leave the trial state as it was.

**Messages stay on the backup.** What was published on the backup stays in its queues after the
return, and the `'publisher return'` alert says so. Moving it back is a shovel on the broker,
outside this package.

**Consumers never fail over.** A consumer keeps retrying its main broker, with the retry
backoff; if it moved and the publisher later returned, messages on the backup would be
stranded. A channel with `autoConsume: true` on a backup connection makes the constructor or
`addConnection()` throw a `TypeError` that names the queue, and `consume()` on a backup
channel emits `'error'` `{ message: 'consume refused on a backup connection', channelId,
queue }` and does not consume. A backup channel still declares its exchange, queue and binding
as configured, so what is published to it is kept.

## Alerts

`'alert'` is for an operator. It only reports: a listener that throws becomes a process
warning, and retrying, failover and the return go on. No payload holds a username or password;
`url` and the url lists are the connections' credential-free urls.

```javascript
amqp.on('alert', (alert) => {
  switch (alert.type) {
    case 'channel down':        // { channelId, queue, exchange, url, downMs }
    case 'publisher failover':  // { reason: 'nacks' | 'down', nacks?, downMs?, from, to }
    case 'publisher return':    // { afterMs, from, to, note }
      notifyTheTeam(alert);
  }
});
```

- `'channel down'`: a channel has been down for 30 s. Once per outage per channel, with or
  without a backup.
- `'publisher failover'`: publishing moved to the backup (`from` the main urls, `to` the backup
  urls).
- `'publisher return'`: publishing went back to main; `afterMs` is how long it was on the
  backup. `note` says that messages published on the backup may remain there.

A channel that cannot be re-created while its connection stays open is not a connection event:
`amqp_pool.connection.reconnects` does not move. Alert on the channel count instead:

```
amqp_pool.channel.count{amqp_pool.state="down"} > 0
```

Measured on 4.2.0, a broker stall showed one channel moving from alive to down for the whole
stall.

## Full Configuration Options

```javascript
{
  connection: {
    host: 'localhost',           // RabbitMQ host
    port: 5672,                  // RabbitMQ port
    ssl: false,                  // Enable SSL/TLS
    username: 'guest',           // Username
    password: 'guest',           // Password (URL-encoded for you; ASCII only, see below)
    vhost: '/',                  // Virtual host
    heartbeat: 25,              // Heartbeat interval in seconds; 0 or unset takes the server's value
    timeout: 5000,              // Connection timeout
    reconnectInterval: 1500,    // Lowest first wait, and the floor of every reconnect wait
    reconnectMaxInterval: 60000, // Reconnect ceiling, unless reconnectInterval is higher
    retryJitter: 0.25,          // Each wait varies by up to this fraction either way (0 up to, not including, 1; 0 is exact doubling)
    channelRetryMaxInterval: 60000, // Ceiling for the channel create retry wait
    backup: false,              // true: a backup broker, publishing only (see Backup broker)
    failover: { nacks: 20, downMs: 30000, returnAfterMs: 60000 } // read from a backup connection
  },
  channel: {
    prefetch: 1,                // Channel prefetch count
    autoConsume: false,         // Auto-start consuming
    exchange: {
      name: 'exchange-name',    // Exchange name
      type: 'topic',            // Exchange type (topic, fanout, direct, headers)
      options: {
        durable: true,          // Survive broker restarts
        autoDelete: false,      // Delete when no queues bound
        exclusive: false,       // Exclusive to connection
        alternateExchange: ''   // Alternate exchange for unrouted messages
      }
    },
    queue: {
      name: 'queue-name',       // Queue name
      options: {
        exclusive: false,       // Exclusive to connection (a dynamic queue: true)
        durable: true,         // Survive broker restarts (a dynamic queue: false)
        autoDelete: false,     // Delete when last consumer unsubscribes
        messageTtl: 3600000,   // Message TTL in ms
        expires: undefined,    // Queue expiry in ms (a dynamic queue: 1800000, or 'none')
        deadLetterExchange: '', // Dead letter exchange
        deadLetterRoutingKey: '', // Dead letter routing key
        maxLength: undefined,  // Maximum queue length
        maxPriority: undefined, // Maximum priority
        queueMode: undefined,  // Queue mode
        arguments: {           // Additional arguments, passed as given
          "x-queue-type": "quorum"  // a quorum queue also gets "x-consumer-timeout": 7200000
        }
      }
    },
    binding: {
      enabled: true,           // Enable queue-exchange binding
      pattern: '',            // Binding pattern/routing key
      options: {}            // Binding options (headers for header exchange)
    }
  }
}
```

`username`, `password` and `vhost` are URL-encoded when the connection URL is built, so
characters such as `/ ? # @ : % +` and spaces work; configure raw values, not encoded ones
(see [Breaking changes in 3.0.0](#breaking-changes-in-300)). Non-ASCII credentials do not: amqplib 0.10 decodes
URL credentials with `unescape()`, so a password like `pässwörd` reaches RabbitMQ mangled and
the login is refused. Use ASCII credentials.

## Winston Transport

The package includes a Winston transport. It needs `winston-transport` (installed with
`winston`), an optional peer dependency:

```javascript
const winston = require('winston');
const WinstonAMQPPool = require('@voicenter-team/failover-amqp-pool/winston');

const logger = winston.createLogger({
  transports: [
    new WinstonAMQPPool({
      pool: config,
      strategy: 'all',
      topic: 'logs',
      useSymbol: true
    })
  ]
});
```

Once the transport's pool has stopped (on SIGINT, or `transport.client.stop()`), log lines are
not sent. The first one gives one process warning (code `POOL_STOPPED`) and one `'warn'` event on
the transport, with the pool's error; the rest are dropped silently. Each transport warns once.
The `'warn'` event comes on the next tick, so a listener that throws raises an uncaught
exception instead of throwing out of `log()`.
Any other publish error is still printed with `console.error`. `log()` always calls back and
never throws.

`transport.close()` stops the transport's pool. Lines logged after it are dropped with no
warning. winston-transport calls `close()` when the transport is unpiped, as `logger.close()`
and `logger.remove(transport)` do.

## Events

The pool emits several events that you can listen to:

```javascript
amqp.on('error', (error) => {
  console.error('Error:', error);
});

amqp.on('info', (info) => {
  console.log('Info:', info);
});

amqp.on('ready', (channel) => {
  console.log('Channel ready:', channel._id);
});

amqp.on('recreated', (channel) => {
  console.log('Channel re-created:', channel._id);
});

amqp.on('close', (info) => {
  console.log('Connection closed:', info);
});

amqp.on('channelMessage', (msg) => {
  console.log('Message received:', msg.content.toString());
});

amqp.on('connection', (url) => {
  console.log('Connected:', url);
});
```

`'connection'` fires on each connect and reconnect of a connection, with its url without the
username and password.

### Health flag

`'ready'` fires once per channel, so a health flag needs both events to come back up:

```javascript
let healthy = false;
amqp.on('ready', () => { healthy = true; });
amqp.on('recreated', () => { healthy = true; });
amqp.on('close', () => { healthy = false; });
```

### Channel re-creates

When a channel or its connection closes, the pool re-creates the same `Channel` object on a
new amqplib channel, unless `close()` was called on it: `close()` is final. After it no read of
`alive`, retry, reconnect or create in flight brings the channel back; make a new channel
instead. `amqp.removeChannelById(id)` closes the channel and removes it, and resolves also
for a channel that is already dead.

A message cached by an `'all'` publish that failed on one channel is retried on that channel
only. If that channel is gone, because it was removed or because it was closed with `close()`
and left on its connection, the retry drops the message. A closed channel still listed drops it
with one `'info'` event, `{ message: 'cached message dropped', messageId, channelId, reason }`,
where `reason` is `'channel is closed'`.
A channel that is down but not closed keeps the message cached until it is alive again.

`channel.isClosed` is `true` once `close()` was called on the channel, and stays `true`. It is
`false` on a new channel and while the channel is down and being re-created.

- `'ready'` fires once per `Channel`, on its first create. Attaching `channel.on('message', ...)`
  inside a `'ready'` listener is safe: the listener runs once, so handlers do not stack up.
- `'recreated'` fires with the same `Channel` after each later re-create. Nothing needs to be
  done in it: a channel that was consuming (`autoConsume`, or `consume()` called once) resumes
  consuming on the new channel by itself, and its `'message'` listeners keep working.
  `consume()` is idempotent per amqplib channel, so calling it again is harmless.
- Messages that were unacked when the old channel closed are requeued by RabbitMQ and come
  back with `fields.redelivered === true`. Delivery tags belong to the channel that delivered
  them, so `ack()`/`nack()` of a message from the old channel is dropped (it would make
  RabbitMQ close the new channel with `406 PRECONDITION_FAILED unknown delivery tag`) and an
  `'info'` event is emitted instead:
  `{ message: 'stale ack dropped', messageId, channelId, reason }` (`'stale nack dropped'` for
  `nack()`). This holds for `channel.ack()`/`channel.nack()` and for `amqp.ack()`/`amqp.nack()`;
  the pool finds no channel for the old `channelId` and emits the same event.
  Handle the redelivered copy like any other message.
- `'ready'` and `'recreated'` are emitted only when the create succeeds, and only then does the
  channel re-consume.
- A failed create (for example a locked or missing queue, a missing exchange, a queue declare the
  broker refuses) leaves `alive` false and closes the failed amqplib channel. After each failed
  attempt the channel waits the current retry interval and tries again, while the connection is up.
  The wait grows with each consecutive failure and carries jitter: with the defaults it is about 1.5
  to 2.5 s, then 3 to 5, 6 to 10, 12 to 20, 24 to 40, and 36 to 60 s from the sixth failure on
  (`channelRetryMaxInterval`, default 60000 ms). The lowest possible wait n is `reconnectInterval`
  times 2^(n-1), or the cap times (1 - `retryJitter`) / (1 + `retryJitter`) when that is less (36000
  ms with the defaults, from the sixth failure on), but never below `reconnectInterval` or the cap,
  whichever is lower, and the highest is the cap. `channelRetryMaxInterval` is a ceiling: no wait is
  above it, even when it is below `reconnectInterval` (`reconnectInterval: 5000` with
  `channelRetryMaxInterval: 2000` waits 2000 ms, as in 4.2.0). Only a failed create waits: a channel
  the broker closes after a successful create is created again on the next `alive` read with no
  wait. The count starts over only after a create that has stayed up 30 s, so a channel whose
  creates keep failing after short successes keeps backing off. There is no cap on the number of
  attempts and only one retry is pending at a time; reading `alive` meanwhile does not start another
  create. While the connection is down, reading `alive` starts no create: the connection re-creates
  its channels when it reconnects. `close()` cancels a pending retry.

Before 3.0.0 `'ready'` fired on every re-create. Code that relied on that to call
`consume()` again keeps working, because the channel now re-consumes on its own.

`'channel is dead!'` and `'Message is null'` errors carry `{ message, channelId, queue, exchange }`,
and `'DELIVERY TAG NOT FOUND ...'` errors add `messageId`; none carries the `Channel` or the
connection URL.

`'Message is null'` is the broker cancelling a consumer, for example by deleting its queue. The
channel closes its amqplib channel (already closed is fine), re-creates it and consumes again.

## Delivery guarantees

Delivery is at-least-once. Channels publish on a confirm channel, and each message that
`publish()` or `sendToQueue()` hands to amqplib stays in memory until the broker confirms it.
A message the broker nacks, or one still unconfirmed when its amqplib channel or the connection
closes, is handed back, and the pool sends it again. Consumers can get a message twice: see
[Duplicates](#duplicates).

### What the pool does with a handed-back message

- It caches the message, and `start()`'s next tick sends it again on the channel that lost it,
  and on no other. An `'all'` message goes back only to the channel it was lost on. A
  `sendToQueue()` message goes back to the same queue on the same channel. While that channel
  is down the message waits in the cache, and the tick sends every waiting message in one pass,
  in the order they were handed back.
- Only refusals are capped. A refusal is a nack, or a close with the channel's own error (a
  `cause`). A message the broker refuses is sent again at most 5 times. When it is refused
  once more, the pool drops it with one `'info'` event, `{ message: 'cached message dropped',
  messageId, channelId, reason: 'refused too many times', refusals, attempts, lastReason,
  cause }`. For example, a queue that refuses publishes when full (`x-overflow:
  reject-publish`) nacks every attempt, and its messages are dropped after the fifth retry with
  `lastReason: 'nack'`. A connection drop is no refusal and never counts: however many times
  the connection goes, a message is sent again until the broker confirms it or stop() reports
  it.
- A message handed back by a channel closed with `close()` is dropped with one `'info'` event,
  `reason: 'channel is closed'`. A channel removed from the pool drops what is cached for it.
- Ordering: messages handed back by one close keep their publish order. When a synchronous
  burst of publishes runs past a drop, a message that failed after the drop can be cached ahead
  of the messages that close hands back, so it goes out first.

### stop() waits for confirms

`await amqp.stop({ confirmTimeout })` stops the retry timer, then waits up to `confirmTimeout` ms
(default 5000) for the broker to confirm what the channels hold. Then it reports, once, every
message the pool still has, and sends none of them again. The report holds, in this order:

1. handed-back messages still waiting in the cache for a channel that never came back (a broker
   down at shutdown), with the `channelId` of the channel that lost them;
2. messages handed back during the wait, and those still unconfirmed when it ended (`reason:
   'timeout'`), each with its `channelId`;
3. then, in cache order, messages `publish()` cached because no channel took them:
   `reason: 'unsent'`, and `msg` as `publish()` got it. Most were never sent, with
   `channelId: null`. An `'all'` message that failed on one channel was unsent on that channel
   only: it has `filter: 'all'` and that channel's `channelId`.

`msgCache` is empty afterwards. An `'unsent'` entry keeps the `filter` it was cached with
(`'all'`, `'rr'`, the app's own function, or none), so the app can publish it again with the
same strategy. Published again with `'all'`, an `'all'` message unsent on one channel reaches
every channel, so the channels that already took it get it twice, which at-least-once allows.

```javascript
amqp.on('unconfirmed', (entries) => {
  // only from stop()
  for (const entry of entries) {
    if (entry.reason === 'unsent') {
      // not sent: { method: 'publish', msg, topic, props, filter, channelId, ... }
    } else {
      // sent and not confirmed: an entry as below, plus channelId
    }
  }
  saveForLater(entries);
});
await amqp.stop({ confirmTimeout: 2000 });
```

An `'info'` event `{ message: 'unconfirmed messages at stop', count, unsent }` goes with it,
where `unsent` counts the never-sent messages. A listener that throws is reported as a process
warning, and `stop()` still resolves. `stop()` never waits longer than `confirmTimeout`, and
resolves at once when nothing is in flight. A `confirmTimeout` that is not a whole number from
0 to 2147483647 rejects with a `TypeError`, and the pool keeps running.

Then it closes each connection and waits up to `closeTimeout` ms (default 5000) for each close.
amqplib's `close()` has no timeout of its own, so a broker that never answers the close would
otherwise keep `stop()` pending forever. Past `closeTimeout` the pool destroys that
connection's socket, removes it, and emits an `'info'` event
`{ message: 'connection close timed out', url, closeTimeout }` for it. The connections close in
parallel, so `stop()` takes at most `confirmTimeout + closeTimeout`. `closeTimeout` is validated
like `confirmTimeout`, before anything stops:

```javascript
await amqp.stop({ confirmTimeout: 2000, closeTimeout: 3000 });
```

The SIGINT stop uses both defaults, so it waits 10000 ms at most.

### The Channel's side

A `Channel` hands messages back in an `'unconfirmed'` event:

```javascript
channel.on('unconfirmed', (entries) => {
  for (const entry of entries) {
    // publish:     { method: 'publish', msg, topic, props, attempts, refusals, reason, cause }
    // sendToQueue: { method: 'sendToQueue', queue, msg, props, attempts, refusals, reason,
    //                cause }
    // reason: 'nack' or 'closed'; only waitConfirmed() returns 'timeout'
    // refusals: nacks and closes with a cause so far, which the pool caps
    // cause: the channel's own error, { code, message }, or null
  }
});
```

- `msg` is the message as it was sent (an object is already JSON), and `props` is a copy of
  the options it was sent with. `channel.resend(entry)` sends an entry again as it was first
  sent. Its next hand-back carries `attempts` one higher and keeps `refusals`, which a nack or
  a close with a `cause` raises by one. The pool counts re-sends and refusals this way.
- A close hands back all of that channel's unconfirmed messages in one event, in publish
  order. A nack hands back one message.
- `cause` tells a refusal from a drop. When the broker closes the channel with an error of its
  own, for example `404` for a missing exchange or `406` for a precondition, `cause` is that
  error's `code` and `message`, on every message that close hands back. Only the message that
  drew the error draws it again. When the connection closes, `cause` is `null`. It is also
  `null` for a nack.
- Each message is handed back at most once, and only after its confirm has failed or its
  channel has closed, never while its confirm is still pending.
- A close the channel asks for itself hands nothing back while the connection is up. That is
  `close()`, the close of an amqplib channel whose create failed, and the re-create after the
  broker cancels its consumer. The broker has every message published before such a close,
  and amqplib drops the confirms that arrive while the channel closes. If the connection fails
  before the broker answers the close, the messages are handed back as `'closed'`.
- The event fires on the next tick, after the channel has handled the close. Each hand-back
  also emits an `'info'` event, `{ message: 'unconfirmed messages handed back', count, reason,
  cause, channelId }`.
- A publish that throws is not held: the caller already knows it failed. Once amqplib has
  taken a message, a listener that throws on the `'message published'` info does not make
  `publish()` throw. The throw is reported as `'error'`, or as a process warning when nothing
  listens to `'error'`.

`channel.waitConfirmed(ms = 5000)` is what `stop()` waits on. It resolves with `[]` as soon as
the broker has confirmed everything the channel holds. Otherwise, after `ms`, it resolves with
the messages still unconfirmed, each with `reason: 'timeout'`. It never rejects. The messages
it returns are released: no later confirm or close hands them back. A close during the wait
hands its messages back as usual, and the wait then resolves with `[]`. `ms` must be a whole
number from 0 to 2147483647; anything else throws a `TypeError`.

### Duplicates

A message the broker routed but whose confirm was lost with the connection is in the queue and
is also sent again. A `publish()` copy carries the same `messageId`, so a consumer can drop the
second one. `sendToQueue()` sets no `messageId`: its copies carry one only if the caller set
`messageId` in its options.

### Memory

The messages held are those in flight on each amqplib channel: written to or buffered for the
socket, and not yet confirmed. RabbitMQ normally confirms within milliseconds, so the set stays
near the publish rate times the confirm latency. A broker that stops confirming, for example
under a memory or disk alarm, makes it grow with every publish until confirms resume or the
channel closes. The socket already buffers the same messages in that case. Handed-back
messages waiting for their channel count in the cache, as `cached`.

## Graceful Shutdown

To properly close all connections and channels:

```javascript
await amqp.stop();
```

## Telemetry

The pool records through `@opentelemetry/api` (a peer dependency, `^1.9.0`) and never starts
an SDK itself: with none started, nothing is recorded and nothing is computed for it. An SDK
started after the pool loads is picked up. The meter and the tracer are named
`@voicenter-team/failover-amqp-pool` with the package version. Every name is in
`telemetry/catalogue.js`; telemetry never throws into a publish, a delivery or a connect.

| Name | Kind | Unit | Attributes |
|---|---|---|---|
| `messaging.client.sent.messages` | counter | `{message}` | `messaging.system`, `messaging.operation.name` (`publish`), `messaging.operation.type` (`send`), `messaging.destination.name` (the exchange), `server.address`, `server.port`, `error.type` when it failed |
| `messaging.client.consumed.messages` | counter | `{message}` | as above with `process`/`process`, the queue as the destination |
| `amqp_pool.client.settled.messages` | counter | `{message}` | `messaging.system`, `messaging.operation.name` `ack` or `nack`, type `settle`, the queue |
| `amqp_pool.connection.errors` | counter | `{error}` | `messaging.system`, `server.address`, `server.port`, `error.type` (the broker's reply code, e.g. `320`, or the socket's, e.g. `ECONNREFUSED`) |
| `amqp_pool.connection.reconnects` | counter | `{reconnect}` | `messaging.system`, `server.address`, `server.port` |
| `amqp_pool.connection.count` | observable up-down counter | `{connection}` | `messaging.system`, `server.address`, `server.port`, `amqp_pool.state` (`alive`, `down`) |
| `amqp_pool.channel.count` | observable up-down counter | `{channel}` | as above; a server of the pool with no channel left reads 0 `alive` and 0 `down` |
| `amqp_pool.message.cached` | observable up-down counter | `{message}` | `messaging.system` |
| `publish {exchange}` | PRODUCER span | | as `sent.messages`; its context goes in the message headers; `sendToQueue`'s span injects it into its `options.headers` |
| `process {queue}` | CONSUMER span | | as `consumed.messages`; parent is the context in the headers; active while the `'message'` listeners run synchronously |

`server.port` is left out on the scheme's default port. The default exchange is `amq.default`.
A queue the pool names for itself is `messaging.destination.temporary: true` with no name, so
it adds no series per channel. `error.type` of a publish or listener is `channel_dead`, the
error's class (`Error`, `RangeError`, `TypeError`) or `_OTHER`. No message content, routing key
or error text is recorded.

A pool that is not stopped is still running and is still counted, so call `stop()` on a pool you
discard. `stop()` also removes the pool's SIGINT listener, so a stopped pool can be collected.
`stop()` keeps the listeners your app put on the pool (`'info'`, `'error'` and any other) and
removes only the ones the pool added itself, on its connections and channels. Apart from
`stop()`'s own reports (the unconfirmed report and `'connection close timed out'`), which come
before it resolves, a stopped pool emits nothing more: an error during teardown, or after
`stop()`, is not heard by your `'error'` listener and does not throw.
A stopped pool is final: `addConnection()`, `createConnection()`, `createChannel()`, `start()` and
`publish()` throw `Error('Pool is stopped')` after `stop()`, and open, cache and send nothing.
The error's `code` is `'POOL_STOPPED'`; match on it rather than on the message. In TypeScript the
error is `AMQPPool.PoolStoppedError`.
Build a new pool instead. The pool's own retry timer never calls `publish()` once stopped.

On SIGINT the pool stops itself and logs one `'info'` event (`'Pool stopped on SIGINT'`), or an
`'error'` event with the error if `stop()` rejects (also when it rejects with `null` or
`undefined`). Your `'info'` and `'error'` listeners hear it, as `stop()` keeps them. It does not
exit: the app owns the exit.
Because `stop()` removed the pool's SIGINT listener, an app with no other SIGINT listener ends on
a second Ctrl-C by Node's default (exit code 130). The app can also exit itself, and a process
with nothing else holding its event loop ends by itself once the pool has stopped. To exit on
SIGINT, call `process.exit()` in your own listener, or in an `'info'` handler that checks for
`'Pool stopped on SIGINT'`, since other `'info'` events also arrive. A failure of `stop()` is a
process warning when no `'error'` listener of yours hears it, and so is a listener that throws,
whatever it throws (a value that cannot be printed is warned about as `unprintable value`).

The pm2 names map as: `rabbit_message_publish_rate` → `messaging.client.sent.messages`,
`rabbit_message_consume_rate` → `messaging.client.consumed.messages`, `rabbit_message_ack_rate`
→ `amqp_pool.client.settled.messages` (now with nacks), `rabbit_error_rate` →
`amqp_pool.connection.errors`, `rabbit_reconnected_connections_count` →
`amqp_pool.connection.reconnects` (now only when a reconnect starts, not on `stop()`), the
channel, connection and cache gauges → the three observable counts.
`rabbit_alive_channels_count` counted every channel; `amqp_pool.channel.count` splits them by
state. `rabbit_message_total_count` was never recorded and has no successor.

## License

MIT

## Contributing

Contributions are welcome! Please feel free to submit a Pull Request.

## Support

For issues and feature requests, please use the GitHub issues page.
```