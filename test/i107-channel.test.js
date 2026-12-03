// #107: a Channel's create retry waits with jitter up to channelRetryMaxInterval (60 s by
// default) and resets only after a create that stayed up 30 s.
const { test } = require('node:test');
const assert = require('node:assert');
const Channel = require('../Channel');
const { FakeAmqpChannel } = require('./helpers/fakes');
const { installClock, turns } = require('./helpers/i107-clock');

// a live connection whose queue declare fails while broken.on is true
function rig(t, config = {}) {
  const broken = { on: true };
  const amqpChannels = [];
  const connection = {
    alive: true, reconnectInterval: 1500, config,
    amqpConnection: {
      createConfirmChannel: () => {
        const c = new FakeAmqpChannel();
        c.strictQueues = true;
        if (broken.on) {
          c.assertQueue = () => Promise.reject(Object.assign(new Error('406'), { code: 406 }));
        }
        amqpChannels.push(c);
        return Promise.resolve(c);
      }
    }
  };
  const channel = new Channel(connection, { queue: { name: 'q' } });
  channel.on('error', () => {});
  t.after(() => channel.close());
  return { channel, broken, amqpChannels, connection };
}
const nextWait = (clock) => {
  assert.strictEqual(clock.timers.length, 1, 'one retry is pending');
  return clock.timers[0].ms;
};
async function failOnce(clock) {
  assert.ok(clock.fireNext());
  await turns();
}

test('create failing every time: waits grow to the 60 s default cap', async t => {
  let random = 0.999999;
  t.mock.method(Math, 'random', () => random);
  const clock = installClock(t);
  const { channel } = rig(t);
  channel.create();
  await turns();
  const seen = [];
  for (let i = 0; i < 9; i++) { seen.push(nextWait(clock)); await failOnce(clock); }
  assert.deepStrictEqual(seen, [2500, 5000, 10000, 20000, 40000, 60000, 60000, 60000, 60000]);
  assert.ok(clock.log.every(h => h.unrefd), 'timers are unref\'d');
});

test('create failing every time: the lowest draw starts at reconnectInterval', async t => {
  t.mock.method(Math, 'random', () => 0);
  const clock = installClock(t);
  const { channel } = rig(t);
  channel.create();
  await turns();
  const seen = [];
  for (let i = 0; i < 8; i++) { seen.push(nextWait(clock)); await failOnce(clock); }
  assert.deepStrictEqual(seen, [1500, 3000, 6000, 12000, 24000, 36000, 36000, 36000]);
});

test('channelRetryMaxInterval and retryJitter are read from the connection config', async t => {
  const clock = installClock(t);
  const { channel } = rig(t, { channelRetryMaxInterval: 5000, retryJitter: 0 });
  channel.create();
  await turns();
  const seen = [];
  for (let i = 0; i < 5; i++) { seen.push(nextWait(clock)); await failOnce(clock); }
  assert.deepStrictEqual(seen, [1500, 3000, 5000, 5000, 5000]);
});

// fails 3 times, then a create that works; returns with the channel alive
async function upAfterThreeFailures(clock, env) {
  env.channel.create();
  await turns();
  for (let i = 0; i < 3; i++) await failOnce(clock);   // the 4th retry is pending
  assert.strictEqual(nextWait(clock), 12000);
  env.broken.on = false;
  await failOnce(clock);
  assert.strictEqual(env.channel.isAlive, true);
}
// the channel's amqplib channel closes; the next read of alive creates again, and fails
async function flap(env) {
  env.broken.on = true;
  env.amqpChannels.at(-1).emit('close');
  assert.strictEqual(env.channel.isAlive, false);
  void env.channel.alive;
  await turns();
}

test('a create that stayed up 30 s resets the wait', async t => {
  t.mock.method(Math, 'random', () => 0);
  const clock = installClock(t);
  const env = rig(t);
  await upAfterThreeFailures(clock, env);
  clock.advance(30000);
  await flap(env);
  assert.strictEqual(nextWait(clock), 1500);
});

test('a channel that closes at 10 s keeps backing off, and so at 29.999 s', async t => {
  t.mock.method(Math, 'random', () => 0);
  const clock = installClock(t);
  const env = rig(t);
  await upAfterThreeFailures(clock, env);
  clock.advance(10000);
  await flap(env);
  assert.strictEqual(nextWait(clock), 24000, 'attempt 5, after four failures');
  env.broken.on = false;
  await failOnce(clock);
  assert.strictEqual(env.channel.isAlive, true);
  clock.advance(29999);
  await flap(env);
  assert.strictEqual(nextWait(clock), 36000, 'attempt 6');
});

test('close() clears the reset timer', async t => {
  const clock = installClock(t);
  const env = rig(t);
  env.broken.on = false;
  env.channel.create();
  await turns();
  assert.strictEqual(env.channel.isAlive, true);
  assert.deepStrictEqual(clock.timers.map(h => h.ms), [30000]);
  await env.channel.close();
  assert.strictEqual(clock.timers.length, 0);
});
