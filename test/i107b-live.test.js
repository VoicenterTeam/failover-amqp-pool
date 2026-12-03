// #107 backup on a live broker: a main vhost whose queue rejects every publish (x-max-length 0,
// reject-publish: each publish is nacked), and a backup vhost. After 20 nacks the publisher
// moves to the backup and its messages land in the backup queue. Needs FAMQP_TEST_URL and
// FAMQP_TEST_MGMT_URL; it creates two throwaway vhosts and deletes them.
const { test } = require('node:test');
const assert = require('node:assert');
const amqplib = require('amqplib');
const AMQPPool = require('..');

const URL_ = process.env.FAMQP_TEST_URL;
const MGMT = process.env.FAMQP_TEST_MGMT_URL;
const skip = !URL_ ? 'FAMQP_TEST_URL not set' : !MGMT ? 'FAMQP_TEST_MGMT_URL not set' : false;

const sleep = ms => new Promise(r => setTimeout(r, ms));

async function api(method, path, body) {
  const m = new URL(MGMT);
  const login = `${decodeURIComponent(m.username)}:${decodeURIComponent(m.password)}`;
  const headers = { authorization: `Basic ${Buffer.from(login).toString('base64')}`,
    'content-type': 'application/json' };
  const res = await fetch(`${m.origin}/api/${path}`, {
    method, headers, body: body && JSON.stringify(body)
  });
  if (!res.ok && !(method === 'DELETE' && res.status === 404)) {
    throw new Error(`${method} ${path}: ${res.status}`);
  }
}

test('live: 20 nacks on main move the publisher to the backup vhost', { skip }, async t => {
  const u = new URL(URL_);
  const user = decodeURIComponent(u.username);
  const tag = `${process.pid}-${Date.now()}`;
  const vhosts = [`i107b-main-${tag}`, `i107b-backup-${tag}`];
  const made = [];
  t.after(async () => {
    for (const v of made) await api('DELETE', `vhosts/${encodeURIComponent(v)}`);
  });
  for (const v of vhosts) {
    await api('PUT', `vhosts/${encodeURIComponent(v)}`);
    made.push(v);
    await api('PUT', `permissions/${encodeURIComponent(v)}/${encodeURIComponent(user)}`,
      { configure: '.*', write: '.*', read: '.*' });
  }
  const conn = vhost => ({
    host: u.hostname, port: Number(u.port), username: user,
    password: decodeURIComponent(u.password), vhost
  });
  const channel = args => ({
    exchange: { name: 'ex', type: 'direct' }, binding: { enabled: true, pattern: '' },
    queue: { name: 'q', options: { messageTtl: 'none', arguments: args } }
  });
  const pool = new AMQPPool([
    { connection: conn(vhosts[0]),
      channels: [channel({ 'x-max-length': 0, 'x-overflow': 'reject-publish' })] },
    { connection: { ...conn(vhosts[1]), backup: true }, channels: [channel()] }
  ]);
  const alerts = [];
  pool.on('error', () => {});
  pool.on('alert', a => alerts.push(a));
  t.after(() => pool.stop({ confirmTimeout: 1000, closeTimeout: 2000 }));
  // a 2 s tick: the 20 first-send nacks (about 1 s of publishes) come before any message can
  // reach the 5-refusal cap, so the failover reason is 'nacks' and not 'refusals'
  pool.start(2000);
  for (let i = 0; i < 100 && pool.getAliveChannels().length < 2; i++) await sleep(100);
  assert.strictEqual(pool.getAliveChannels().length, 2, 'both vhosts connected');
  for (let i = 0; i < 40 && alerts.length === 0; i++) {
    pool.publish(`m${i}`);
    await sleep(50);
  }
  for (let i = 0; i < 50 && alerts.length === 0; i++) await sleep(100);
  const failover = alerts.find(a => a.type === 'publisher failover');
  assert.ok(failover, `a failover alert: ${JSON.stringify(alerts)}`);
  assert.strictEqual(failover.reason, 'nacks');
  assert.strictEqual(failover.nacks, 20);
  for (let i = 0; i < 5; i++) pool.publish(`after-${i}`);
  const check = async vhost => {
    const c = await amqplib.connect(
      `amqp://${u.username}:${u.password}@${u.host}/${encodeURIComponent(vhost)}`);
    try {
      return (await (await c.createChannel()).checkQueue('q')).messageCount;
    } finally {
      await c.close();
    }
  };
  let landed = 0;
  for (let i = 0; i < 50 && landed < 5; i++) {
    await sleep(100);
    landed = await check(vhosts[1]);
  }
  assert.ok(landed >= 5, `messages in the backup queue: ${landed}`);
  assert.strictEqual(await check(vhosts[0]), 0, 'main rejected everything');
});
