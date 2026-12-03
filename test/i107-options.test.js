// #107: option values read as amqplib's toFiniteNumber does (numeric strings work, as on 4.2.0),
// no wait is shorter than reconnectInterval, and retryJitter is in [0, 1).
const { test } = require('node:test');
const assert = require('node:assert');
const { EventEmitter } = require('node:events');
const amqplib = require('amqplib');
const Connection = require('../Connection');
const { Backoff } = require('../backoff');
const { installClock, turns, seeded } = require('./helpers/i107-clock');

const sequence = (opts, n) => {
  const b = new Backoff(() => opts);
  return Array.from({ length: n }, () => b.next());
};

test('numeric strings are read as numbers', () => {
  const opts = { interval: '3000', max: '12000', jitter: '0' };
  assert.deepStrictEqual(sequence(opts, 5), [3000, 6000, 12000, 12000, 12000]);
});

test('a numeric string that is negative, or a max of 0, takes the default', t => {
  t.mock.method(Math, 'random', () => 0.5);
  assert.deepStrictEqual(sequence({ interval: '-5', max: '0', jitter: '-1' }, 7),
    [2000, 4000, 8000, 16000, 32000, 48000, 48000]);
  assert.deepStrictEqual(sequence({ interval: 1500, max: 0, jitter: 0.25 }, 7),
    [2000, 4000, 8000, 16000, 32000, 48000, 48000]);
});

test('a Connection given reconnectInterval as a string waits that long', async t => {
  const clock = installClock(t);
  const real = amqplib.connect;
  amqplib.connect = () => Promise.reject(new Error('ECONNREFUSED'));
  t.after(() => { amqplib.connect = real; });
  const conn = new Connection('amqp://u:p@rabbit.example:5672/',
    { reconnectInterval: '3000', retryJitter: '0', reconnectMaxInterval: '3000' });
  conn.on('error', () => {});
  t.after(() => conn.disconnect());
  conn.start();
  await turns();
  assert.deepStrictEqual(clock.timers.map(h => h.ms), [3000]);
});

test('reconnectInterval above the max: every wait is at least reconnectInterval', t => {
  for (const random of [0, 0.5, 0.999999]) {
    t.mock.method(Math, 'random', () => random);
    const waits = sequence({ interval: 120000, max: 60000, jitter: 0.25 }, 6);
    assert.ok(waits.every(w => w >= 120000), `draw ${random}: ${waits}`);
    t.mock.restoreAll();
  }
});

test('interval equal to the max with the default jitter: no wait below the interval', t => {
  t.mock.method(Math, 'random', seeded(11));
  const opts = { interval: 1500, max: 1500, jitter: 0.25 };
  for (let i = 0; i < 300; i++) {
    const waits = sequence(opts, 8);
    assert.ok(waits.every(w => w >= 1500), `${waits}`);
  }
});

test('the default jitter never gives a wait below the interval, odd intervals included', t => {
  t.mock.method(Math, 'random', () => 0);
  for (const interval of [1, 7, 333, 1001, 1500, 2999]) {
    const waits = sequence({ interval, max: 60000, jitter: 0.25 }, 8);
    assert.ok(waits.every(w => w >= interval), `${interval}: ${waits}`);
  }
});

test('retryJitter of 1 or more takes the default', t => {
  t.mock.method(Math, 'random', () => 0);
  for (const jitter of [1, 1.5, '1', 2]) {
    assert.deepStrictEqual(sequence({ interval: 1500, max: 60000, jitter }, 3),
      [1500, 3000, 6000], `jitter ${jitter}`);
  }
});
