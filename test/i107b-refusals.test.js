// #107 backup: with a backup alive, a main message is never lost to the 5-refusal drop. The
// first main message to reach the cap fails the publisher over (reason 'refusals') and moves
// to the backup with its count reset. The cap is as on master without a backup, with no alive
// backup, and on the backup side.
const { test } = require('node:test');
const assert = require('node:assert');
const { rig, entry, turns } = require('./helpers/i107b-rig');

const pair = failover => [entry('m1'), entry('bk', { backup: true, failover })];

// one publish every `every` ms for `count` messages; the fake main nacks all it holds each step
async function slowPublisher(r, every, count, host = 'm1') {
  const drops = [];
  r.pool.on('info', i => { if (i?.message === 'cached message dropped') drops.push(i.reason); });
  r.pool.start(2000);
  for (let published = 0, now = 0; now < every * count; now += 100) {
    if (now % every === 0) r.pool.publish(`slow-${published++}`);
    const ch = r.hosts[host].channels[0];
    ch.settle(ch.confirms.length, false);
    await r.advance(100, 100);
  }
  return drops;
}

for (const every of [2000, 10000]) {
  test(`one publish every ${every} ms against a main that nacks all: nothing is dropped`,
    async t => {
      const r = rig(t, pair());
      await turns(10);
      const drops = await slowPublisher(r, every, 12);
      assert.deepStrictEqual(drops, []);
      assert.ok(r.alertsOf('publisher failover').length >= 1);
      const gone = new Set(r.sent('bk'));
      for (let i = 0; i < 12; i++) {
        const there = gone.has(`slow-${i}`) || r.pool.msgCache.some(e => e.msg === `slow-${i}`);
        assert.ok(there, `slow-${i} is on the backup or cached`);
      }
    });
}

test('trial returns at one publish per 10 s: nothing is dropped', async t => {
  const r = rig(t, pair());
  await turns(10);
  await r.nacks('m1', 20);
  assert.strictEqual(r.alertsOf('publisher failover').length, 1);
  const drops = await slowPublisher(r, 10000, 60);
  assert.deepStrictEqual(drops, []);
  assert.ok(r.alertsOf('publisher return').length >= 2, 'trials happened');
});

test('a refusal failover says reason refusals and resets the count on the move', async t => {
  const r = rig(t, pair());
  await turns(10);
  r.pool.publish('only');
  r.pool.start(2000);
  const ch = r.hosts.m1.channels[0];
  for (let i = 0; i < 400 && r.alertsOf('publisher failover').length === 0; i++) {
    ch.settle(ch.confirms.length, false);
    await r.advance(100, 100);
  }
  const [alert] = r.alertsOf('publisher failover');
  assert.strictEqual(alert.reason, 'refusals');
  await r.advance(2000, 1000);
  assert.deepStrictEqual(r.sent('bk'), ['only']);
  assert.strictEqual(r.hosts.bk.channels[0].confirms.length, 1);
});

test('the moved message has a fresh count: the backup gets it 6 times before the cap drops it',
  async t => {
    const r = rig(t, pair());
    await turns(10);
    const drops = [];
    r.pool.on('info', i => { if (i?.message === 'cached message dropped') drops.push(i.reason); });
    r.pool.publish('only');
    r.pool.start(2000);
    for (let i = 0; i < 600; i++) {
      for (const host of ['m1', 'bk']) {
        const ch = r.hosts[host].channels[0];
        ch.settle(ch.confirms.length, false);
      }
      await r.advance(100, 100);
    }
    assert.strictEqual(r.sent('bk').length, 6);
    assert.deepStrictEqual(drops, ['refused too many times']);
  });

test('no backup: a message refused too many times is dropped, as on master', async t => {
  const r = rig(t, [entry('m1')]);
  await turns(10);
  const drops = [];
  r.pool.on('info', i => { if (i?.message === 'cached message dropped') drops.push(i.reason); });
  r.pool.publish('only');
  r.pool.start(2000);
  const ch = r.hosts.m1.channels[0];
  for (let i = 0; i < 300; i++) {
    ch.settle(ch.confirms.length, false);
    await r.advance(100, 100);
  }
  assert.strictEqual(r.pool.msgCache.length, 0);
  assert.strictEqual(r.sent('m1').length, 6, 'one send and five re-sends');
  assert.deepStrictEqual(drops, ['refused too many times']);
});

test('a backup with no alive channel: the drop stays, and nothing fails over', async t => {
  const r = rig(t, pair(), { down: ['bk'] });
  await turns(10);
  const drops = [];
  r.pool.on('info', i => { if (i?.message === 'cached message dropped') drops.push(i.reason); });
  r.pool.publish('only');
  r.pool.start(2000);
  const ch = r.hosts.m1.channels[0];
  for (let i = 0; i < 300; i++) {
    ch.settle(ch.confirms.length, false);
    await r.advance(100, 100);
  }
  assert.deepStrictEqual(drops, ['refused too many times']);
  assert.strictEqual(r.alertsOf('publisher failover').length, 0);
});

test('on the backup side the cap still drops', async t => {
  const r = rig(t, pair({ nacks: 2 }));
  await turns(10);
  await r.nacks('m1');
  const drops = [];
  r.pool.on('info', i => { if (i?.message === 'cached message dropped') drops.push(i.reason); });
  r.pool.publish('on-backup');
  r.pool.start(2000);
  const ch = r.hosts.bk.channels[0];
  for (let i = 0; i < 300; i++) {
    ch.settle(ch.confirms.length, false);
    await r.advance(100, 100);
  }
  assert.ok(drops.length >= 1 && drops.every(d => d === 'refused too many times'), `${drops}`);
  assert.strictEqual(r.pool.msgCache.length, 0);
});
