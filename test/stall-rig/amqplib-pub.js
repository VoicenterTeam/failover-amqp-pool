// node amqplib-pub.js <ratePerSec> <logFile>: an amqplib publisher with confirms. It sends numbered
// device events to the handler queue until SIGTERM. messageId is seq-<n>. One line per second:
//   epoch seq sent confirmed nacked returned errors state
// and one line starting with FINAL at SIGTERM. It reconnects by itself, 1 s apart, and never
// declares the queue, so a missing queue shows as returned. Env: RIG_USER, RIG_PASS (required),
// RIG_HOST (the main broker's host, default vsrig-rabbit).
const fs = require('fs');
if (!process.env.RIG_USER || !process.env.RIG_PASS) {
  console.error('RIG_USER and RIG_PASS must be set in the environment');
  process.exit(2);
}
const amqp = require('amqplib');
const opts = { hostname: process.env.RIG_HOST || 'vsrig-rabbit', port: 5672, heartbeat: 30,
  username: process.env.RIG_USER, password: process.env.RIG_PASS };
const rate = Number(process.argv[2] || 50), out = fs.createWriteStream(process.argv[3], { flags: 'a' });
const queue = 'LOCATION_MED01_09.EventHandler_01';
let seq = 0, sent = 0, confirmed = 0, nacked = 0, returned = 0, errors = 0, state = 'down', ch = null, stopping = false;
function message(i) {
  const n = i % 2000, aor = 'dev' + String(n).padStart(4, '0');
  const EventType = i % 3 ? 'device_update' : 'device_latency_update';
  const body = { Profile: aor, EventType, Address: aor, Latency: 100 + (i % 900), Timestamp: i, AOR: aor,
    Accountid: String(10000 + (n % 50)), requestID: 'req-' + i, CallList: [] };
  return [Buffer.from(JSON.stringify(body)), { contentType: 'application/json', messageId: 'seq-' + i,
    mandatory: true, headers: { EventType } }];
}
async function connect() {
  if (stopping) return;
  try {
    const c = await amqp.connect(opts, { timeout: 5000 });
    c.on('error', () => {}); c.on('close', () => { state = 'down'; ch = null; setTimeout(connect, 1000); });
    const k = await c.createConfirmChannel(); k.on('error', () => {}); k.on('return', () => { returned++; });
    k.on('close', () => { if (ch === k) { ch = null; state = 'nochan'; try { c.close().catch(() => {}); } catch (e) {} } });
    ch = k; state = 'up';
  } catch (e) { errors++; state = 'down'; setTimeout(connect, 1000); }
}
connect();
const pubTimer = setInterval(() => {
  for (let i = 0; i < rate / 10; i++) {
    const n = seq++; if (!ch) { errors++; continue; }
    const [buf, props] = message(n);
    try { ch.publish('', queue, buf, props, (err) => { if (err) nacked++; else confirmed++; }); sent++; } catch (e) { errors++; }
  }
}, 100);
const line = (final) => (final ? 'FINAL ' : '') + [Date.now() / 1000, seq, sent, confirmed, nacked, returned, errors, state].join(' ') + '\n';
setInterval(() => out.write(line(false)), 1000);
process.on('SIGTERM', () => {
  stopping = true; clearInterval(pubTimer);
  setTimeout(() => { out.write(line(true)); setTimeout(() => process.exit(0), 200); }, 1500);
});
