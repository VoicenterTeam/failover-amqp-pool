// #110 item 6: the refusal mark (Channel.MARK) is set only with a backup configured, and a
// rescued entry does not keep it.
const { test } = require('node:test');
const assert = require('node:assert');
const Channel = require('../Channel');
const { rig, entry, turns } = require('./helpers/i107b-rig');

const marked = e => Object.getOwnPropertySymbols(e).includes(Channel.MARK);

test('no backup configured: a Channel\'s re-sent entry has no symbol key', async t => {
  const r = rig(t, [entry('m1')]);
  await turns(10);
  const main = r.hosts.m1.channels[0];
  const channel = r.pool.getAllChannels()[0];
  const seen = [];
  channel.on('unconfirmed', entries => seen.push(...entries));
  r.pool.start(1000);
  r.pool.publish('m');
  main.settle(1, false);
  await turns(4);
  await r.advance(1000, 1000);        // sent again
  main.settle(1, false);              // refused again: the second hand-back
  await turns(4);
  assert.strictEqual(seen.length, 2);
  seen.forEach((e, i) => {
    assert.deepStrictEqual(e, { method: 'publish', msg: 'm', topic: '', props: e.props,
      attempts: i, refusals: i + 1, reason: 'nack', cause: null });
  });
});

test('a rescued entry is sent to the backup without the mark', async t => {
  const r = rig(t, [entry('m1'), entry('bk', { backup: true })]);
  await turns(10);
  const backup = r.pool.getAllChannels().find(c => c.connection.safeUrl.includes('bk'));
  const seen = [];
  backup.on('unconfirmed', entries => seen.push(...entries));
  r.pool.start(1000);
  r.pool.publish('doomed');
  for (let round = 0; round < 12 && r.sent('bk').length === 0; round++) {
    const main = r.hosts.m1.channels[0];
    main.settle(main.confirms.length, false);
    await turns(4);
    await r.advance(1000, 1000);
  }
  assert.ok(r.sent('bk').includes('doomed'), 'rescued to the backup');
  const bk = r.hosts.bk.channels[0];
  bk.settle(bk.confirms.length, false);      // the backup refuses it too
  await turns(4);
  assert.ok(seen.length >= 1, 'the backup channel handed the entry back');
  for (const e of seen) assert.ok(!marked(e), 'no mark on the backup entry');
});
