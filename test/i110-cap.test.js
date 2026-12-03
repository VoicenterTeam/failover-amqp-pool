// #110 item 1: each cap wins as on 4.2.0. A channel create retry never waits above
// channelRetryMaxInterval, even when that is below reconnectInterval; a reconnect never waits
// less than reconnectInterval, whatever reconnectMaxInterval is.
const { test } = require('node:test');
const assert = require('node:assert');
const amqplib = require('amqplib');
const Channel = require('../Channel');
const Connection = require('../Connection');
const { FakeAmqpChannel } = require('./helpers/fakes');
const { installClock, turns } = require('./helpers/i107-clock');

// a live connection whose queue declare always fails
function rig(t, reconnectInterval, config) {
  const connection = {
    alive: true, reconnectInterval, config,
    amqpConnection: {
      createConfirmChannel: () => {
        const c = new FakeAmqpChannel();
        c.strictQueues = true;
        c.assertQueue = () => Promise.reject(Object.assign(new Error('406'), { code: 406 }));
        return Promise.resolve(c);
      }
    }
  };
  const channel = new Channel(connection, { queue: { name: 'q' } });
  channel.on('error', () => {});
  t.after(() => channel.close());
  return channel;
}

async function channelWaits(t, reconnectInterval, config, n = 7) {
  const clock = installClock(t);
  const channel = rig(t, reconnectInterval, config);
  channel.create();
  await turns();
  const seen = [];
  for (let i = 0; i < n; i++) {
    assert.strictEqual(clock.timers.length, 1, 'one retry is pending');
    seen.push(clock.timers[0].ms);
    assert.ok(clock.fireNext());
    await turns();
  }
  return seen;
}

for (const random of [0, 0.5, 0.999999]) {
  test(`channelRetryMaxInterval below reconnectInterval wins (draw ${random})`, async t => {
    t.mock.method(Math, 'random', () => random);
    const seen = await channelWaits(t, 5000, { channelRetryMaxInterval: 2000 });
    assert.deepStrictEqual(seen, [2000, 2000, 2000, 2000, 2000, 2000, 2000]);
  });
}

test('the default channel cap wins over a reconnectInterval above it', async t => {
  t.mock.method(Math, 'random', () => 0.5);
  const seen = await channelWaits(t, 120000, {}, 3);
  assert.deepStrictEqual(seen, [60000, 60000, 60000]);
});

test('a reconnect waits at least reconnectInterval above reconnectMaxInterval', async t => {
  t.mock.method(Math, 'random', () => 0);
  const clock = installClock(t);
  const real = amqplib.connect;
  amqplib.connect = () => Promise.reject(new Error('ECONNREFUSED'));
  t.after(() => { amqplib.connect = real; });
  const conn = new Connection('amqp://u:p@rabbit.example:5672/',
    { reconnectInterval: 120000, reconnectMaxInterval: 60000 });
  conn.on('error', () => {});
  t.after(() => conn.disconnect());
  conn.start();
  await turns();
  const seen = [];
  for (let i = 0; i < 3; i++) {
    seen.push(clock.timers[0].ms);
    assert.ok(clock.fireNext());
    await turns();
  }
  assert.deepStrictEqual(seen, [120000, 120000, 120000]);
});
