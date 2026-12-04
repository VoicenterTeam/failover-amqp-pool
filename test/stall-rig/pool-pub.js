// node pool-pub.js <ratePerSec> <outDir>: a failover-amqp-pool publisher with confirms, for the
// #108 stall runs. Needs RIG_USER and RIG_PASS. Main: RIG_HOST (vsrig-rabbit). Backup: RIG_BACKUP_HOST, when set, marked
// backup: true. One fanout exchange per side, LOCATION_MED01_09, so the cache move matches it by
// name. Messages are numbered (messageId seq-<n>) and published with the default strategy.
// Writes:
//   pub-events.jsonl  every pool event (alert, error, info, connection, close), t in epoch seconds
//   pub-tick.txt      once a second: t seq published dropped cached unconfirmed_at_stop side
//   ('message published' info events are counted, not written)
// SIGTERM: one FINAL line, then stop().
const fs = require('fs');
if (!process.env.RIG_USER || !process.env.RIG_PASS) {
  console.error('RIG_USER and RIG_PASS must be set in the environment');
  process.exit(2);
}
const path = require('path');
const AMQPPool = require('@voicenter-team/failover-amqp-pool');
const rate = Number(process.argv[2] || 50), out = process.argv[3];
const ev = fs.createWriteStream(path.join(out, 'pub-events.jsonl'), { flags: 'a' });
const tk = fs.createWriteStream(path.join(out, 'pub-tick.txt'), { flags: 'a' });
const now = () => Date.now() / 1000;
const user = process.env.RIG_USER, pass = process.env.RIG_PASS;
const channel = () => ({
  topic: '',
  exchange: { name: 'LOCATION_MED01_09', type: 'fanout', options: { durable: false } },
  queue: { name: 'LOCATION_MED01_09.EventHandler_01', options: { durable: false } },
  binding: { enabled: true, options: { type: null } },
});
const config = [{
  connection: { host: process.env.RIG_HOST || 'vsrig-rabbit', port: 5672, username: user,
    password: pass, heartbeat: 60 },
  channels: [channel()],
}];
if (process.env.RIG_BACKUP_HOST) {
  config.push({
    connection: { host: process.env.RIG_BACKUP_HOST, port: 5672, username: user, password: pass,
      heartbeat: 60, backup: true },
    channels: [channel()],
  });
}
const amqp = new AMQPPool(config);
const flat = (v) => {
  if (!v || typeof v !== 'object') return { value: String(v) };
  const o = {};
  for (const [k, x] of Object.entries(v)) {
    if (x instanceof Error) o[k] = x.message;
    else if (x === null || ['string', 'number', 'boolean'].includes(typeof x)) o[k] = x;
    else if (Array.isArray(x) && x.every((y) => typeof y === 'string')) o[k] = x;
  }
  return o;
};
let dropped = 0, published = 0, unconfirmed = 0, side = 'main';
amqp.on('unconfirmed', (entries) => { unconfirmed += Array.isArray(entries) ? entries.length : 0; });
for (const name of ['alert', 'error', 'info', 'connection', 'close']) {
  amqp.on(name, (v) => {
    if (name === 'info' && v?.message === 'message published') { published++; return; }
    if (name === 'info' && v?.message === 'cached message dropped') dropped++;
    if (name === 'alert' && v?.type === 'publisher failover') side = 'backup';
    if (name === 'alert' && v?.type === 'publisher return') side = 'main';
    ev.write(JSON.stringify({ t: now(), event: name, ...flat(v) }) + '\n');
  });
}
amqp.start();
let seq = 0;
const pubTimer = setInterval(() => {
  for (let i = 0; i < rate / 10; i++) {
    const n = seq++;
    try {
      amqp.publish(JSON.stringify({ n, EventType: 'device_update' }), undefined, '',
        { messageId: 'seq-' + n, contentType: 'application/json' });
    } catch (e) { /* an 'error' listener is attached, so a throw here is not expected */ }
  }
}, 100);
const line = (final) => [(final ? 'FINAL ' : '') + now().toFixed(2), seq, published, dropped,
  amqp.msgCache.length, unconfirmed, side].join(' ') + '\n';
setInterval(() => tk.write(line(false)), 1000);
process.on('SIGTERM', async () => {
  clearInterval(pubTimer);
  setTimeout(async () => {
    try { await amqp.stop({ confirmTimeout: 2000, closeTimeout: 2000 }); } catch {}
    tk.write(line(true));
    setTimeout(() => process.exit(0), 300);
  }, 1500);
});
