// #107 backup: where a cached message goes across the return, and what keeps nack counting and
// the guard honest.
const { test } = require('node:test');
const assert = require('node:assert');
const AMQPPool = require('..');
const { rig, entry, turns } = require('./helpers/i107b-rig');

const ex = name => ({ exchange: { name } });
const failovers = r => r.alertsOf('publisher failover');
const returns = r => r.alertsOf('publisher return');

test('after the return, a backup hand-back with no counterpart goes out on its own channel',
  async t => {
    const r = rig(t, [entry('m1', { channels: [ex('ex.main')] }), entry('bk', {
      backup: true, failover: { nacks: 2, returnAfterMs: 1000 }, channels: [ex('ex.bk')]
    })]);
    await turns(10);
    await r.nacks('m1');
    r.pool.publish('on-backup');
    r.hosts.bk.channels[0].settle(1, false);
    await turns(4);
    await r.advance(1000);
    assert.strictEqual(returns(r).length, 1);
    r.pool.start(1000);
    await r.advance(2000, 1000);
    assert.deepStrictEqual(r.sent('bk'), ['on-backup', 'on-backup']);
    assert.strictEqual(r.pool.msgCache.length, 0);
  });

test('in failover, a message of a main channel with no counterpart stays cached for main',
  async t => {
    const r = rig(t, [entry('m1', { channels: [ex('ex.main')] }),
      entry('bk', { backup: true, failover: { nacks: 2 }, channels: [ex('ex.bk')] })]);
    await turns(10);
    await r.nacks('m1');
    r.pool.start(1000);
    await r.advance(5000, 1000);
    assert.strictEqual(r.pool.msgCache.length, 2);
    assert.deepStrictEqual(r.sent('bk'), []);
  });

test('normal mode: a down main channel keeps its cached message, no other channel takes it',
  async t => {
    const r = rig(t, [entry('m1'), entry('m2'), entry('bk', { backup: true })]);
    await turns(10);
    r.pool.publish('for-m1', chans => [chans[0]]);
    r.hosts.m1.channels[0].settle(1, false);
    await turns(4);
    r.hosts.m1.failCreate = true;
    r.hosts.m1.channels[0].emit('close');
    r.pool.start(1000);
    await r.advance(3000, 1000);
    assert.deepStrictEqual(r.sent('m2'), []);
    assert.deepStrictEqual(r.sent('bk'), []);
    assert.deepStrictEqual(r.pool.msgCache.map(e => e.msg), ['for-m1']);
  });

test('nacks from backup channels never count toward the main trigger', async t => {
  const r = rig(t, [entry('m1'), entry('bk', {
    backup: true, failover: { nacks: 2, returnAfterMs: 1000 }
  })]);
  await turns(10);
  await r.nacks('m1');
  for (let i = 0; i < 3; i++) r.pool.publish(`b${i}`);
  await r.advance(1000);
  assert.strictEqual(returns(r).length, 1);
  r.hosts.bk.channels[0].settle(3, false);
  await turns(4);
  assert.strictEqual(failovers(r).length, 1, 'three backup nacks tripped nothing');
});

test('addConnection() refuses an autoConsume channel on an existing backup URL', async t => {
  const r = rig(t, [entry('m1'), entry('bk', { backup: true })]);
  await turns(10);
  const plain = entry('bk').connection;
  assert.throws(() => r.pool.addConnection([{ connection: plain, channels: [{
    exchange: { name: 'ex' }, queue: { name: 'orders' }, autoConsume: true
  }] }]), err => err instanceof TypeError && err.message.includes('orders'));
  assert.strictEqual(r.pool.connections.length, 2);
  assert.strictEqual(r.pool.getAllChannels().length, 2);
});

test('a throwing hook of the pool on a Channel does not stop its hand-back', async t => {
  const Channel = require('../Channel');
  assert.strictEqual(typeof Channel.CONFIRM_HOOK, 'symbol');
  const r = rig(t, [entry('m1')]);
  await turns(10);
  const warnings = [];
  t.mock.method(process, 'emitWarning', w => { warnings.push(String(w.message ?? w)); });
  const channel = r.pool.getAllChannels()[0];
  channel[Channel.CONFIRM_HOOK] = () => { throw new Error('hook boom'); };
  r.pool.publish('x');
  r.hosts.m1.channels[0].settle(1, false);
  await turns(4);
  assert.ok(warnings.includes('hook boom'), warnings.join('|'));
  assert.strictEqual(r.pool.msgCache.length, 1, 'the nacked message was handed back');
});

test("Channel has no public 'confirm' event: an app listener is never called", async t => {
  const r = rig(t, [entry('m1'), entry('bk', { backup: true })]);
  await turns(10);
  const heard = [];
  r.pool.getAllChannels()[0].on('confirm', ok => heard.push(ok));
  r.pool.publish('x');
  r.hosts.m1.channels[0].settle(1, false);
  await turns(4);
  assert.deepStrictEqual(heard, []);
  assert.strictEqual(r.pool.msgCache.length, 1);
});

test('no backup: publish and the tick read no clock', async t => {
  const r = rig(t, [entry('m1'), entry('m2')]);
  await turns(10);
  const now = t.mock.method(Date, 'now');
  for (let i = 0; i < 20; i++) r.pool.publish(`p${i}`, i % 2 ? 'all' : 'rr');
  assert.strictEqual(now.mock.callCount(), 0, 'publish');
  r.drop('m1');
  r.drop('m2');
  const before = now.mock.callCount();
  r.pool.publish('cached');
  r.pool.start(1000);
  t.mock.timers.tick(1000);
  await turns(4);
  assert.strictEqual(AMQPPool.name, 'AMQPPool');
  assert.strictEqual(now.mock.callCount(), before, 'the cached publish and the tick');
});
