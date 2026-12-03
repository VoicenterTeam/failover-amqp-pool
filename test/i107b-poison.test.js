// #107 backup, round 3: the refusals rescue fires only when main fails broadly, and only for a
// message a backup channel with its exchange can take; the doubling ignores a 'backup down'
// return; the #arm past-due guard does not poll.
const { test } = require('node:test');
const assert = require('node:assert');
const { rig, entry, turns } = require('./helpers/i107b-rig');

const ex = name => ({ exchange: { name } });
const failovers = r => r.alertsOf('publisher failover');
const returns = r => r.alertsOf('publisher return');
const dropsOf = r => {
  const drops = [];
  r.pool.on('info', i => { if (i?.message === 'cached message dropped') drops.push(i.reason); });
  return drops;
};

// main acks every message but those starting with 'poison', which it nacks
function settleMain(r) {
  for (const ch of r.hosts.m1.channels) {
    const pending = ch.confirms.length;
    const msgs = ch.published.slice(ch.published.length - pending);
    ch.confirms.splice(0, pending).forEach((cb, i) => {
      cb(msgs[i].msg.startsWith('poison') ? new Error('message nacked') : null);
    });
  }
}

test('one message main always refuses, the rest acked: no failover, the drop is as on master',
  async t => {
    const r = rig(t, [entry('m1'), entry('bk', { backup: true })]);
    const drops = dropsOf(r);
    await turns(10);
    r.pool.start(2000);
    for (let now = 0; now < 120000; now += 100) {
      r.pool.publish(`ok-${now}`);
      if (now % 1000 === 0) r.pool.publish(`poison-${now}`);
      settleMain(r);
      await r.advance(100, 100);
    }
    assert.deepStrictEqual(failovers(r), []);
    assert.deepStrictEqual(r.sent('bk'), [], 'no healthy message on the backup');
    assert.ok(drops.length >= 100, `the poisoned messages were dropped: ${drops.length}`);
    assert.ok(drops.every(d => d === 'refused too many times'));
  });

test('a message with no alive backup channel of its exchange is dropped at the cap',
  async t => {
    const r = rig(t, [entry('m1', { channels: [ex('ex.main')] }),
      entry('bk', { backup: true, channels: [ex('ex.bk')] })]);
    const drops = dropsOf(r);
    await turns(10);
    r.pool.publish('only');
    r.pool.start(2000);
    const ch = r.hosts.m1.channels[0];
    for (let i = 0; i < 300; i++) {
      ch.settle(ch.confirms.length, false);
      await r.advance(100, 100);
    }
    assert.deepStrictEqual(drops, ['refused too many times']);
    assert.strictEqual(r.pool.msgCache.length, 0);
    assert.deepStrictEqual(failovers(r), []);
  });

test('a failover after a backup down return neither doubles nor resets the wait', async t => {
  const r = rig(t, [entry('m1'),
    entry('bk', { backup: true, failover: { nacks: 2, returnAfterMs: 1000 } })]);
  await turns(10);
  const waited = async (wait) => {
    const n = returns(r).length;
    await r.advance(wait - 1);
    assert.strictEqual(returns(r).length, n, `no return before ${wait}`);
    await r.advance(1);
    assert.strictEqual(returns(r).length, n + 1, `return at ${wait}`);
  };
  await r.nacks('m1');
  await waited(1000);
  await r.advance(500);
  await r.nacks('m1');          // within returnAfterMs of the return: the wait doubles
  r.drop('bk');                 // the backup goes down: a return, no trial
  await turns(10);
  assert.strictEqual(returns(r).at(-1).reason, 'backup down');
  await r.restore('bk');        // seconds later
  await r.nacks('m1');
  assert.strictEqual(failovers(r).length, 3);
  await waited(2000);           // still 2000: not doubled again, not reset
});

test('main and backup both down past downMs: no 1 ms polling timers', async t => {
  const r = rig(t, [entry('m1'), entry('bk', { backup: true })], { down: ['m1', 'bk'] });
  const mocked = global.setTimeout;
  let short = 0;
  global.setTimeout = (fn, ms, ...rest) => {
    if (ms <= 1) short++;
    return mocked(fn, ms, ...rest);
  };
  t.after(() => { global.setTimeout = mocked; });
  await turns(10);
  await r.advance(31000);
  const before = short;
  await r.advance(10000, 100);
  assert.ok(short - before < 5, `1 ms timers in 10 s: ${short - before}`);
  assert.strictEqual(failovers(r).length, 0);
});
