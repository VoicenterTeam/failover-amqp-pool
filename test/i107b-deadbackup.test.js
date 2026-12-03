// #107 backup: no failover to a backup with no alive channel; with the publisher failed over,
// a backup that goes down returns publishing to a main that is alive, at once.
const { test } = require('node:test');
const assert = require('node:assert');
const { rig, entry, turns } = require('./helpers/i107b-rig');

const pair = failover => [entry('m1'), entry('bk', { backup: true, failover })];
const failovers = r => r.alertsOf('publisher failover');
const returns = r => r.alertsOf('publisher return');

test('main down past downMs and the backup down: no failover; main back, it publishes at once',
  async t => {
    const r = rig(t, pair(), { down: ['bk'] });
    await turns(10);
    r.drop('m1');
    await r.advance(31000);
    assert.strictEqual(failovers(r).length, 0);
    await r.restore('m1');
    r.pool.publish('after');
    assert.deepStrictEqual(r.sent('m1'), ['after']);
  });

test('the down trigger stays armed: it fails over when a backup channel comes up', async t => {
  const r = rig(t, pair(), { down: ['bk', 'm1'] });
  await turns(10);
  await r.advance(40000);
  assert.strictEqual(failovers(r).length, 0);
  await r.restore('bk');
  assert.strictEqual(failovers(r).length, 1);
  assert.strictEqual(failovers(r)[0].reason, 'down');
});

test('20 nacks with the backup down: no failover; the next nack after it is up fails over',
  async t => {
    const r = rig(t, pair(), { down: ['bk'] });
    await turns(10);
    await r.nacks('m1', 20);
    assert.strictEqual(failovers(r).length, 0);
    r.pool.publish('still-main');
    assert.ok(r.sent('m1').includes('still-main'));
    await r.restore('bk');
    await r.nacks('m1', 1);
    assert.strictEqual(failovers(r).length, 1);
    assert.strictEqual(failovers(r)[0].reason, 'nacks');
  });

test('failed over, the backup goes down: publishing returns to main at once, reason backup down',
  async t => {
    const r = rig(t, pair({ nacks: 2, returnAfterMs: 1000 }));
    await turns(10);
    await r.nacks('m1');
    assert.strictEqual(failovers(r).length, 1);
    r.drop('bk');
    await turns(10);
    assert.strictEqual(returns(r).length, 1);
    const [{ at, ...alert }] = returns(r);
    const [main, backup] = r.pool.connections.map(c => c.safeUrl);
    assert.deepStrictEqual(alert, {
      type: 'publisher return', reason: 'backup down', afterMs: 0, from: [backup], to: [main],
      note: 'messages published while on the backup may remain there'
    });
    r.pool.publish('on-main');
    assert.ok(r.sent('m1').includes('on-main'));
  });

test('a return because the backup is down does not count toward the trial doubling',
  async t => {
    const r = rig(t, pair({ nacks: 2 }));   // returnAfterMs 60000
    await turns(10);
    await r.nacks('m1');
    r.drop('bk');
    await turns(10);
    await r.restore('bk');   // a few seconds: well inside returnAfterMs of that return
    await r.nacks('m1');
    assert.strictEqual(failovers(r).length, 2);
    const n = returns(r).length;
    await r.advance(59999);
    assert.strictEqual(returns(r).length, n, 'not before returnAfterMs');
    await r.advance(1);
    assert.strictEqual(returns(r).length, n + 1, 'at returnAfterMs, not doubled');
  });
