// #107 backup: what happens in failover mode, and the return to main.
const { test } = require('node:test');
const assert = require('node:assert');
const { rig, entry, turns } = require('./helpers/i107b-rig');

const failovers = r => r.alertsOf('publisher failover');
const returns = r => r.alertsOf('publisher return');
const ex = name => ({ exchange: { name } });

test('in failover, rr, the default, all and a filter publish on the backup only', async t => {
  const r = rig(t, [entry('m1'), entry('m2'), entry('bk', { backup: true })]);
  await turns(10);
  await r.nacks('m1', 20);
  assert.strictEqual(failovers(r).length, 1);
  r.pool.publish('a', 'rr');
  r.pool.publish('b');
  r.pool.publish('c', 'all');
  r.pool.publish('d', chans => chans);
  assert.deepStrictEqual(r.sent('bk'), ['a', 'b', 'c', 'd']);
  assert.ok(!r.sent('m2').includes('a'));
});

test('cached for a main channel: moves to the backup channel with the same exchange',
  async t => {
    const r = rig(t, [entry('m1', { channels: [ex('ex.a'), ex('ex.b')] }),
      entry('b1', { backup: true, channels: [ex('ex.c'), ex('ex.a')] }),
      entry('b2', { backup: true, failover: { nacks: 2 }, channels: [ex('ex.a')] })]);
    await turns(10);
    r.pool.publish('to-a', c => [c[0]]);
    r.pool.publish('to-b', c => [c[1]]);
    for (const channel of r.hosts.m1.channels) channel.settle(1, false);
    await turns(4);
    assert.strictEqual(failovers(r).length, 1);
    assert.strictEqual(r.pool.msgCache.length, 2);
    r.pool.start(1000);
    await r.advance(1000, 1000);
    assert.deepStrictEqual(r.sent('b1'), ['to-a'], 'the first backup channel with ex.a');
    assert.deepStrictEqual(r.sent('b2'), []);
    assert.deepStrictEqual(r.pool.msgCache.map(e => e.msg), ['to-b'], 'no ex.b on a backup');
  });

test('no return before 60 s of alive main; a return at 60 s', async t => {
  const r = rig(t, [entry('m1'), entry('bk', { backup: true })], { down: ['m1'] });
  await turns(10);
  await r.advance(30000);
  assert.strictEqual(failovers(r).length, 1);
  await r.restore('m1');
  const back = r.ready.filter(e => e.url.includes('m1')).at(-1).at;
  r.pool.publish('still-backup');
  assert.deepStrictEqual(r.sent('bk'), ['still-backup']);
  await r.advance(back + 59999 - Date.now());
  assert.strictEqual(returns(r).length, 0);
  await r.advance(1);
  assert.strictEqual(returns(r).length, 1);
  r.pool.publish('main-again');
  assert.deepStrictEqual(r.sent('m1'), ['main-again']);
});

test('a break in main restarts the wait', async t => {
  const r = rig(t, [entry('m1'), entry('bk', { backup: true })], { down: ['m1'] });
  await turns(10);
  await r.advance(30000);
  await r.restore('m1');
  await r.advance(40000);
  r.drop('m1');
  await r.advance(5000);
  await r.restore('m1');
  const back = r.ready.filter(e => e.url.includes('m1')).at(-1).at;
  await r.advance(back + 59999 - Date.now());
  assert.strictEqual(returns(r).length, 0);
  await r.advance(1);
  assert.strictEqual(returns(r).length, 1);
});

// A nack failover leaves main's channel alive. After a return, a failover within returnAfterMs
// doubles the next wait (cap 16x); main in use for returnAfterMs resets it.
test('trial return: the wait doubles on a quick second failover and resets after a stable one',
  async t => {
    const failover = { nacks: 2, returnAfterMs: 1000 };
    const r = rig(t, [entry('m1'), entry('bk', { backup: true, failover })]);
    await turns(10);
    const cycle = async (wait, gap) => {
      await r.advance(gap);
      await r.nacks('m1');
      const n = returns(r).length;
      await r.advance(wait - 1);
      assert.strictEqual(returns(r).length, n, `no return before ${wait}`);
      await r.advance(1);
      assert.strictEqual(returns(r).length, n + 1, `return at ${wait}`);
    };
    await cycle(1000, 0);      // the first failover waits returnAfterMs
    await cycle(2000, 500);    // 500 ms after the return: doubled
    await cycle(4000, 100);    // doubled again
    await cycle(1000, 1500);   // main was in use for 1500 ms: back to returnAfterMs
  });

test('trial return: the wait is capped at 16 x returnAfterMs', async t => {
  const r = rig(t, [entry('m1'),
    entry('bk', { backup: true, failover: { nacks: 2, returnAfterMs: 1000 } })]);
  await turns(10);
  const waits = [1000, 2000, 4000, 8000, 16000, 16000, 16000];
  for (const wait of waits) {
    await r.nacks('m1');
    const n = returns(r).length;
    await r.advance(wait - 1);
    assert.strictEqual(returns(r).length, n, `no return before ${wait}`);
    await r.advance(1);
    assert.strictEqual(returns(r).length, n + 1, `return at ${wait}`);
  }
});

test('a cached message for a backup channel goes to main after the return', async t => {
  const r = rig(t, [entry('m1'),
    entry('bk', { backup: true, failover: { nacks: 2, returnAfterMs: 1000 } })]);
  await turns(10);
  await r.nacks('m1');
  r.pool.publish('on-backup');
  r.hosts.bk.channels[0].settle(1, false);
  await turns(4);
  await r.advance(1000);
  assert.strictEqual(returns(r).length, 1);
  r.pool.start(1000);
  await r.advance(1000, 1000);
  assert.ok(r.sent('m1').includes('on-backup'));
});
