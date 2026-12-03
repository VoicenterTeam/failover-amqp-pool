// #107 backup, round 5: the refusal mark travels on the message's own entry, so shared options
// objects and shared messageIds do not defeat the partial-outage protection, a sendToQueue
// without a messageId is rescued like any message, and the failed-over bypass holds.
const { test } = require('node:test');
const assert = require('node:assert');
const { rig, entry, turns } = require('./helpers/i107b-rig');

const failovers = r => r.alertsOf('publisher failover');

// main acks every message but those starting with 'audit', which it nacks
function settle(r) {
  for (const ch of r.hosts.m1.channels) {
    const n = ch.confirms.length;
    const msgs = ch.published.slice(ch.published.length - n);
    ch.confirms.splice(0, n).forEach((cb, i) =>
      cb(msgs[i].msg.startsWith('audit') ? new Error('message nacked') : null));
  }
}

// the burst-confirm partial outage: the tick's re-sends are confirmed in their own read;
// `props(kind, n)` gives each publish its options
async function partial(t, every, props, viaQueue = false) {
  const r = rig(t, [entry('m1'), entry('bk', { backup: true })]);
  await turns(10);
  r.pool.start(2000);
  for (let now = 0, ok = 0; now < 5 * 60000; now += 100) {
    settle(r);
    await turns(2);
    r.pool.publish(`ok-${ok++}`, 'rr', '', props('ok', now));
    if (now % every !== 0) {
      // no refused message this step
    } else if (viaQueue) {
      r.pool.getAllChannels()[0].sendToQueue('q', `audit-${now}`);
    } else {
      r.pool.publish(`audit-${now}`, 'rr', '', props('audit', now));
    }
    settle(r);
    for (const ch of r.hosts.bk.channels) ch.settle(ch.confirms.length, true);
    await r.advance(100, 100);
  }
  return r;
}
const healthyOnBackup = r => r.sent('bk').filter(m => m.startsWith('ok-')).length;

for (const every of [500, 1000, 1500]) {
  test(`one constant options object for every publish, a refused message every ${every} ms`,
    async t => {
      const OPTS = { persistent: true };
      const r = await partial(t, every, () => OPTS);
      assert.deepStrictEqual(failovers(r), []);
      assert.strictEqual(healthyOnBackup(r), 0);
    });
}

test('business-key messageIds shared by healthy and refused messages', async t => {
  const r = await partial(t, 1000, (kind, n) => ({ messageId: `key-${(n / 100) % 5}` }));
  assert.deepStrictEqual(failovers(r), []);
  assert.strictEqual(healthyOnBackup(r), 0);
});

test('sendToQueue refused every 1.5 s while main acks the rest: no failover', async t => {
  const r = await partial(t, 1500, () => undefined, true);
  assert.deepStrictEqual(failovers(r), []);
  assert.strictEqual(healthyOnBackup(r), 0);
});

test('sendToQueue without a messageId, one per 10 s, main nacks all: rescued, none dropped',
  async t => {
    const r = rig(t, [entry('m1'), entry('bk', { backup: true })]);
    const drops = [];
    r.pool.on('info', i => { if (i?.message === 'cached message dropped') drops.push(i.reason); });
    await turns(10);
    r.pool.start(2000);
    const channel = r.pool.getAllChannels()[0];
    for (let now = 0; now < 120000; now += 100) {
      if (now % 10000 === 0) channel.sendToQueue('q', `sq-${now}`);
      const ch = r.hosts.m1.channels[0];
      ch.settle(ch.confirms.length, false);
      await r.advance(100, 100);
    }
    assert.deepStrictEqual(drops, []);
    assert.ok(failovers(r).length >= 1);
  });

test('already failed over: a main message at the cap moves to the backup although main acked',
  async t => {
    const r = rig(t, [entry('m1'),
      entry('bk', { backup: true, failover: { nacks: 2 } })]);
    await turns(10);
    const drops = [];
    r.pool.on('info', i => { if (i?.message === 'cached message dropped') drops.push(i.reason); });
    const main = r.hosts.m1.channels[0];
    r.pool.start(1000);
    r.pool.publish('late');
    for (let round = 0; round < 5; round++) {
      main.settle(main.confirms.length, false);
      if (round === 0) {          // a main ack after the first refusal moves the ack count
        await turns(4);           // the hand-back marks 'late' first
        r.pool.publish('ok');
        main.settle(1, true);
      }
      await turns(4);
      await r.advance(1000, 1000);
    }
    // 'late' is in flight with its 5 refusals so far; two first sends are refused, which fails
    // over, and then 'late' is refused a sixth time
    assert.strictEqual(main.confirms.length, 1);
    r.pool.publish('f1');
    r.pool.publish('f2');
    main.settle(3, false);
    await turns(4);
    assert.strictEqual(failovers(r).length, 1);
    assert.deepStrictEqual(drops, []);
    await r.advance(2000, 1000);
    assert.ok(r.sent('bk').includes('late'), 'late moved to the backup');
  });

test("the stop() 'unconfirmed' report carries no refusal mark", async t => {
  const r = rig(t, [entry('m1'), entry('bk', { backup: true })]);
  await turns(10);
  const reported = [];
  r.pool.on('unconfirmed', entries => reported.push(...entries));
  const main = r.hosts.m1.channels[0];
  r.pool.start(1000);
  r.pool.publish('resent');
  main.settle(1, false);
  await turns(4);
  await r.advance(1000, 1000);          // re-sent: in flight on the channel, carrying its mark
  r.pool.publish('cached');
  main.settle(2, false);                // 'resent' is refused again, 'cached' once
  await turns(4);                       // both are cached again, with marks
  r.pool.publish('in-flight');
  r.pool.publish('refused-once');
  main.settle(1, false);
  await turns(4);
  t.mock.timers.reset();
  await r.pool.stop({ confirmTimeout: 0, closeTimeout: 0 });
  assert.ok(reported.length >= 3, `entries reported: ${reported.length}`);
  for (const e of reported) {
    assert.ok(!('mark' in e), `no mark key: ${JSON.stringify(e)}`);
    assert.deepStrictEqual(Object.getOwnPropertySymbols(e), [], 'no symbol key either');
  }
});
