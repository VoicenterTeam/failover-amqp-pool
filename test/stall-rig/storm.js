// node storm.js <count> <windowSec> <holdSec>: opens <count> AMQP connections inside the window,
// one channel and one exchange declare each (what OpenSIPS does at start), keeps them for holdSec,
// then drops the sockets without a close handshake. STORM_RETRY=1: a failed connect is tried
// again 0.5 s later, until the hold ends. Env: RIG_USER, RIG_PASS (required), RIG_HOST (the
// main broker's host, default vsrig-rabbit).
if (!process.env.RIG_USER || !process.env.RIG_PASS) {
  console.error('RIG_USER and RIG_PASS must be set in the environment');
  process.exit(2);
}
const amqp = require('amqplib');
const opts = { hostname: process.env.RIG_HOST || 'vsrig-rabbit', port: 5672, heartbeat: 30,
  username: process.env.RIG_USER, password: process.env.RIG_PASS };
const count = Number(process.argv[2] || 875), win = Number(process.argv[3] || 30), hold = Number(process.argv[4] || 120);
const t0 = Date.now(); let ok = 0, fail = 0; const errs = {}; const conns = [];
const log = (m) => console.log(((Date.now() - t0) / 1000).toFixed(2) + ' ' + m);
// the shape of a real start: 63 in the first 6 s, then the rest in two bursts
const plan = [];
for (let i = 0; i < count; i++) {
  plan.push(i < 63 ? (i / 63) * 6000
    : i < count - 157 ? 11000 + Math.random() * 1000
      : (win * 1000) - 1000 + Math.random() * 1000);
}
const endAt = t0 + (win + hold) * 1000;
const attempt = async () => {
  try {
    const c = await amqp.connect(opts, { timeout: 3000 });
    c.on('error', () => {}); conns.push(c);
    const ch = await c.createChannel(); ch.on('error', () => {});
    await ch.assertExchange('storm_exchange', 'fanout', { durable: false });
    ok++;
  } catch (e) {
    fail++; const k = String(e.code || e.message).slice(0, 60); errs[k] = (errs[k] || 0) + 1;
    // like an OpenSIPS receiver: try again 0.5 s later, until the hold ends
    if (process.env.STORM_RETRY && Date.now() < endAt - 2000) setTimeout(attempt, 500);
  }
};
plan.forEach((at) => setTimeout(attempt, at));
const tick = setInterval(() => log('ok ' + ok + ' fail ' + fail + ' ' + JSON.stringify(errs)), 2000);
setTimeout(() => {
  clearInterval(tick); log('FINAL ok ' + ok + ' fail ' + fail + ' ' + JSON.stringify(errs) + ' dropping sockets');
  for (const c of conns) { try { c.connection.stream.destroy(); } catch (e) {} }
  setTimeout(() => process.exit(0), 1000);
}, (win + hold) * 1000);
