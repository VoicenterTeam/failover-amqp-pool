// #107 backup: a pool over fake brokers on node:test mock timers (setTimeout, setInterval, Date).
// Each host is a fake broker: `up` makes connects succeed, `failCreate` makes every channel
// create fail with 406 while the connection stays up. A fake channel keeps amqplib's confirm
// callbacks, so a test acks or nacks what was published by hand.
const amqplib = require('amqplib');
const { EventEmitter } = require('node:events');
const AMQPPool = require('../..');
const { FakeAmqpChannel } = require('./fakes');
const { turns } = require('./i107-clock');

class BrokerChannel extends FakeAmqpChannel {
  constructor(host) {
    super();
    this.host = host;
    this.confirms = [];
    this.checked = [];
  }
  publish(exchange, routingKey, content, options, cb) {
    this.published.push({ exchange, routingKey, options, msg: content.toString() });
    this.confirms.push(cb);
    return true;
  }
  sendToQueue(queue, content, options, cb) {
    this.published.push({ exchange: '', routingKey: queue, options, msg: content.toString() });
    this.confirms.push(cb);
    return true;
  }
  fail() { return Promise.reject(Object.assign(new Error('406'), { code: 406 })); }
  checkExchange(name) { return this.host.failCreate ? this.fail() : super.checkExchange(name); }
  checkQueue(queue) {
    this.checked.push(queue);
    return this.host.failCreate ? this.fail() : super.checkQueue(queue);
  }
  // settles the first n confirms: acks, or nacks the way amqplib reports them
  settle(n, ok) {
    for (const cb of this.confirms.splice(0, n)) cb(ok ? null : new Error('message nacked'));
  }
}

// a config entry for one broker; `backup` marks it, `failover` sets the thresholds
function entry(host, { backup, failover, channels = [{ exchange: { name: 'ex' } }] } = {}) {
  const connection = { host, port: 5672, username: 'user', password: 'pw-secret' };
  if (backup) connection.backup = true;
  if (failover) connection.failover = failover;
  return { connection, channels };
}

// the pool over `configs`. down: hosts that refuse connects at the start; failCreate: hosts
// whose channel creates fail
function rig(t, configs, { down = [], failCreate = [], build = true } = {}) {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'] });
  const hosts = {};
  const host = name => hosts[name] ??= {
    up: !down.includes(name), failCreate: failCreate.includes(name), conns: [], channels: [],
    connects: 0
  };
  for (const c of configs) host(c.connection.host);
  const real = amqplib.connect;
  amqplib.connect = (url) => {
    const h = host(new URL(url).hostname);
    h.connects++;
    if (!h.up) return Promise.reject(new Error('ECONNREFUSED'));
    const conn = new EventEmitter();
    conn.close = () => { conn.emit('close'); return Promise.resolve(); };
    conn.createConfirmChannel = () => {
      const ch = new BrokerChannel(h);
      h.channels.push(ch);
      return Promise.resolve(ch);
    };
    h.conns.push(conn);
    return Promise.resolve(conn);
  };
  const r = { hosts, alerts: [], errors: [], ready: [] };
  r.build = () => {
    r.pool = new AMQPPool(configs);
    r.pool.on('error', e => r.errors.push(e));
    r.pool.on('alert', a => r.alerts.push({ ...a, at: Date.now() }));
    const stamp = channel => r.ready.push({ url: channel.connection.safeUrl, at: Date.now() });
    r.pool.on('ready', stamp);
    r.pool.on('recreated', stamp);
  };
  t.after(async () => {
    t.mock.timers.reset();
    amqplib.connect = real;
    await r.pool?.stop({ confirmTimeout: 0, closeTimeout: 0 }).catch(() => {});
  });
  r.advance = async (ms, step = 500) => {
    for (let left = ms; left > 0; left -= step) {
      t.mock.timers.tick(Math.min(step, left));
      await turns(4);
    }
  };
  r.alertsOf = type => r.alerts.filter(a => a.type === type);
  // what a host's channels were given, in order
  r.sent = name => hosts[name].channels.flatMap(c => c.published.map(p => p.msg));
  r.drop = name => {
    hosts[name].up = false;
    for (const conn of hosts[name].conns.splice(0)) conn.emit('close');
  };
  // a host takes connects again; resolves once its first channel is alive
  r.restore = async (name) => {
    hosts[name].up = true;
    for (let i = 0; i < 200; i++) {
      const mine = r.pool.connections.filter(c => c.safeUrl.includes(name));
      if (mine.some(c => c.channels.some(ch => ch.isAlive))) return;
      await r.advance(500);
    }
    throw new Error(`${name} did not come back`);
  };
  // two messages on the first channel of a main host, both nacked: 2 nacks in a row
  r.nacks = async (name, n = 2) => {
    for (let i = 0; i < n; i++) r.pool.publish(`nack-${Date.now()}-${i}`);
    hosts[name].channels[0].settle(n, false);
    await turns(4);
  };
  if (build) { r.build(); }
  return r;
}

module.exports = { rig, entry, BrokerChannel, turns };
