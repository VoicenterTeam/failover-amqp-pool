// node mon.js <outFile>: once a second, queue and connection numbers from the main broker's
// management API. Env: RIG_USER, RIG_PASS (required), RIG_MGMT_PORT (default 15693).
const fs = require('fs');
if (!process.env.RIG_USER || !process.env.RIG_PASS) {
  console.error('RIG_USER and RIG_PASS must be set in the environment');
  process.exit(2);
}
const out = fs.createWriteStream(process.argv[2], { flags: 'a' });
const api = 'http://127.0.0.1:' + (process.env.RIG_MGMT_PORT || '15693') + '/api';
const auth = 'Basic ' + Buffer.from(process.env.RIG_USER + ':' + process.env.RIG_PASS).toString('base64');
const get = async (p) => {
  const r = await fetch(api + p, { headers: { authorization: auth }, signal: AbortSignal.timeout(2500) });
  if (!r.ok) throw new Error('http ' + r.status);
  return r.json();
};
setInterval(async () => {
  const t = (Date.now() / 1000).toFixed(1);
  try {
    const [qs, ov] = await Promise.all([get('/queues/%2F'), get('/overview')]);
    // messages,ack,deliver,redeliver,consumers,publish,state
    const f = (n) => {
      const q = qs.find((x) => x.name === n);
      if (!q) return 'noqueue';
      const s = q.message_stats || {};
      return [q.messages ?? -1, s.ack ?? 0, s.deliver ?? 0, s.redeliver ?? 0, q.consumers ?? 0,
        s.publish ?? 0, q.state || '?'].join(',');
    };
    out.write(t + ' conns=' + ov.object_totals.connections + ' LOC=' + f('LOCATION_MED01_09.EventHandler_01')
      + ' EV=' + f('OPENSIPS_EVENTS.EventHandler_01') + '\n');
  } catch (e) { out.write(t + ' ERR ' + String(e.message).slice(0, 60) + '\n'); }
}, 1000);
process.on('SIGTERM', () => process.exit(0));
