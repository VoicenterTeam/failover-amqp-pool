// #107 backup: the two triggers that move publishing to the backup.
const { test } = require('node:test');
const assert = require('node:assert');
const { rig, entry, turns } = require('./helpers/i107b-rig');

const pair = failover => [entry('m1'), entry('bk', { backup: true, failover })];
const failovers = r => r.alertsOf('publisher failover');

async function publishAndNack(r, publishes, pattern) {
  // `publishes` messages on m1, then settle them in order by `pattern`: true ack, false nack
  for (let i = 0; i < publishes; i++) r.pool.publish(`p${i}`);
  const channel = r.hosts.m1.channels[0];
  for (const ok of pattern) channel.settle(1, ok);
  await turns(4);
}

test('19 nacks in a row: no failover; the 20th fails over', async t => {
  const r = rig(t, pair());
  await turns(10);
  await publishAndNack(r, 21, Array(19).fill(false));
  assert.strictEqual(failovers(r).length, 0);
  r.pool.publish('probe');
  assert.ok(r.sent('m1').includes('probe'), 'still publishing on main');
  r.hosts.m1.channels[0].settle(1, false);
  await turns(4);
  assert.strictEqual(failovers(r).length, 1);
  assert.strictEqual(failovers(r)[0].reason, 'nacks');
  r.pool.publish('after');
  assert.deepStrictEqual(r.sent('bk'), ['after']);
});

test('an ack in between resets the count', async t => {
  const r = rig(t, pair());
  await turns(10);
  await publishAndNack(r, 45, [...Array(10).fill(false), true, ...Array(19).fill(false)]);
  assert.strictEqual(failovers(r).length, 0, '19 nacks after the ack');
  r.hosts.m1.channels[0].settle(1, false);
  await turns(4);
  assert.strictEqual(failovers(r).length, 1, 'the 20th after the ack');
});

test('failover.nacks sets the count; the first backup in config order that sets it wins',
  async t => {
    const r = rig(t, [entry('m1'), entry('b1', { backup: true }),
      entry('b2', { backup: true, failover: { nacks: 3 } }),
      entry('b3', { backup: true, failover: { nacks: 7 } })]);
    await turns(10);
    await publishAndNack(r, 3, [false, false]);
    assert.strictEqual(failovers(r).length, 0);
    r.hosts.m1.channels[0].settle(1, false);
    await turns(4);
    assert.strictEqual(failovers(r).length, 1);
    assert.strictEqual(failovers(r)[0].nacks, 3);
  });

test('29 s with no alive main channel: no failover; 30 s: failover, with no publish at all',
  async t => {
    const r = rig(t, pair(), { down: ['m1'] });
    await turns(10);
    await r.advance(29999);
    assert.strictEqual(failovers(r).length, 0);
    await r.advance(1);
    assert.strictEqual(failovers(r).length, 1);
    assert.strictEqual(failovers(r)[0].reason, 'down');
    r.pool.publish('x');
    assert.deepStrictEqual(r.sent('bk'), ['x']);
  });

test('failover.downMs sets the wait', async t => {
  const r = rig(t, pair({ downMs: 5000 }), { down: ['m1'] });
  await turns(10);
  await r.advance(4999);
  assert.strictEqual(failovers(r).length, 0);
  await r.advance(1);
  assert.strictEqual(failovers(r).length, 1);
});

test('the main outage must be unbroken: three 14 s outages do not add up', async t => {
  t.mock.method(Math, 'random', () => 0.5);   // reconnect waits 2, 4, 8 s: back after 14 s
  const r = rig(t, pair());
  await turns(10);
  for (let i = 0; i < 3; i++) {
    const from = Date.now();
    r.drop('m1');
    await r.advance(13500);
    await r.restore('m1');
    assert.strictEqual(Date.now() - from, 14000);
    await r.advance(31000);   // stable: the reconnect count resets
  }
  assert.strictEqual(failovers(r).length, 0);
});

test('start() tick evaluates the down trigger too', async t => {
  const r = rig(t, pair(), { down: ['m1'] });
  r.pool.start(1000);
  await r.advance(30000, 1000);
  assert.strictEqual(failovers(r).length, 1);
});
