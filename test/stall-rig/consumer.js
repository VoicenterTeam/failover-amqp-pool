// node consumer.js <outDir>: a failover-amqp-pool consumer shaped like the event handler's input
// (one connection, heartbeat 60; LOCATION fanout queue prefetch 250, OPENSIPS_EVENTS headers queue
// prefetch 200, autoConsume). The pool comes from NODE_PATH. Needs RIG_USER and RIG_PASS; RIG_HOST
// (default vsrig-rabbit) and RIG_BACKUP_HOST are optional. Writes:
//   events.jsonl  every pool event, with epoch seconds t
//   tick.txt      once a second: t consumed unique dups chan_alive chan_down conn_alive conn_down
//                 reconnects conn_errors cached
// SIGTERM: one FINAL tick line, then stop().
const fs = require('fs');
if (!process.env.RIG_USER || !process.env.RIG_PASS) {
  console.error('RIG_USER and RIG_PASS must be set in the environment');
  process.exit(2);
}
const path = require('path');
const { metrics } = require('@opentelemetry/api');
const { MeterProvider, MetricReader } = require('@opentelemetry/sdk-metrics');

class Reader extends MetricReader {
  onForceFlush() { return Promise.resolve(); }
  onShutdown() { return Promise.resolve(); }
}
const reader = new Reader();
metrics.setGlobalMeterProvider(new MeterProvider({ readers: [reader] }));

const AMQPPool = require('@voicenter-team/failover-amqp-pool');
const out = process.argv[2];
const ev = fs.createWriteStream(path.join(out, 'events.jsonl'), { flags: 'a' });
const tk = fs.createWriteStream(path.join(out, 'tick.txt'), { flags: 'a' });
const now = () => Date.now() / 1000;
const host = process.env.RIG_HOST || 'vsrig-rabbit';
const user = process.env.RIG_USER, pass = process.env.RIG_PASS;

const channel = (name, type, prefetch) => ({
  topic: '',
  exchange: { name, type, options: { durable: false } },
  queue: { name: `${name}.EventHandler_01`, options: { durable: false } },
  binding: { enabled: true, options: { type: null } },
  prefetch,
  autoConsume: true,
});
const config = [{
  connection: { host, port: 5672, username: user, password: pass, heartbeat: 60 },
  channels: [channel('LOCATION_MED01_09', 'fanout', 250), channel('OPENSIPS_EVENTS', 'headers', 200)],
}];
// RIG_BACKUP_HOST: a backup connection as an app with a backup would configure it. Its channels
// declare only (no autoConsume): the consumer must stay on main (#107).
if (process.env.RIG_BACKUP_HOST) {
  const declareOnly = (c) => ({ ...c, autoConsume: false });
  config.push({
    connection: { host: process.env.RIG_BACKUP_HOST, port: 5672, username: user, password: pass,
      heartbeat: 60, backup: true },
    channels: config[0].channels.map(declareOnly),
  });
}

// an event as plain fields: never the config, never a password
function shape(v) {
  if (v instanceof Error) return { error: v.message, code: v.code };
  if (v && typeof v === 'object') {
    const o = {};
    for (const [k, x] of Object.entries(v)) {
      if (x instanceof Error) o[k] = { message: x.message, code: x.code };
      else if (x === null || ['string', 'number', 'boolean'].includes(typeof x)) o[k] = x;
      else if (k === 'queue' || k === 'exchange') o[k] = x?.name ?? String(x);
    }
    if (v._id) o.channelId = v._id;
    if (v.queue?.name) o.queue = v.queue.name;
    return o;
  }
  return { value: String(v) };
}
const amqp = new AMQPPool(config);
for (const name of ['error', 'info', 'ready', 'recreated', 'close', 'connection', 'alert']) {
  amqp.on(name, (v) => ev.write(JSON.stringify({ t: now(), event: name, ...shape(v) }) + '\n'));
}
let consumed = 0, dups = 0;
const seen = new Set();
amqp.on('channelMessage', (msg) => {
  consumed++;
  const id = msg.properties?.messageId;
  if (id) { if (seen.has(id)) dups++; else seen.add(id); }
  amqp.ack(msg);
});
amqp.start();

async function tick(final) {
  const m = {};
  try {
    const { resourceMetrics } = await reader.collect();
    for (const sm of resourceMetrics.scopeMetrics) {
      for (const metric of sm.metrics) {
        for (const p of metric.dataPoints) {
          const key = metric.descriptor.name + (p.attributes['amqp_pool.state'] ? '.' + p.attributes['amqp_pool.state'] : '');
          m[key] = (m[key] || 0) + (typeof p.value === 'number' ? p.value : 0);
        }
      }
    }
  } catch (e) { m.err = 1; }
  const g = (k) => m[k] ?? 0;
  tk.write([(final ? 'FINAL ' : '') + now().toFixed(2), consumed, seen.size, dups,
    g('amqp_pool.channel.count.alive'), g('amqp_pool.channel.count.down'),
    g('amqp_pool.connection.count.alive'), g('amqp_pool.connection.count.down'),
    g('amqp_pool.connection.reconnects'), g('amqp_pool.connection.errors'),
    g('amqp_pool.message.cached')].join(' ') + '\n');
}
setInterval(() => tick(false), 1000);
process.on('SIGTERM', async () => {
  await tick(true);
  fs.writeFileSync(path.join(out, 'consumed-ids.txt'), [...seen].join('\n') + '\n');
  try { await amqp.stop({ confirmTimeout: 1000, closeTimeout: 2000 }); } catch {}
  setTimeout(() => process.exit(0), 300);
});
