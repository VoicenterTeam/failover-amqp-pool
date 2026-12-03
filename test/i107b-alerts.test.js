// #107 backup: the 'alert' event.
const { test } = require('node:test');
const assert = require('node:assert');
const { rig, entry, turns } = require('./helpers/i107b-rig');

const down = r => r.alertsOf('channel down');
const named = { exchange: { name: 'ex' }, queue: { name: 'q1' } };

test("'channel down': once per outage after 30 s, with or without a backup", async t => {
  const r = rig(t, [entry('m1', { channels: [named] })], { failCreate: ['m1'] });
  await turns(10);
  await r.advance(29999);
  assert.strictEqual(down(r).length, 0);
  await r.advance(1);
  assert.strictEqual(down(r).length, 1);
  const channel = r.pool.getAllChannels()[0];
  const { at, ...alert } = down(r)[0];
  assert.deepStrictEqual(alert, {
    type: 'channel down', channelId: channel._id, queue: 'q1', exchange: 'ex',
    url: r.pool.connections[0].safeUrl, downMs: 30000
  });
  await r.advance(120000);
  assert.strictEqual(down(r).length, 1, 'once per outage');
  r.hosts.m1.failCreate = false;
  await r.restore('m1');
  r.hosts.m1.failCreate = true;
  r.drop('m1');
  await r.advance(29999);
  assert.strictEqual(down(r).length, 1);
  await r.advance(1);
  assert.strictEqual(down(r).length, 2, 'a second outage alerts again');
});

test('payloads carry no credentials, and failover and return have their fields', async t => {
  const failover = { nacks: 2, returnAfterMs: 1000 };
  const r = rig(t, [entry('m1'), entry('bk', { backup: true, failover })]);
  await turns(10);
  await r.nacks('m1');
  const [main, backup] = r.pool.connections.map(c => c.safeUrl);
  await r.advance(1000);
  const strip = ({ at, ...rest }) => rest;
  assert.deepStrictEqual(r.alertsOf('publisher failover').map(strip), [
    { type: 'publisher failover', reason: 'nacks', nacks: 2, from: [main], to: [backup] }]);
  assert.deepStrictEqual(r.alertsOf('publisher return').map(strip), [{
    type: 'publisher return', afterMs: 1000, from: [backup], to: [main],
    note: 'messages published while on the backup may remain there'
  }]);
  const text = JSON.stringify(r.alerts);
  assert.ok(!text.includes('pw-secret') && !text.includes('user:'), text);
});

test("a 'down' failover reports downMs", async t => {
  const r = rig(t, [entry('m1'), entry('bk', { backup: true })], { down: ['m1'] });
  await turns(10);
  await r.advance(30000);
  const [{ at, ...alert }] = r.alertsOf('publisher failover');
  const [main, backup] = r.pool.connections.map(c => c.safeUrl);
  assert.deepStrictEqual(alert,
    { type: 'publisher failover', reason: 'down', downMs: 30000, from: [main], to: [backup] });
});

test('a throwing alert listener leaves retrying and failover working', async t => {
  const warnings = [];
  const r = rig(t, [entry('m1', { channels: [named] }), entry('bk', { backup: true })],
    { down: ['m1'] });
  t.mock.method(process, 'emitWarning', w => { warnings.push(String(w.message ?? w)); });
  r.pool.on('alert', () => { throw new Error('alert listener boom'); });
  await turns(10);
  await r.advance(30000);
  assert.ok(warnings.includes('alert listener boom'), warnings.join('|'));
  assert.strictEqual(r.alertsOf('publisher failover').length, 1);
  r.pool.publish('x');
  assert.deepStrictEqual(r.sent('bk'), ['x']);
  const before = r.hosts.m1.connects;
  await r.advance(120000);
  assert.ok(r.hosts.m1.connects > before, 'the connection still retries');
});
