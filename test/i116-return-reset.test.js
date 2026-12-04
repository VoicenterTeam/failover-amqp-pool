// #116: a main connection that comes back after a drop sets the return wait back to
// returnAfterMs. While main stays connected the trial doubling is as in 4.3.0.
const { test } = require('node:test');
const assert = require('node:assert');
const { rig, entry, turns } = require('./helpers/i107b-rig');

const failovers = r => r.alertsOf('publisher failover');
const returns = r => r.alertsOf('publisher return');
// when the last channel of `name` came alive ('ready' or 'recreated')
const aliveAt = (r, name) => r.ready.filter(e => e.url.includes(name)).at(-1).at;

// Three nack failovers on m1, each quick after the return before it: the next return waits
// 4 x returnAfterMs. Ends right after the third failover.
async function doubledTwice(r, base) {
  for (const [wait, gap] of [[base, 0], [2 * base, base / 2], [4 * base, base / 10]]) {
    await r.advance(gap);
    await r.nacks('m1');
    if (wait === 4 * base) break;
    const n = returns(r).length;
    await r.advance(wait);
    assert.strictEqual(returns(r).length, n + 1, `return at ${wait}`);
  }
  assert.strictEqual(failovers(r).length, 3);
}

// expects no 'publisher return' before `from + wait`, and one at it
async function returnsAt(r, from, wait) {
  const n = returns(r).length;
  await r.advance(from + wait - 1 - Date.now());
  assert.strictEqual(returns(r).length, n, `no return before ${wait}`);
  await r.advance(1);
  assert.strictEqual(returns(r).length, n + 1, `return at ${wait}`);
}

test('main reconnects after a drop: the return comes returnAfterMs after main is alive',
  async t => {
    const r = rig(t, [entry('m1'),
      entry('bk', { backup: true, failover: { nacks: 2, returnAfterMs: 1000 } })]);
    await turns(10);
    await doubledTwice(r, 1000);
    r.drop('m1');
    await r.advance(5000);
    assert.strictEqual(returns(r).length, 2, 'no return while main is down');
    await r.restore('m1');
    await returnsAt(r, aliveAt(r, 'm1'), 1000);
    r.pool.publish('main-again');
    assert.ok(r.sent('m1').includes('main-again'));
  });

// The reset runs before the app's listeners: a throw in one of them cannot skip it
test('an app connection listener that throws: the return still comes returnAfterMs after main',
  async t => {
    const r = rig(t, [entry('m1'),
      entry('bk', { backup: true, failover: { nacks: 2, returnAfterMs: 1000 } })]);
    await turns(10);
    await doubledTwice(r, 1000);
    r.pool.on('connection', () => { throw new Error('app connection'); });
    r.drop('m1');
    await r.advance(5000);
    await r.restore('m1');
    assert.ok(r.errors.some(e => e.error?.message === 'app connection'), 'reported as error');
    await returnsAt(r, aliveAt(r, 'm1'), 1000);
  });

test('an app close listener that throws: the return still comes returnAfterMs after main',
  async t => {
    const r = rig(t, [entry('m1'),
      entry('bk', { backup: true, failover: { nacks: 2, returnAfterMs: 1000 } })]);
    await turns(10);
    await doubledTwice(r, 1000);
    r.pool.on('close', () => { throw new Error('app close'); });
    // the connection's 'close' is a plain emit: the throw reaches whoever closed it
    assert.throws(() => r.drop('m1'), /app close/);
    await r.advance(5000);
    await r.restore('m1');
    await returnsAt(r, aliveAt(r, 'm1'), 1000);
  });

// A reconnect starts the trial state over: a return before it no longer counts as a trial
test('main reconnects soon after a trial return: the next failover waits returnAfterMs',
  async t => {
    const base = 10000;
    const r = rig(t, [entry('m1'),
      entry('bk', { backup: true, failover: { nacks: 2, returnAfterMs: base } })]);
    await turns(10);
    await r.nacks('m1');
    await returnsAt(r, failovers(r).at(-1).at, base);
    await r.advance(500);
    await r.nacks('m1');
    await returnsAt(r, failovers(r).at(-1).at, 2 * base);
    const trial = returns(r).at(-1).at;
    r.drop('m1');
    await r.restore('m1');
    assert.ok(Date.now() - trial < base, 'main is back within returnAfterMs of the return');
    assert.strictEqual(failovers(r).length, 2, 'no failover while main was down');
    // two first sends on m1's new channel, both nacked
    r.pool.publish('n1');
    r.pool.publish('n2');
    r.hosts.m1.channels.at(-1).settle(2, false);
    await turns(4);
    assert.strictEqual(failovers(r).length, 3);
    await returnsAt(r, failovers(r).at(-1).at, base);
  });

test('main stays connected and nacks: the default wait doubles 60 s, 120 s, 240 s', async t => {
  const r = rig(t, [entry('m1'), entry('bk', { backup: true, failover: { nacks: 2 } })]);
  await turns(10);
  for (const [wait, gap] of [[60000, 0], [120000, 30000], [240000, 1000]]) {
    await r.advance(gap);
    await r.nacks('m1');
    await returnsAt(r, failovers(r).at(-1).at, wait);
  }
});

test('a main channel re-created on a connection that stayed up keeps the doubled wait',
  async t => {
    const r = rig(t, [entry('m1'),
      entry('bk', { backup: true, failover: { nacks: 2, returnAfterMs: 1000 } })]);
    await turns(10);
    await doubledTwice(r, 1000);
    const connects = r.hosts.m1.connects;
    r.hosts.m1.channels[0].emit('close');
    await turns(4);
    await r.advance(500);
    // a publish reads the channels, which re-creates the closed one
    r.pool.publish('on-backup');
    await turns(10);
    assert.ok(r.sent('bk').includes('on-backup'));
    assert.strictEqual(r.hosts.m1.channels.length, 2, 'the channel was re-created');
    assert.strictEqual(r.hosts.m1.connects, connects, 'on the same connection');
    await returnsAt(r, aliveAt(r, 'm1'), 4000);
  });

test('the first connect of a main connection keeps the doubled wait', async t => {
  // m2 is down from the start and retries every 500 ms
  const m2 = entry('m2');
  Object.assign(m2.connection, { reconnectInterval: 500, reconnectMaxInterval: 500,
    retryJitter: 0 });
  const r = rig(t, [entry('m1'), m2,
    entry('bk', { backup: true, failover: { nacks: 2, returnAfterMs: 1000 } })],
  { down: ['m2'] });
  await turns(10);
  await doubledTwice(r, 1000);
  const at = failovers(r).at(-1).at;
  await r.restore('m2');
  assert.strictEqual(r.hosts.m2.conns.length, 1, 'm2 connected once');
  assert.ok(aliveAt(r, 'm2') < at + 4000, 'm2 came up before the return was due');
  await returnsAt(r, at, 4000);
});

test('the first connect of a main connection keeps the trial: a quick failover still doubles',
  async t => {
    const base = 10000;
    // m2 is down from the start and retries every 500 ms
    const m2 = entry('m2');
    Object.assign(m2.connection, { reconnectInterval: 500, reconnectMaxInterval: 500,
      retryJitter: 0 });
    const r = rig(t, [entry('m1'), m2,
      entry('bk', { backup: true, failover: { nacks: 2, returnAfterMs: base } })],
    { down: ['m2'] });
    await turns(10);
    await r.nacks('m1');
    await returnsAt(r, failovers(r).at(-1).at, base);
    const trial = returns(r).at(-1).at;
    await r.restore('m2');
    assert.strictEqual(r.hosts.m2.conns.length, 1, 'm2 connected once');
    await r.nacks('m1');
    assert.strictEqual(failovers(r).length, 2);
    assert.ok(failovers(r).at(-1).at - trial < base, 'the failover is within base of the return');
    await returnsAt(r, failovers(r).at(-1).at, 2 * base);
  });

test('a backup connection that drops and reconnects keeps the doubled wait', async t => {
  // bk2 retries every 500 ms; bk1 stays up, so publishing stays on the backup
  const bk2 = entry('bk2', { backup: true });
  Object.assign(bk2.connection, { reconnectInterval: 500, reconnectMaxInterval: 500,
    retryJitter: 0 });
  const r = rig(t, [entry('m1'),
    entry('bk1', { backup: true, failover: { nacks: 2, returnAfterMs: 1000 } }), bk2]);
  await turns(10);
  await doubledTwice(r, 1000);
  const at = failovers(r).at(-1).at;
  const connects = r.hosts.bk2.connects;
  r.drop('bk2');
  await r.restore('bk2');
  assert.ok(r.hosts.bk2.connects > connects, 'bk2 reconnected');
  assert.ok(aliveAt(r, 'bk2') < at + 4000, 'bk2 came back before the return was due');
  await returnsAt(r, at, 4000);
});
