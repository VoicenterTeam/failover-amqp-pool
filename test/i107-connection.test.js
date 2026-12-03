// #107: Connection retries with growing waits and jitter, never gives up, and resets its count
// only after a connect that stayed up 30 s.
const { test } = require('node:test');
const assert = require('node:assert');
const { EventEmitter } = require('node:events');
const amqplib = require('amqplib');
const Connection = require('../Connection');
const { installClock, turns, seeded } = require('./helpers/i107-clock');

const URL_FAKE = 'amqp://u:p@rabbit.example:5672/';
const BASE = [2000, 4000, 8000, 16000, 32000, 48000, 48000, 48000];
const retry = h => !h.unrefd;   // the connection's retry timer; the 30 s reset timer is unref'd

// amqplib.connect fails while up() is false; every call is logged with the virtual time
function fakeConnect(t, clock, up = () => false) {
  const real = amqplib.connect;
  const calls = [];
  const made = [];
  amqplib.connect = (url) => {
    calls.push({ url, at: clock.now });
    if (!up(url)) return Promise.reject(new Error('ECONNREFUSED'));
    const conn = new EventEmitter();
    conn.close = () => Promise.resolve();
    conn.createConfirmChannel = () => new Promise(() => {});
    made.push(conn);
    return Promise.resolve(conn);
  };
  t.after(() => { amqplib.connect = real; });
  return { calls, made };
}
function make(t, config = {}) {
  const conn = new Connection(URL_FAKE, config);
  conn.on('error', () => {});
  t.after(() => conn.disconnect());
  return conn;
}
// fires the next retry timer and lets the failed connect settle
async function step(clock) {
  assert.ok(clock.fireNext(retry), 'a retry is pending');
  await turns();
}

const DRAWS = [[0, 'lowest', 0.75], [0.5, 'middle', 1], [0.999999, 'highest', 1.25]];
for (const [random, label, lo] of DRAWS) {
  test(`connect failing every time: waits 1..8 at the ${label} draw`, async t => {
    t.mock.method(Math, 'random', () => random);
    const clock = installClock(t);
    fakeConnect(t, clock);
    const conn = make(t);
    conn.start();
    await turns();
    const seen = [];
    for (let i = 0; i < 8; i++) {
      seen.push(clock.timers.filter(retry)[0].ms);
      await step(clock);
    }
    assert.deepStrictEqual(seen, BASE.map(b => Math.round(b * lo)));
  });
}

test('200 failures in a row still schedule another attempt, and nothing closes or disconnects',
  async t => {
    t.mock.method(Math, 'random', seeded(3));
    const clock = installClock(t);
    const { calls } = fakeConnect(t, clock);
    const conn = make(t);
    const disconnect = t.mock.method(conn, 'disconnect');
    const seen = [];
    conn.start();
    await turns();
    for (let i = 0; i < 200; i++) {
      const pending = clock.timers.filter(retry);
      assert.strictEqual(pending.length, 1, `attempt ${i + 1} is scheduled`);
      seen.push(pending[0].ms);
      await step(clock);
    }
    assert.strictEqual(clock.timers.filter(retry).length, 1, 'a 201st is scheduled');
    assert.strictEqual(calls.length, 201);
    assert.ok(seen.every(ms => ms <= 60000), 'the cap holds');
    assert.ok(seen.slice(5).every(ms => ms >= 36000), 'from the 6th wait: 36 to 60 s');
    assert.strictEqual(disconnect.mock.callCount(), 0);
    assert.strictEqual(conn.reconnectOnClose, true);
  });

test('a connect that stays up 30 s resets the wait; one that closes at 10 s does not',
  async t => {
    t.mock.method(Math, 'random', () => 0);
    const clock = installClock(t);
    let up = false;
    const { made } = fakeConnect(t, clock, () => up);
    const conn = make(t);
    conn.start();
    await turns();
    for (let i = 0; i < 3; i++) await step(clock);   // attempts 1..3 failed; 4th is pending
    assert.strictEqual(clock.timers.filter(retry)[0].ms, 12000);
    up = true;
    await step(clock);
    assert.strictEqual(made.length, 1);
    clock.advance(30000);
    made[0].emit('close');
    assert.strictEqual(clock.timers.filter(retry)[0].ms, 1500, 'after 30 s up: the first wait');
    // a second connect that flaps at 10 s
    await step(clock);
    assert.strictEqual(made.length, 2);
    clock.advance(10000);
    made[1].emit('close');
    assert.strictEqual(clock.timers.filter(retry)[0].ms, 3000, 'closed at 10 s: attempt 2');
    await step(clock);
    clock.advance(29999);
    made[2].emit('close');
    assert.strictEqual(clock.timers.filter(retry)[0].ms, 6000, 'closed at 29.999 s: attempt 3');
  });

test('disconnect() clears the reset timer and the pending retry', async t => {
  const clock = installClock(t);
  const { made } = fakeConnect(t, clock, () => true);
  const conn = make(t);
  conn.start();
  await turns();
  assert.strictEqual(made.length, 1);
  assert.strictEqual(clock.timers.length, 1, 'the reset timer');
  assert.strictEqual(clock.timers[0].ms, 30000);
  assert.ok(clock.timers[0].unrefd);
  await conn.disconnect();
  assert.strictEqual(clock.timers.length, 0);
});

test('reconnectMaxInterval and retryJitter are read from the connection config', async t => {
  const clock = installClock(t);
  fakeConnect(t, clock);
  const conn = make(t, { reconnectInterval: 1500, reconnectMaxInterval: 6000, retryJitter: 0 });
  conn.start();
  await turns();
  const seen = [];
  for (let i = 0; i < 5; i++) {
    seen.push(clock.timers.filter(retry)[0].ms);
    await step(clock);
  }
  assert.deepStrictEqual(seen, [1500, 3000, 6000, 6000, 6000]);
});

test('two pools losing one broker at the same instant rarely retry together', async t => {
  t.mock.method(Math, 'random', seeded(12345));
  const clock = installClock(t);
  const { calls } = fakeConnect(t, clock);
  let close = 0;
  const PAIRS = 1000;
  for (let p = 0; p < PAIRS; p++) {
    clock.timers.length = 0;
    clock.now = 0;
    calls.length = 0;
    const a = make(t);
    const b = make(t);
    a.url = 'amqp://a/'; b.url = 'amqp://b/';
    a.start(); b.start();
    await turns(2);
    for (let i = 0; i < 6; i++) {
      assert.ok(clock.fireNext(retry));
      await turns(2);
    }
    const third = (host) => calls.filter(c => c.url === host)[3].at;   // 0 = first connect
    if (Math.abs(third('amqp://a/') - third('amqp://b/')) <= 100) close++;
    await a.disconnect(); await b.disconnect();
  }
  assert.ok(close / PAIRS < 0.05, `${close} of ${PAIRS} pairs retried within 100 ms`);
});
