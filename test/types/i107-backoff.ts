// #107: the connection config takes reconnectMaxInterval and retryJitter. test/i107-types.test.js
// compiles this file; without the fields the literal below fails with TS2353.
import AMQPPool = require('../..');

const connection: AMQPPool.ConnectionConf = {
    host: 'localhost',
    port: 5672,
    reconnectInterval: 1500,
    reconnectMaxInterval: 60000,
    retryJitter: 0.25,
    channelRetryMaxInterval: 60000
};
export default connection;
