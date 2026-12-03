// #107 backup, round 4: a partial outage (one queue refuses, main acks the rest) with the
// tick's burst of re-sends confirmed in its own read, before the next fresh publish. The
// refusals rescue needs no main ack since the message's first refusal, and only nacks of first
// sends count toward the nack streak.
const { test } = require('node:test');
const assert = require('node:assert');
const { rig, entry, turns } = require('./helpers/i107b-rig');

const failovers = r => r.alertsOf('publisher failover');
const returns = r => r.alertsOf('publisher return');

// main acks every message but those starting with 'audit', which it nacks
function settle(r) {
  for (const ch of r.hosts.m1.channels) {
    const n = ch.confirms.length;
    const msgs = ch.published.slice(ch.published.length - n);
    ch.confirms.splice(0, n).forEach((cb, i) =>
      cb(msgs[i].msg.startsWith('audit') ? new Error('message nacked') : null));
  }
}

for (const every of [500, 1000, 1500]) {
  test(`partial outage, burst confirms, one refused message every ${every} ms for 15 min`,
    async t => {
      const r = rig(t, [entry('m1'), entry('bk', { backup: true })]);
      const drops = [];
      r.pool.on('info', i => { if (i?.message === 'cached message dropped') drops.push(i); });
      await turns(10);
      r.pool.start(2000);
      let ok = 0;
      for (let now = 0; now < 15 * 60000; now += 100) {
        settle(r);                 // read 1: what the tick re-sent
        await turns(2);
        r.pool.publish(`ok-${ok++}`);
        if (now % every === 0) r.pool.publish(`audit-${now}`);
        settle(r);                 // read 2: the fresh publishes
        for (const ch of r.hosts.bk.channels) ch.settle(ch.confirms.length, true);
        await r.advance(100, 100);
      }
      assert.deepStrictEqual(failovers(r), []);
      assert.strictEqual(r.sent('bk').filter(m => m.startsWith('ok-')).length, 0);
      assert.ok(drops.length > 0, 'the refused messages were dropped as on master');
    });
}

// one refused message, main nacks everything it is sent; `acks` other messages are acked once
async function refusedOnce(t, acks) {
  const r = rig(t, [entry('m1'), entry('bk', { backup: true })]);
  const drops = [];
  r.pool.on('info', i => { if (i?.message === 'cached message dropped') drops.push(i.reason); });
  await turns(10);
  r.pool.start(2000);
  r.pool.publish('audit-only');
  for (let now = 0; now < 40000; now += 100) {
    settle(r);
    if (now === 5000) for (let i = 0; i < acks; i++) r.pool.publish(`ok-${i}`);
    settle(r);
    await r.advance(100, 100);
  }
  return { r, drops };
}

test('no main ack since the first refusal: the message is rescued', async t => {
  const { r, drops } = await refusedOnce(t, 0);
  assert.strictEqual(failovers(r).length, 1);
  assert.strictEqual(failovers(r)[0].reason, 'refusals');
  assert.deepStrictEqual(drops, []);
});

test('one main ack since the first refusal: the message is dropped, no failover', async t => {
  const { r, drops } = await refusedOnce(t, 1);
  assert.deepStrictEqual(failovers(r), []);
  assert.deepStrictEqual(drops, ['refused too many times']);
});

test('nacks of re-sends do not count toward the nack streak', async t => {
  const r = rig(t, [entry('m1'), entry('bk', { backup: true })]);
  await turns(10);
  r.pool.start(2000);
  // 12 first sends refused (under the 20), then re-sent by the tick and refused again, 4 times
  for (let i = 0; i < 12; i++) r.pool.publish(`audit-${i}`);
  for (let round = 0; round < 4; round++) {
    settle(r);
    await turns(4);
    await r.advance(2000, 100);
  }
  assert.ok(r.hosts.m1.channels[0].published.length >= 36, 'the tick re-sent them');
  assert.ok(!failovers(r).some(a => a.reason === 'nacks'), JSON.stringify(failovers(r)));
});

test('a full outage still fails over after 20 first-send nacks', async t => {
  const r = rig(t, [entry('m1'), entry('bk', { backup: true })]);
  await turns(10);
  await r.nacks('m1', 19);
  assert.strictEqual(failovers(r).length, 0);
  await r.nacks('m1', 1);
  assert.strictEqual(failovers(r).length, 1);
  assert.strictEqual(failovers(r)[0].reason, 'nacks');
});

// within returnAfterMs of a 'backup down' return the wait is kept; later the usual reset applies
for (const [quiet, expected] of [[0, 20000], [15000, 10000]]) {
  test(`after a backup blip and ${quiet} ms of main in use, the next wait is ${expected}`,
    async t => {
      const r = rig(t, [entry('m1'),
        entry('bk', { backup: true, failover: { nacks: 2, returnAfterMs: 10000 } })]);
      await turns(10);
      const waited = async (wait) => {
        const n = returns(r).length;
        await r.advance(wait - 1);
        assert.strictEqual(returns(r).length, n, `no return before ${wait}`);
        await r.advance(1);
        assert.strictEqual(returns(r).length, n + 1, `return at ${wait}`);
      };
      await r.nacks('m1');
      await waited(10000);
      await r.advance(5000);
      await r.nacks('m1');          // within returnAfterMs of the return: the wait doubles
      r.drop('bk');
      await turns(10);
      assert.strictEqual(returns(r).at(-1).reason, 'backup down');
      await r.restore('bk');
      await r.advance(quiet);
      await r.nacks('m1');
      await waited(expected);
    });
}
