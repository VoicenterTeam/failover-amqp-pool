// #107: a channel that is down never has its attempt count reset by the 30 s timer of an earlier
// success. Two ways down: the connection drops (alive set false), and a consumer cancel
// ('Message is null') whose new create hangs while the old amqplib channel's close comes late.
const { test } = require('node:test');
const assert = require('node:assert');
const Channel = require('../Channel');
const { FakeAmqpChannel } = require('./helpers/fakes');
const { installClock, turns } = require('./helpers/i107-clock');

const retryWaits = clock => clock.timers.filter(h => h.ms !== 30000).map(h => h.ms);

test('a connection drop at 10 s: the reset timer does not fire while the channel is down',
  async t => {
    t.mock.method(Math, 'random', () => 0);
    const clock = installClock(t);
    const broken = { on: true };
    const connection = {
      alive: true, reconnectInterval: 1500, config: {},
      amqpConnection: {
        createConfirmChannel: () => {
          const c = new FakeAmqpChannel();
          c.strictQueues = true;
          if (broken.on) {
            c.assertQueue = () => Promise.reject(Object.assign(new Error('406'), { code: 406 }));
          }
          return Promise.resolve(c);
        }
      }
    };
    const channel = new Channel(connection, { queue: { name: 'q' } });
    channel.on('error', () => {});
    t.after(() => channel.close());
    channel.create();
    await turns();
    for (let i = 0; i < 3; i++) { assert.ok(clock.fireNext()); await turns(); }
    assert.deepStrictEqual(retryWaits(clock), [12000]);
    broken.on = false;
    assert.ok(clock.fireNext());
    await turns();
    assert.strictEqual(channel.isAlive, true);
    clock.advance(10000);
    // the connection drops: Connection's alive setter marks each channel down
    connection.alive = false;
    channel.alive = false;
    clock.advance(40000);
    connection.alive = true;
    broken.on = true;
    channel.create();
    await turns();
    assert.deepStrictEqual(retryWaits(clock), [24000], 'attempt 5: the outage did not reset');
  });

test('Message is null, a late close of the old channel, a create that hangs 25 s then fails',
  async t => {
    t.mock.method(Math, 'random', () => 0);
    const clock = installClock(t);
    let mode = 'fail';
    let hang = null;
    const made = [];
    const connection = {
      alive: true, reconnectInterval: 1500, config: {},
      amqpConnection: {
        createConfirmChannel: () => {
          const c = new FakeAmqpChannel();
          c.close = () => {};   // the CloseOk comes later, by hand
          c.checkQueue = () => mode === 'ok' ? Promise.resolve({ queue: 'q' })
            : mode === 'fail'
              ? Promise.reject(Object.assign(new Error('406'), { code: 406 }))
              : new Promise((_, reject) => { hang = reject; });
          made.push(c);
          return Promise.resolve(c);
        }
      }
    };
    const channel = new Channel(connection, { queue: { name: 'q' } });
    channel.on('error', () => {});
    t.after(() => channel.close());
    channel.create();
    await turns();
    for (let i = 0; i < 3; i++) { assert.ok(clock.fireNext()); await turns(); }
    assert.deepStrictEqual(retryWaits(clock), [12000]);
    mode = 'ok';
    assert.ok(clock.fireNext());
    await turns();
    assert.strictEqual(channel.isAlive, true, 'up after four failures');
    channel.consume();
    await turns();
    const old = made.at(-1);
    clock.advance(10000);
    mode = 'hang';
    old.consumers[0](null);   // the broker cancelled the consumer
    await turns();
    assert.notStrictEqual(channel.amqpChannel, old, 'the new amqplib channel is in place');
    old.emit('close');        // the old channel's CloseOk, late: ignored
    clock.advance(25000);     // 35 s since the success, the create still hanging
    hang(Object.assign(new Error('declare timeout'), { code: 406 }));
    await turns();
    assert.deepStrictEqual(retryWaits(clock), [24000], 'attempt 5: no success lasted 30 s');
  });
