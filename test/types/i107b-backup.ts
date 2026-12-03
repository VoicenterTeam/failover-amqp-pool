// #107 backup: the connection config takes backup and failover, and the pool has an 'alert'
// event with a union payload. test/i107b-types.test.js compiles this file.
import AMQPPool = require('../..');

const main: AMQPPool.ConnectionConf = { host: 'main', port: 5672 };
const backup: AMQPPool.ConnectionConf = {
    host: 'backup',
    port: 5672,
    backup: true,
    failover: { nacks: 20, downMs: 30000, returnAfterMs: 60000 }
};
const partial: AMQPPool.ConnectionConf = { host: 'b', port: 5672, backup: true, failover: {} };

const pool = new AMQPPool([
    { connection: main, channels: [{ exchange: { name: 'ex' } }] },
    { connection: backup, channels: [{ exchange: { name: 'ex' } }] }
]);

pool.on('alert', (alert) => {
    switch (alert.type) {
        case 'channel down': {
            const text: string = alert.channelId + alert.url;
            const ms: number = alert.downMs;
            const q: string | undefined = alert.queue;
            const e: string | undefined = alert.exchange;
            return void [text, ms, q, e];
        }
        case 'publisher failover': {
            const reason: 'nacks' | 'down' | 'refusals' = alert.reason;
            const from: string[] = alert.from;
            const nacks: number | undefined = alert.nacks;
            return void [reason, from, nacks, alert.to, alert.downMs];
        }
        case 'publisher return': {
            const ms: number = alert.afterMs;
            const why: 'backup down' | undefined = alert.reason;
            return void [ms, why, alert.from, alert.to, alert.note];
        }
    }
});
pool.once('alert', (alert: AMQPPool.Alert) => void alert);
export default [partial];
