// node analyze.js <runDir>: the numbers of one run.sh run, as JSON. It reads files only, so it
// needs no credentials. Times are seconds after the storm started, or after the consumer
// started for a run with no storm. If the broker's management API never answered after the
// restart, events.txt has no "broker management API answers again" mark and the run has no
// "broker back" time: the fields that depend on it are null. A "did not answer" mark is
// not read as the broker coming back.
const fs = require('fs'), path = require('path');
const d = process.argv[2];
const rd = (f) => { try { return fs.readFileSync(path.join(d, f), 'utf8'); } catch { return ''; } };
// event marks: epoch time, then the label. A mark is found by its whole label, or by the label
// followed by a space and detail ("consumer start pool=..."), so "broker management API did not
// answer" is never read as "broker management API answers again".
const lines = rd('events.txt').trim().split('\n').filter(Boolean).map((l) => {
  const i = l.indexOf(' ');
  return { t: Number(l.slice(0, i)), label: l.slice(i + 1) };
});
const mark = (p) => lines.find((e) => e.label === p || e.label.startsWith(p + ' '))?.t;
const storm = mark('storm start'), restart = mark('broker restart');
const back = mark('broker management API answers again');
const t0 = storm ?? mark('consumer start');
const rel = (t) => +(t - t0).toFixed(1);
const evs = rd('events.jsonl').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l));
const ticks = rd('tick.txt').trim().split('\n').filter((l) => !l.startsWith('FINAL')).map((l) => {
  const p = l.split(' ').map(Number);
  return { t: p[0], consumed: p[1], unique: p[2], dups: p[3], chanAlive: p[4], chanDown: p[5],
    connAlive: p[6], connDown: p[7], reconnects: p[8], connErrors: p[9], cached: p[10] };
});
const finTick = (rd('tick.txt').split('\n').find((l) => l.startsWith('FINAL')) || '').split(' ').slice(1).map(Number);
const pub = (rd('pub.txt').split('\n').find((l) => l.startsWith('FINAL')) || '').split(' ').slice(1).map(Number);
const label = (e) => e.message || e.error?.message || e.error || e.value || '';
const r = { run: path.basename(d) };
r.limits = rd('limits.txt').replace(/\x1b\[[0-9;]*m/g, '').trim().split('\n');
r.published = { sent: pub[2], confirmed: pub[3], nacked: pub[4], returned_no_queue: pub[5], not_sent: pub[6] };
r.consumer = { consumed: finTick[1], unique: finTick[2], duplicates: finTick[3] };
r.confirmed_minus_unique_consumed = pub[3] - finTick[2];
const bl = rd('broker.log');
const cnt = (re) => (bl.match(re) || []).length;
r.broker_log = { out_of_file_descriptors: cnt(/out of file descriptors/g), emfile: cnt(/emfile/g),
  prequeue_crash: cnt(/rabbit_prequeue/g), max_restart_intensity: cnt(/reached_max_restart_intensity/g),
  declare_timeout: cnt(/queue\.declare caused a channel exception not_found[^\n]*due to timeout/g),
  fd_alarm_set: cnt(/file descriptor limit alarm set/g), precondition_failed: cnt(/PRECONDITION_FAILED/g) };
r.queues_before_restart = rd('queues-before-restart.txt').trim().split('\n').slice(-3);
if (storm) {
  const during = (a, b) => evs.filter((e) => e.t >= a && e.t < b);
  let lastMove = null;
  for (let i = 1; i < ticks.length; i++) if (ticks[i].t < restart && ticks[i].consumed > ticks[i - 1].consumed) lastMove = ticks[i].t;
  r.last_consume_before_restart_s = lastMove && rel(lastMove);
  const stall = during(storm, restart);
  const firstErr = stall.find((e) => e.event === 'error');
  r.first_error_event_s = firstErr ? rel(firstErr.t) : null;
  r.first_error_event = firstErr ? label(firstErr) : null;
  const group = (list) => { const m = {}; for (const e of list) { const k = `${e.event} | ${label(e)}${e.queue ? ' | ' + e.queue : ''}`; (m[k] = m[k] || []).push(rel(e.t)); }
    return Object.entries(m).map(([k, ts]) => ({ n: ts.length, at_s: ts.length <= 12 ? ts : [...ts.slice(0, 6), '...', ...ts.slice(-3)], k })); };
  r.pool_events_during_stall = group(stall);
  const failed = stall.filter((e) => /channel create failed/.test(label(e))).map((e) => rel(e.t));
  r.channel_create_failed = { n: failed.length, at_s: failed, gaps_s: failed.slice(1).map((t, i) => +(t - failed[i]).toFixed(1)) };
  // a connection's close carries its url; a channel's close has no payload
  r.connection_close_events_during_stall = stall.filter((e) => e.event === 'close' && /^amqps?:/.test(e.value || '')).length;
  r.channel_close_events_during_stall = stall.filter((e) => e.event === 'close' && !/^amqps?:/.test(e.value || '')).length;
  const st = ticks.filter((k) => k.t > storm + 30 && k.t < restart);
  r.metrics_during_stall = st.length ? {
    channel_alive: [Math.min(...st.map((k) => k.chanAlive)), Math.max(...st.map((k) => k.chanAlive))],
    channel_down: [Math.min(...st.map((k) => k.chanDown)), Math.max(...st.map((k) => k.chanDown))],
    connection_alive: [Math.min(...st.map((k) => k.connAlive)), Math.max(...st.map((k) => k.connAlive))],
    reconnects_counter_moved: st[st.length - 1].reconnects - st[0].reconnects,
  } : null;
  const after = during(restart, 1e12);
  const conn = after.filter((e) => e.event === 'info' && label(e) === 'Connecting').map((e) => e.t);
  r.connect_attempts_after_restart = conn.length;
  r.connect_gaps_s = conn.slice(1).map((t, i) => +(t - conn[i]).toFixed(2));
  const connected = after.find((e) => e.event === 'connection');
  r.connected_s_after_broker_back = connected && back ? +(connected.t - back).toFixed(1) : null;
  const firstPost = ticks.find((k, i) => i > 0 && k.t > back && k.consumed > ticks[i - 1].consumed);
  r.first_consume_s_after_broker_back = firstPost ? +(firstPost.t - back).toFixed(1) : null;
  r.pool_events_after_restart = group(after);
} else {
  r.pool_events = evs.reduce((m, e) => { const k = `${e.event} | ${label(e)}`; m[k] = (m[k] || 0) + 1; return m; }, {});
}
console.log(JSON.stringify(r, null, 1));
