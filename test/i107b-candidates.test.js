// #107 backup: which channels a publish may use. Without a backup, every alive channel, as on
// master. With one, normal mode uses the channels of the main connections only.
const { test } = require('node:test');
const assert = require('node:assert');
const { rig, entry, turns } = require('./helpers/i107b-rig');

const twoMainsAndBackup = () => [entry('m1'), entry('m2'), entry('bk', { backup: true })];

test('no backup: rr rotates over every connection, as on master', async t => {
  const r = rig(t, [entry('m1'), entry('m2')]);
  await turns(10);
  for (let i = 0; i < 4; i++) r.pool.publish(`m${i}`, 'rr');
  assert.deepStrictEqual(r.sent('m1'), ['m0', 'm2']);
  assert.deepStrictEqual(r.sent('m2'), ['m1', 'm3']);
});

test('no backup: no failover however many nacks come', async t => {
  const r = rig(t, [entry('m1'), entry('m2')]);
  await turns(10);
  await r.nacks('m1', 30);
  assert.deepStrictEqual(r.alertsOf('publisher failover'), []);
  r.pool.publish('after');
  assert.deepStrictEqual(r.sent('m1').slice(-1), ['after']);
});

test('backup: rr rotates over the main channels and never uses the backup', async t => {
  const r = rig(t, twoMainsAndBackup());
  await turns(10);
  for (let i = 0; i < 6; i++) r.pool.publish(`m${i}`, 'rr');
  assert.deepStrictEqual(r.sent('m1'), ['m0', 'm2', 'm4']);
  assert.deepStrictEqual(r.sent('m2'), ['m1', 'm3', 'm5']);
  assert.deepStrictEqual(r.sent('bk'), []);
});

test('backup first in the config: the default filter still takes the first main channel',
  async t => {
    const r = rig(t, [entry('bk', { backup: true }), entry('m1')]);
    await turns(10);
    r.pool.publish('x');
    assert.deepStrictEqual(r.sent('m1'), ['x']);
    assert.deepStrictEqual(r.sent('bk'), []);
  });

test("backup: 'all' publishes on every main channel and not on the backup", async t => {
  const r = rig(t, twoMainsAndBackup());
  await turns(10);
  r.pool.publish('x', 'all');
  assert.deepStrictEqual(r.sent('m1'), ['x']);
  assert.deepStrictEqual(r.sent('m2'), ['x']);
  assert.deepStrictEqual(r.sent('bk'), []);
});

test('backup: a custom filter is given the main channels only', async t => {
  const r = rig(t, twoMainsAndBackup());
  await turns(10);
  const seen = [];
  r.pool.publish('x', channels => {
    seen.push(channels.map(c => c.connection.config.host));
    return channels[channels.length - 1];
  });
  assert.deepStrictEqual(seen, [['m1', 'm2']]);
  assert.deepStrictEqual(r.sent('m2'), ['x']);
  assert.deepStrictEqual(r.sent('bk'), []);
});

test('getAliveChannels() stays public and lists the backup channels too', async t => {
  const r = rig(t, twoMainsAndBackup());
  await turns(10);
  const hosts = r.pool.getAliveChannels().map(c => c.connection.config.host);
  assert.deepStrictEqual(hosts, ['m1', 'm2', 'bk']);
});

test('no alive main channel and before downMs: a publish is cached, not sent to the backup',
  async t => {
    const r = rig(t, [entry('m1'), entry('bk', { backup: true })], { down: ['m1'] });
    await turns(10);
    r.pool.publish('x');
    assert.deepStrictEqual(r.sent('bk'), []);
    assert.strictEqual(r.pool.msgCache.length, 1);
  });
