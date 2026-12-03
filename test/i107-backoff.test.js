// #107: the retry wait formula (amqplib's calculateBuiltinDelay, with the first wait never below
// reconnectInterval), its option checks, and the 30 s reset rule of the Backoff counter.
const { test } = require('node:test');
const assert = require('node:assert');
const { backoffDelay, Backoff } = require('../backoff');
const { installClock, seeded } = require('./helpers/i107-clock');

const OPTS = { interval: 1500, max: 60000, jitter: 0.25 };
// the base of each wait with the defaults: min(48000, 2000 * 2^(n-1))
const BASE = [2000, 4000, 8000, 16000, 32000, 48000, 48000, 48000];
const waits = (random) => BASE.map((_, i) => {
  const orig = Math.random;
  Math.random = () => random;
  try {
    return backoffDelay(i + 1, OPTS.interval, OPTS.max, OPTS.jitter);
  } finally {
    Math.random = orig;
  }
});

test('waits 1..8 at the lowest draw start at reconnectInterval and double', () => {
  assert.deepStrictEqual(waits(0), [1500, 3000, 6000, 12000, 24000, 36000, 36000, 36000]);
});

test('waits 1..8 at the middle draw are the bases', () => {
  assert.deepStrictEqual(waits(0.5), BASE);
});

test('waits 1..8 at the highest draw end at 2.5 s and reach 60 s, never above', () => {
  assert.deepStrictEqual(waits(0.999999), [2500, 5000, 10000, 20000, 40000, 60000, 60000, 60000]);
});

test('the cap is never exceeded and no wait is below its lowest, over 20000 draws', t => {
  t.mock.method(Math, 'random', seeded(7));
  for (let n = 1; n <= 20; n++) {
    const lowest = Math.min(48000, 2000 * 2 ** (n - 1)) * 0.75;
    for (let i = 0; i < 1000; i++) {
      const w = backoffDelay(n, 1500, 60000, 0.25);
      assert.ok(w <= 60000 && w >= Math.floor(lowest), `attempt ${n}: ${w}`);
    }
  }
});

test('jitter 0 gives the exact doubling sequence up to max', () => {
  const seq = [1, 2, 3, 4, 5, 6, 7, 8].map(n => backoffDelay(n, 1500, 60000, 0));
  assert.deepStrictEqual(seq, [1500, 3000, 6000, 12000, 24000, 48000, 60000, 60000]);
});

test('jitter 0 with max equal to reconnectInterval is a fixed wait', () => {
  const seq = [1, 2, 3, 9].map(n => backoffDelay(n, 1500, 1500, 0));
  assert.deepStrictEqual(seq, [1500, 1500, 1500, 1500]);
});

test('bad option values take the defaults', t => {
  t.mock.method(Math, 'random', () => 0.5);
  const want = [2000, 4000, 8000, 16000, 32000, 48000, 48000];
  for (const bad of [NaN, Infinity, -1, 'x', null, undefined, {}]) {
    const b = new Backoff(() => ({ interval: bad, max: bad, jitter: bad }));
    assert.deepStrictEqual(want.map(() => b.next()), want, `value ${String(bad)}`);
  }
  const jitterOut = new Backoff(() => ({ interval: 1500, max: 60000, jitter: 2 }));
  assert.strictEqual(jitterOut.next(), 2000);
  const neg = new Backoff(() => ({ interval: 1500, max: 60000, jitter: -0.1 }));
  assert.strictEqual(neg.next(), 2000);
});

test('a good option value is used, jitter 0 and 1 included', () => {
  const zero = new Backoff(() => ({ interval: 100, max: 1000, jitter: 0 }));
  assert.deepStrictEqual([1, 2, 3, 4, 5].map(() => zero.next()), [100, 200, 400, 800, 1000]);
  const one = new Backoff(() => ({ interval: 100, max: 1000, jitter: 1 }));
  for (let i = 0; i < 20; i++) assert.ok(one.next() <= 1000);
});

test('the count resets only after a success that lasted 30 s', t => {
  t.mock.method(Math, 'random', () => 0);
  const clock = installClock(t);
  const b = new Backoff(() => OPTS);
  assert.deepStrictEqual([b.next(), b.next(), b.next()], [1500, 3000, 6000]);
  b.succeeded();
  clock.advance(29999);
  assert.strictEqual(b.next(), 12000, 'a failure at 29.999 s keeps backing off');
  b.succeeded();
  clock.advance(30000);
  assert.strictEqual(b.next(), 1500, 'a success that lasted 30 s starts over');
  b.succeeded();
  clock.advance(10000);
  b.stop();
  clock.advance(60000);
  assert.strictEqual(b.next(), 3000, 'a stop at 10 s: no reset, the next is attempt 2');
  assert.ok(clock.log.every(h => h.unrefd), 'the reset timer is unref\'d');
  assert.strictEqual(clock.timers.length, 0, 'next() and stop() leave no timer behind');
});
