require('reflect-metadata');
require('ts-node/register/transpile-only');
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { TransportAmqp } = require('../src/transport/amqp/TransportAmqp');
const { TransportCommandAsync } = require('@ts-core/common');
const { execFileSync } = require('node:child_process');
const logger = Object.fromEntries(['log', 'debug', 'warn', 'error', 'info', 'verbose'].map(name => [name, (...args) => { if (process.env.AMQP_TEST_TRACE) console.log(name, ...args); }]));
const enabled = process.env.AMQP_TEST_PORT;
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
test('RabbitMQ: RPC, retries across workers, redelivery, reconnect and broker restart', { skip: !enabled, timeout: 90000 }, async () => {
    const prefix = `test.${process.pid}.${Date.now()}`;
    const settings = { amqpProtocol: 'amqp', amqpHost: '127.0.0.1', amqpPort: Number(enabled), amqpUserName: 'guest', amqpPassword: 'guest', amqpQueuePrefix: prefix, isExitApplicationOnDisconnect: false, reconnectDelay: 200, reconnectMaxAttempts: 100, timeout: 5000 };
    const caller = new TransportAmqp(logger, {...settings});
    const first = new TransportAmqp(logger, {...settings});
    const second = new TransportAmqp(logger, {...settings});
    const transports = [caller, first, second];
    const ready = async transport => {
        await transport.connect();
    };
    const listen = async (transport, name, callback) => {
        transport.listen(name).subscribe(callback);
        await transport.createIfNeed(transport.listenQueueForRequest, transport.createQueueName(name));
    };
    try {
        await Promise.all(transports.map(ready));
        await caller.createIfNeed(caller.createQueueForCommand, caller.createQueueName('self'));
        await listen(caller, 'self', command => caller.complete(command, 'self'));
        assert.equal(await caller.sendListen(new TransportCommandAsync('self')), 'self');
        await listen(first, 'echo', command => first.complete(command, command.request));
        assert.deepEqual(await caller.sendListen(new TransportCommandAsync('echo', { value: 42 })), {value:42});
        const attempts = [];
        for (const transport of [first, second]) {
            await listen(transport, 'retry', command => {
                attempts.push(transport);
                transport.wait(command);
            });
        }
        await assert.rejects(caller.sendListen(new TransportCommandAsync('retry'), {waitMax: 2, waitDelay: 100, timeout: 5000}));
        assert.equal(attempts.length, 3);
        assert.equal(new Set(attempts).size, 2);
        await listen(first, 'redelivery', () => first.disconnect());
        await listen(second, 'redelivery', command => second.complete(command, 'recovered'));
        assert.equal(await caller.sendListen(new TransportCommandAsync('redelivery')), 'recovered');
        await first.connect();
        assert.equal(await caller.sendListen(new TransportCommandAsync('echo', 'again')), 'again');
        const container = process.env.AMQP_TEST_CONTAINER;
        if (container) {
            assert.match(container, /^ts-core-amqp-test-/);
            await listen(second, 'pending', () => {});
            const pending = caller.sendListen(new TransportCommandAsync('pending'));
            const rejected = assert.rejects(pending);
            await delay(100);
            execFileSync('docker', ['restart', container], {stdio:'pipe',timeout:30000});
            await rejected;
            const deadline = Date.now() + 5000;
            while (transports.some(transport => transport.isConnected) && Date.now() < deadline) {
                await delay(20);
            }
            assert.ok(transports.every(transport => !transport.isConnected));
            await Promise.all(transports.map(ready));
            assert.equal(await caller.sendListen(new TransportCommandAsync('echo', 'after restart')), 'after restart');
        }
    } finally {
        // The test broker is disposable; remove only this test's named queues/exchanges.
        const connection = await caller.createConnection().catch(() => null);
        if (connection) {
            const channel = await connection.createChannel();
            for (const name of ['self', 'echo', 'retry', 'redelivery', 'pending', 'QUEUE_WAIT.100']) {
                await channel.deleteQueue(`${prefix}.${name}`);
            }
            for (const name of ['self', 'echo', 'retry', 'redelivery', 'pending', 'EXCHANGE_DEAD', 'EXCHANGE_WAIT.100', 'EXCHANGE_EVENT']) {
                await channel.deleteExchange(`${prefix}.${name}`);
            }
            await connection.close();
        }
        for (const transport of transports) transport.destroy();
    }
});

test('RabbitMQ automatically restores commands and events after the underlying connection closes', { skip: !enabled, timeout: 20000 }, async () => {
    const { TransportEvent } = require('@ts-core/common');
    const settings = { amqpProtocol: 'amqp', amqpHost: '127.0.0.1', amqpPort: Number(enabled), amqpUserName: 'guest',
        amqpPassword: 'guest', amqpQueuePrefix: 'recovery.' + process.pid + '.' + Date.now(),
        isAutoReconnect: true, reconnectDelay: 50, reconnectMaxAttempts: 10, timeout: 3000 };
    const caller = new TransportAmqp(logger, { ...settings });
    const worker = new TransportAmqp(logger, { ...settings });
    const events = [];
    try {
        await Promise.all([caller.connect(), worker.connect()]);
        worker.listen('echo').subscribe(command => worker.complete(command, command.request));
        worker.getDispatcher('changed').subscribe(event => events.push(event.data));
        assert.equal(await caller.sendListen(new TransportCommandAsync('echo', 1)), 1);
        for (const index of [2, 3]) {
            const previous = worker.getConnection();
            await previous.close();
            const deadline = Date.now() + 5000;
            while ((!worker.isConnected || worker.getConnection() === previous) && Date.now() < deadline) await delay(20);
            assert.ok(worker.isConnected);
            assert.notEqual(worker.getConnection(), previous);
            caller.dispatch(new TransportEvent('changed', { index }));
            assert.equal(await caller.sendListen(new TransportCommandAsync('echo', index)), index);
            while (events.length < index - 1 && Date.now() < deadline) await delay(20);
        }
        assert.deepEqual(events, [{ index: 2 }, { index: 3 }]);
    } finally {
        worker.destroy();
        caller.destroy();
    }
});
