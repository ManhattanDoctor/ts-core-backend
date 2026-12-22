require('reflect-metadata');
require('ts-node/register/transpile-only');
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { TransportAmqp } = require('../src/transport/amqp/TransportAmqp');
const { TransportCommandAsync } = require('@ts-core/common');
const logger = { log() {}, debug() {}, warn() {}, error() {}, info() {}, verbose() {} };
function create() {
    return new TransportAmqp(logger, { isExitApplicationOnDisconnect: false, amqpQueuePrefix: 'test' });
}
test('failed send releases promise and timeout; same command can be retried', async () => {
    const transport = create();
    const command = new TransportCommandAsync('test');
    await assert.rejects(transport.sendListen(command));
    assert.equal(transport.promises.size, 0);
    assert.equal(transport.timeouts.size, 0);
    await assert.rejects(transport.sendListen(command));
    transport.destroy();
});
test('disconnect rejects pending requests even with an already closed channel', async () => {
    const transport = create();
    transport.requestSend = async () => {};
    const pending = transport.sendListen(new TransportCommandAsync('test'));
    transport.disconnect();
    await assert.rejects(pending);
    assert.equal(transport.timeouts.size, 0);
    transport.destroy();
});
test('retry counter reaches configured limit', () => {
    const transport = create();
    const command = new TransportCommandAsync('test');
    const payload = { options: { waitMax: 2, waitDelay: 1 }, isNeedReply: false };
    let request = transport.checkRequestStorage(command, payload, {});
    assert.equal(request.waited, 0);
    transport.checkRequestStorage(command, payload, {});
    request = transport.checkRequestStorage(command, payload, {});
    assert.equal(request.waited, 2);
    assert.equal(transport.isCommandRequestWaitExpired(request), true);
    transport.destroy();
});
test('concurrent setup runs builder once and failed setup can retry', async () => {
    const transport = create();
    let count = 0;
    const builder = async name => { count++; await new Promise(resolve => setImmediate(resolve)); return name; };
    assert.deepEqual(await Promise.all([transport.createIfNeed(builder, 'q'), transport.createIfNeed(builder, 'q')]), ['q', 'q']);
    assert.equal(count, 1);
    let fail = true;
    const retry = async name => { if (fail) throw new Error('setup'); return name; };
    await assert.rejects(transport.createIfNeed(retry, 'q'));
    fail = false;
    assert.equal(await transport.createIfNeed(retry, 'q'), 'q');
    transport.destroy();
});
test('malformed replies never nack auto-acknowledged messages or throw', () => {
    const transport = create();
    for (const body of ['{broken', 'null', '[]', '{"id":123}']) {
        assert.doesNotThrow(() => transport.responseMessageReceived({ content: Buffer.from(body) }));
    }
    transport.destroy();
});
test('publication waits for confirm and drain, rejects channel closure', async () => {
    const transport = create();
    const channel = new EventEmitter();
    transport._channel = channel;
    let confirm;
    channel.publish = (...args) => { confirm = args[4]; return false; };
    let settled = false;
    const pending = transport.publish('', 'q', Buffer.from('x'), {}).then(() => { settled = true; });
    confirm(null);
    await Promise.resolve();
    assert.equal(settled, false);
    channel.emit('drain');
    await pending;
    assert.equal(channel.listenerCount('close'), 0);
    const closed = transport.publish('', 'q', Buffer.from('x'), {});
    channel.emit('close');
    await assert.rejects(closed);
    transport._channel = null;
    transport.destroy();
});
test('wait acknowledges original only after successful publication', async () => {
    const transport = create();
    transport._isConnected = true;
    transport.createIfNeed = async () => 'wait';
    let resolve;
    transport.publish = () => new Promise(done => { resolve = done; });
    const acknowledged = [];
    transport._channel = { ack: message => acknowledged.push(message) };
    const message = { content: Buffer.from('x'), properties: {} };
    const pending = transport.waitSend(new TransportCommandAsync('test'), 1, message);
    await Promise.resolve();
    assert.equal(acknowledged.length, 0);
    resolve();
    await pending;
    assert.deepEqual(acknowledged, [message]);
    transport._channel = null;
    transport.destroy();
});
for (const method of ['check', 'purge']) {
    test(`${method} closes connection on success and setup failure`, async () => {
        const transport = create();
        for (const fail of [false, true]) {
            let closed = false;
            transport.createConnection = async () => ({
                createChannel: async () => {
                    if (fail) throw new Error('channel');
                    return { checkQueue: async () => ({}), purgeQueue: async () => ({}) };
                },
                close: async () => { closed = true; }
            });
            await transport[method]('test');
            assert.equal(closed, true);
        }
        transport.destroy();
    });
}
test('connection URL escapes credentials and virtual host', () => {
    const transport = create();
    assert.equal(transport.createConnectionUrl({amqpProtocol:'amqp',amqpUserName:'u@',amqpPassword:'p:/',amqpHost:'localhost',amqpPort:5672,amqpVhost:'a/b'}), 'amqp://u%40:p%3A%2F@localhost:5672/a%2Fb');
    transport.destroy();
});
test('retry count and original deadline survive transfer to a different worker', () => {
    const transport = create();
    const command = new TransportCommandAsync('test');
    const request = transport.checkRequestStorage(command, {options:{waitMax:2,timeout:1000},isNeedReply:true}, {properties:{headers:{'x-ts-core-waited':2},timestamp:Date.now()-2000}});
    assert.equal(request.waited, 2);
    assert.equal(transport.isCommandRequestWaitExpired(request), true);
    assert.equal(transport.isCommandRequestExpired(request), true);
    transport.destroy();
});
test('failed wait publication requeues original instead of acknowledging it', async () => {
    const transport = create();
    transport._isConnected = true;
    transport.createIfNeed = async () => 'wait';
    transport.publish = async () => { throw new Error('broker nack'); };
    const calls = [];
    transport._channel = { nack: (...args) => calls.push(args), ack: () => assert.fail('unexpected ack') };
    const message = {content:Buffer.from('x'),properties:{}};
    await transport.waitSend(new TransportCommandAsync('test'), 1, message);
    assert.deepEqual(calls, [[message, false, true]]);
    transport._channel = null;
    transport.destroy();
});
test('response keeps original unacknowledged until confirm and requeues on failure', async () => {
    const transport = create();
    transport._isConnected = true;
    const calls = [];
    transport._channel = { ack: () => calls.push('ack'), nack: () => calls.push('nack') };
    let resolve;
    transport.publish = () => new Promise(done => { resolve = done; });
    const command = new TransportCommandAsync('test');
    command.response('result');
    const message = {properties:{replyTo:'reply'}};
    const pending = transport.responseSend(command, message);
    assert.deepEqual(calls, []);
    resolve();
    await pending;
    assert.deepEqual(calls, ['ack']);
    transport.publish = async () => { throw new Error('broker nack'); };
    await transport.responseSend(command, message);
    assert.deepEqual(calls, ['ack', 'nack']);
    transport._channel = null;
    transport.destroy();
});
test('queue declaration and consumer setup have independent cache entries', async () => {
    const transport = create();
    let count = 0;
    const declare = async name => { count++; return name; };
    const consume = async name => { count++; return name; };
    Object.defineProperty(declare, 'name', {value:''});
    Object.defineProperty(consume, 'name', {value:''});
    await transport.createIfNeed(declare, 'q');
    await transport.createIfNeed(consume, 'q');
    assert.equal(count, 2);
    transport.destroy();
});
test('backpressure pauses subsequent sends and does not add listeners per request', async () => {
    const transport = create();
    const channel = new EventEmitter();
    transport._channel = channel;
    const callbacks = [];
    channel.publish = (...args) => { callbacks.push(args[4]); return callbacks.length !== 1; };
    const pending = Array.from({length:25}, () => transport.publish('', 'q', Buffer.from('x'), {}));
    assert.equal(callbacks.length, 1);
    assert.equal(channel.listenerCount('drain'), 1);
    channel.emit('drain');
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(callbacks.length, 25);
    for (const callback of callbacks) callback(null);
    await Promise.all(pending);
    assert.equal(channel.listenerCount('drain'), 0);
    transport._channel = null;
    transport.destroy();
});
test('omitted virtual host uses the broker default', () => {
    const transport = create();
    const settings = { amqpProtocol: 'amqp', amqpUserName: 'user', amqpPassword: 'pass', amqpHost: 'localhost', amqpPort: 5672 };
    for (const amqpVhost of [undefined, '', '/']) {
        assert.equal(transport.createConnectionUrl({ ...settings, amqpVhost }), 'amqp://user:pass@localhost:5672');
    }
    transport.destroy();
});

function automatic(settings = {}) {
    return new TransportAmqp(logger, { amqpQueuePrefix: 'test', isAutoReconnect: true,
        reconnectDelay: 5, reconnectMaxAttempts: 0, ...settings });
}

function connection() {
    const channel = Object.assign(new EventEmitter(), {
        prefetch: async () => {}, close: async () => {}, assertExchange: async () => {},
        assertQueue: async () => ({ queue: 'events' }), bindQueue: async () => {}, consume: async () => {}
    });
    return Object.assign(new EventEmitter(), { createConfirmChannel: async () => channel, close: async () => {} });
}

test('automatic reconnect shares one retry loop, fails offline sends and stops on explicit disconnect', async () => {
    const transport = automatic();
    let attempts = 0;
    transport.createConnection = async () => {
        attempts++;
        if (attempts > 1 && attempts < 5) throw new Error('offline');
        return connection();
    };
    await transport.connect();
    const previous = transport.getConnection();
    transport.getChannel().emit('close');
    previous.emit('close');
    assert.equal(transport.isConnected, false);
    assert.throws(() => transport.send(new TransportCommandAsync('offline')), /not connected/);
    assert.throws(() => transport.dispatch({ name: 'offline' }), /not connected/);
    await assert.rejects(transport.sendListen(new TransportCommandAsync('offline')), /not connected/);
    await Promise.all([transport.connect(), transport.connect()]);
    assert.equal(attempts, 5);
    assert.ok(transport.isConnected);
    transport.disconnect();
    await new Promise(resolve => setTimeout(resolve, 25));
    assert.equal(attempts, 5);
    transport.destroy();
});

test('zero retries keeps its original meaning without automatic reconnect', async () => {
    const transport = automatic({ isAutoReconnect: false, isExitApplicationOnDisconnect: false });
    let count = 0;
    transport.createConnection = async () => { count++; throw new Error('offline'); };
    await assert.rejects(transport.connect(), /offline/);
    assert.equal(count, 1);
    transport.destroy();
});

test('finite retry budget includes only retries and a failed setup does not reuse stale subscriptions', async () => {
    const transport = automatic({ reconnectMaxAttempts: 2 });
    let count = 0;
    transport.createConnection = async () => {
        count++;
        const item = connection();
        (await item.createConfirmChannel()).consume = async () => { throw new Error('subscribe failed'); };
        return item;
    };
    await assert.rejects(transport.connect(), /subscribe failed/);
    assert.equal(count, 3);
    assert.equal(transport.isConnected, false);
    transport.destroy();
});

test('destroy cancels a scheduled retry and closes a late connection without reviving the transport', async () => {
    const waiting = automatic({ reconnectDelay: 30 });
    let attempts = 0;
    waiting.createConnection = async () => { attempts++; throw new Error('offline'); };
    const pending = assert.rejects(waiting.connect());
    await new Promise(resolve => setImmediate(resolve));
    waiting.destroy();
    await pending;
    await new Promise(resolve => setTimeout(resolve, 50));
    assert.equal(attempts, 1);

    const transport = automatic();
    let resolve;
    transport.createConnection = () => new Promise(done => { resolve = done; });
    const connecting = assert.rejects(transport.connect());
    transport.destroy();
    let closed = false;
    resolve({ close: async () => { closed = true; } });
    await connecting;
    assert.ok(closed);
    assert.equal(transport.isConnected, false);
});

test('a late handler cannot acknowledge or defer the new delivery of the same command', async () => {
    const transport = automatic();
    transport.createConnection = async () => connection();
    await transport.connect();
    const first = new TransportCommandAsync('example');
    const next = Object.assign(Object.create(Object.getPrototypeOf(first)), first);
    const payload = { options: {}, isNeedReply: false };
    transport.checkRequestStorage(first, payload, {});
    transport.getConnection().emit('close');
    await transport.connect();
    const received = [];
    transport.getChannel().ack = message => received.push(message);
    const message = {};
    transport.checkRequestStorage(next, payload, message);
    transport.complete(first);
    transport.wait(first);
    assert.deepEqual(received, []);
    transport.complete(next);
    assert.deepEqual(received, [message]);
    transport.destroy();
});
