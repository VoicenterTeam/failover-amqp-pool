// Each line below must fail to compile: test/i107b-types.test.js expects these errors.
import AMQPPool = require('../..');

// @ts-expect-error backup is a boolean
const a: AMQPPool.ConnectionConf = { host: 'h', port: 1, backup: 'yes' };
// @ts-expect-error nacks is a number
const b: AMQPPool.ConnectionConf = { host: 'h', port: 1, failover: { nacks: '20' } };
// @ts-expect-error no such failover option
const c: AMQPPool.ConnectionConf = { host: 'h', port: 1, failover: { onReturn: 'auto' } };
const pool = new AMQPPool([]);
pool.on('alert', (alert) => {
    // @ts-expect-error afterMs is only on the return alert
    const ms: number = alert.afterMs;
    if (alert.type === 'channel down') {
        // @ts-expect-error a channel down alert has no reason
        const reason = alert.reason;
    }
});
export default [a, b, c];
