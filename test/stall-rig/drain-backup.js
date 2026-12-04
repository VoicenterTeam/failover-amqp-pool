// node drain-backup.js <queue> <outFile>: takes every message off <queue> on the backup broker,
// and writes one messageId per line. Use it after a stall run only: the backup is a throwaway
// broker. Stops when a get finds the queue empty. Env: RIG_USER, RIG_PASS (required), RIG_HOST
// (the backup broker's host, default vsrig-backup).
const fs = require('fs');
if (!process.env.RIG_USER || !process.env.RIG_PASS) {
  console.error('RIG_USER and RIG_PASS must be set in the environment');
  process.exit(2);
}
const amqp = require('amqplib');
(async () => {
  const c = await amqp.connect({ hostname: process.env.RIG_HOST || 'vsrig-backup', port: 5672,
    username: process.env.RIG_USER, password: process.env.RIG_PASS }, { timeout: 5000 });
  const ch = await c.createChannel();
  const ids = [];
  for (;;) {
    const m = await ch.get(process.argv[2], { noAck: true });
    if (!m) break;
    ids.push(m.properties.messageId);
  }
  fs.writeFileSync(process.argv[3], ids.join('\n') + (ids.length ? '\n' : ''));
  console.log('drained ' + ids.length);
  await c.close();
})().catch((e) => { console.error(e.message); process.exit(1); });
