// #107 backup: a backup connection publishes only; a consumer never fails over.
const { test } = require('node:test');
const assert = require('node:assert');
const AMQPPool = require('..');
const { rig, entry, turns } = require('./helpers/i107b-rig');

const consuming = { exchange: { name: 'ex' }, queue: { name: 'orders' }, autoConsume: true };

test('autoConsume on a backup connection: the constructor throws a TypeError naming the queue',
  async t => {
    const r = rig(t, [], { build: false });
    assert.throws(() => new AMQPPool([entry('bk', { backup: true, channels: [consuming] })]),
      err => err instanceof TypeError && err.message.includes('orders'));
    assert.strictEqual(r.hosts.bk, undefined, 'nothing dialed');
  });

test('autoConsume on a backup connection: addConnection() throws and adds nothing', async t => {
  const r = rig(t, [entry('m1')]);
  await turns(10);
  assert.throws(() => r.pool.addConnection([
    entry('bk', { backup: true, channels: [{ exchange: { name: 'ex' } }, consuming] })]),
  err => err instanceof TypeError && err.message.includes('orders'));
  assert.strictEqual(r.pool.connections.length, 1);
});

test('autoConsume on a main connection with a backup configured is fine', async t => {
  const r = rig(t, [entry('m1', { channels: [consuming] }), entry('bk', { backup: true })]);
  await turns(10);
  assert.strictEqual(r.hosts.m1.channels[0].consumers.length, 1);
});

test('consume() on a backup channel emits an error and does not consume', async t => {
  const r = rig(t, [entry('m1'), entry('bk', {
    backup: true, channels: [{ exchange: { name: 'ex' }, queue: { name: 'orders' } }]
  })]);
  await turns(10);
  const channel = r.pool.getAllChannels().find(c => c.connection.config.backup);
  const before = r.errors.length;
  channel.consume();
  await turns(4);
  assert.deepStrictEqual(r.errors.slice(before), [{
    message: 'consume refused on a backup connection', channelId: channel._id, queue: 'orders'
  }]);
  assert.strictEqual(r.hosts.bk.channels[0].consumers.length, 0);
});

test('a backup channel still declares its queue and binding', async t => {
  const r = rig(t, [entry('m1'), entry('bk', { backup: true, channels: [{
    exchange: { name: 'ex' }, queue: { name: 'orders' }, binding: { enabled: true, pattern: 'k' }
  }] })]);
  await turns(10);
  const fake = r.hosts.bk.channels[0];
  assert.deepStrictEqual(fake.checked, ['orders']);
  assert.deepStrictEqual(fake.bound, { queue: 'orders', exchange: 'ex', pattern: 'k' });
});

test('a consumer on main keeps retrying its create with backoff and is never moved', async t => {
  const backupChannel = { exchange: { name: 'ex' }, queue: { name: 'orders' } };
  const r = rig(t, [entry('m1', { channels: [consuming] }),
    entry('bk', { backup: true, channels: [backupChannel] })], { failCreate: ['m1'] });
  const creates = [];
  const channel = r.pool.getAllChannels()[0];
  channel.on('info', i => {
    if (i.message === 'channel create failed') creates.push(Date.now());
  });
  await turns(10);
  await r.advance(200000);
  assert.strictEqual(r.alertsOf('publisher failover').length, 1, 'the publisher side failed over');
  assert.ok(creates.length >= 6, `create retried: ${creates.length}`);
  const gaps = creates.slice(1).map((at, i) => at - creates[i]);
  assert.ok(gaps.at(-1) > gaps[0] * 4, `waits grow: ${gaps}`);
  assert.deepStrictEqual(r.hosts.bk.channels.flatMap(c => c.consumers), []);
  assert.deepStrictEqual(r.hosts.bk.channels.flatMap(c => c.checked), ['orders']);
});
