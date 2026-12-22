import {
    ExtendedError,
    LoadableEvent,
    ILogger,
    ObservableData,
    PromiseHandler,
    ITransportCommand,
    ITransportCommandAsync,
    ITransportCommandOptions,
    ITransportEvent,
    Transport,
    TransportCommandWaitDelay,
    TransportLogType,
    TransformUtil,
    ObjectUtil,
    DateUtil,
    TraceUtil,
    ITransportSettings,
    TransportWaitExceedError,
    TransportTimeoutError,
    ITransportCommandRequest
} from '@ts-core/common';
import * as amqp from 'amqplib';
import { Channel, ConfirmChannel, Options, Replies, ChannelModel, Message } from 'amqplib';
import * as _ from 'lodash';
import { Observable } from 'rxjs';
import { IAmqpSettings } from '../../settings';
import { ITransportAmqpEventOptions } from './ITransportAmqpEventOptions';
import { ITransportAmqpRequestOptions } from './ITransportAmqpRequestOptions';
import { ITransportAmqpResponseOptions } from './ITransportAmqpResponseOptions';
import { TransportAmqpEventPayload } from './TransportAmqpEventPayload';
import { TransportAmqpRequestPayload } from './TransportAmqpRequestPayload';
import { TransportAmqpResponsePayload } from './TransportAmqpResponsePayload';

export class TransportAmqp extends Transport<ITransportAmqpSettings, ITransportCommandOptions, ITransportAmqpCommandRequest> {
    // --------------------------------------------------------------------------
    //
    //  Constant
    //
    // --------------------------------------------------------------------------

    private static QUEUE_WAIT = 'QUEUE_WAIT';
    private static HEADER_WAITED = 'x-ts-core-waited';
    private static QUEUE_REPLY = 'QUEUE_REPLY';

    private static EXCHANGE_DEAD = 'EXCHANGE_DEAD';
    private static EXCHANGE_WAIT = 'EXCHANGE_WAIT';
    private static EXCHANGE_EVENT = 'EXCHANGE_EVENT';

    // --------------------------------------------------------------------------
    //
    //  Properties
    //
    // --------------------------------------------------------------------------

    private uid: string;
    private drains: WeakMap<Channel, Promise<void>>;
    private queueOrExchanger: Map<(name: string, ...params: Array<any>) => Promise<string>, Map<string, PromiseHandler<string, ExtendedError<void>>>>;

    private connectionPromise: PromiseHandler<void, ExtendedError>;
    private reconnectTimer: ReturnType<typeof setTimeout>;

    private _channel: Channel;
    private _connection: ChannelModel;
    private _isConnected: boolean = false;

    // --------------------------------------------------------------------------
    //
    //  Constructor
    //
    // --------------------------------------------------------------------------

    constructor(logger: ILogger, settings: ITransportAmqpSettings, context?: string) {
        super(logger, settings, context);
        this.uid = TraceUtil.generate();
        this.drains = new WeakMap();
        this.queueOrExchanger = new Map();
    }

    // --------------------------------------------------------------------------
    //
    //  Public Amqp Methods
    //
    // --------------------------------------------------------------------------

    public async connect(): Promise<void> {
        if (this.isDestroyed) {
            throw new ExtendedError('Unable to connect: transport is destroyed');
        }
        if (_.isNil(this.settings)) {
            throw new ExtendedError(`Unable to connect: settings is nil`);
        }
        if (!_.isNumber(this.settings.reconnectDelay)) {
            this.settings.reconnectDelay = DateUtil.MILLISECONDS_SECOND;
        }
        if (!_.isNumber(this.settings.reconnectMaxAttempts)) {
            this.settings.reconnectMaxAttempts = this.settings.isAutoReconnect ? 0 : 10;
        }
        if (!_.isBoolean(this.settings.isExitApplicationOnDisconnect)) {
            this.settings.isExitApplicationOnDisconnect = !this.settings.isAutoReconnect;
        }
        if (!_.isBoolean(this.settings.isDisconnectOnChannelClose)) {
            this.settings.isDisconnectOnChannelClose = true;
        }
        if (_.isNil(this.settings.amqpQueuePrefix)) {
            this.settings.amqpQueuePrefix = `AMQP`;
        }

        if (!_.isNil(this.connectionPromise)) {
            return this.connectionPromise.promise;
        }

        this.connectionPromise = PromiseHandler.create();
        void this.reconnect();

        return this.connectionPromise.promise;
    }

    public disconnect(error?: ExtendedError): void {
        clearTimeout(this.reconnectTimer);
        if (!_.isNil(this.connectionPromise)) {
            this.connectionPromise.reject(error || new ExtendedError('Transport disconnected'));
            this.connectionPromise = null;
        }
        this.closeConnection(error);
        if (this.settings.isExitApplicationOnDisconnect && !this.settings.isAutoReconnect) {
            this.log('Exit application: disconnected');
            process.exit(0);
        }
    }

    // --------------------------------------------------------------------------
    //
    //  Public Methods
    //
    // --------------------------------------------------------------------------

    public send<U>(command: ITransportCommand<U>, options?: ITransportCommandOptions): void {
        if (this.settings.isAutoReconnect && !this.isConnected) {
            throw new ExtendedError(`Unable to send "${command.name}" command: transport is not connected`);
        }
        this.requestSend(command, this.getCommandOptions(command, options), false).catch(error => this.error(error));
    }

    public async sendListen<U, V>(command: ITransportCommandAsync<U, V>, options?: ITransportCommandOptions): Promise<V> {
        if (this.settings.isAutoReconnect && !this.isConnected) {
            throw new ExtendedError(`Unable to send "${command.name}" command: transport is not connected`);
        }
        if (this.promises.has(command.id)) {
            return this.promises.get(command.id).handler.promise;
        }

        options = this.getCommandOptions(command, options);

        let handler = PromiseHandler.create<V, ExtendedError>();
        this.promises.set(command.id, { command, handler, options });
        this.commandTimeoutAdd(command, options);
        this.requestSend(command, options, true).catch(error => {
            if (this.promises?.get(command.id)?.handler !== handler) {
                return;
            }
            command.response(ExtendedError.create(error));
            this.commandProcessed(command);
        });

        return handler.promise;
    }

    public complete<U, V>(command: ITransportCommand<U>, result?: V | Error): void {
        if (this.settings.isAutoReconnect && this.requests?.get(command.id)?.command !== command) return;
        if (!this.isConnected) {
            throw new ExtendedError(`Unable to complete "${command.name}" command: transport is not connected`);
        }

        let request = this.requests.get(command.id);
        this.requests.delete(command.id);
        if (_.isNil(request)) {
            this.error(`Unable to complete command "${command.name}": probably command was already completed`);
            return;
        }

        if (!this.isCommandAsync(command) || !request.isNeedReply) {
            this.logCommand(command, TransportLogType.RESPONSE_NO_REPLY);
            this.channel.ack(request.message);
            return;
        }

        if (this.isCommandRequestExpired(request)) {
            this.logCommand(command, TransportLogType.RESPONSE_EXPIRED);
            this.warn(`Unable to completed "${command.name}" command: timeout is expired`);
            this.channel.ack(request.message);
            return;
        }

        command.response(result);
        this.responseSend(command, request.message);
    }

    public listen<U>(name: string): Observable<U> {
        if (!this.isConnected) {
            throw new ExtendedError(`Unable to listen "${name}" command: transport is not connected`);
        }

        let item = super.listen<U>(name);
        this.createIfNeed(this.listenQueueForRequest, this.createQueueName(name)).catch(error => this.error(error));
        return item;
    }

    public wait<U>(command: ITransportCommand<U>): void {
        if (this.settings.isAutoReconnect && this.requests?.get(command.id)?.command !== command) return;
        let request = this.requests.get(command.id);
        if (_.isNil(request)) {
            throw new ExtendedError(`Unable to wait "${command.name}" command: can't find request details`);
        }

        if (this.isCommandRequestWaitExpired(request)) {
            this.complete(command, new TransportWaitExceedError(command));
            return;
        }

        this.waitSend(command, request.waitDelay, request.message).catch(error => this.error(error));
    }

    public dispatch<T>(event: ITransportEvent<T>): void {
        if (this.settings.isAutoReconnect && !this.isConnected) {
            throw new ExtendedError(`Unable to send "${event.name}" event: transport is not connected`);
        }
        TraceUtil.addIfNeed(event);
        this.eventSend(event).catch(error => this.error(error));
    }

    public destroy(): void {
        if (this.isDestroyed) {
            return;
        }
        this.disconnect();
        super.destroy();
        this.queueOrExchanger = null;
    }

    // --------------------------------------------------------------------------
    //
    //  Custom Methods
    //
    // --------------------------------------------------------------------------

    public async purge(command: string): Promise<Replies.PurgeQueue> {
        let connection = await this.createConnection();
        let queue = this.createQueueName(command);
        try {
            let channel = await connection.createChannel();
            let item = await channel.purgeQueue(queue);
            return item;
        } catch (error) {
            return { messageCount: 0 };
        } finally {
            await connection.close();
        }
    }

    public async check(command: string): Promise<Replies.AssertQueue> {
        let connection = await this.createConnection();
        let queue = this.createQueueName(command);
        try {
            let channel = await connection.createChannel();
            let item = await channel.checkQueue(queue);
            return item;
        } catch (error) {
            return { queue, consumerCount: 0, messageCount: 0 };
        } finally {
            await connection.close();
        }
    }

    public async createConnection(): Promise<ChannelModel> {
        return amqp.connect(this.createConnectionUrl(this.settings));
    }

    // --------------------------------------------------------------------------
    //
    //  Send Methods
    //
    // --------------------------------------------------------------------------

    protected async publish(exchange: string, key: string, content: Buffer, options: Options.Publish): Promise<void> {
        let channel = this.channel as ConfirmChannel;
        while (this.drains.has(channel)) {
            await this.drains.get(channel);
        }

        let drain: Promise<void> = null;
        let confirmation = new Promise<void>((resolve, reject) => {
            let isDrained = channel.publish(exchange, key, content, options, error => {
                // amqplib also rejects pending confirms when the channel closes.
                if (!_.isNil(error)) {
                    reject(error);
                } else {
                    resolve();
                }
            });
            if (!isDrained) {
                drain = this.waitDrain(channel);
            }
        });
        await Promise.all([confirmation, drain]);
    }

    protected waitDrain(channel: Channel): Promise<void> {
        if (this.drains.has(channel)) {
            return this.drains.get(channel);
        }
        let promise = new Promise<void>((resolve, reject) => {
            let complete = (error?: Error): void => {
                channel.off('close', closed);
                channel.off('error', complete);
                channel.off('drain', drained);
                this.drains.delete(channel);
                if (!_.isNil(error)) {
                    reject(error);
                } else {
                    resolve();
                }
            };
            let closed = (): void => complete(new ExtendedError('Channel closed before buffer drained'));
            let drained = (): void => complete();
            channel.once('close', closed);
            channel.once('error', complete);
            channel.once('drain', drained);
        });
        this.drains.set(channel, promise);
        return promise;
    }

    protected async requestSend<U>(command: ITransportCommand<U>, options: ITransportCommandOptions, isNeedReply: boolean): Promise<void> {
        if (!this.isConnected) {
            throw new ExtendedError(`Unable to send "${command.name}" command request: transport is not connected`);
        }

        const channel = this.channel;
        this.logCommand(command, isNeedReply ? TransportLogType.REQUEST_SENDED : TransportLogType.REQUEST_NO_REPLY);
        this.observer.next(new ObservableData(LoadableEvent.STARTED, command));

        let request = this.createRequestOptions(command, options, isNeedReply);
        if (isNeedReply) {
            request.replyTo = await this.createIfNeed(this.listenQueueForReply, this.createQueueReplyName());
        }

        let queue = await this.createIfNeed(this.createQueueForCommand, this.createQueueName(command.name));
        if (channel !== this.channel) throw new ExtendedError('Channel changed before command publication');
        let content = Buffer.from(TransformUtil.fromJSON(TransformUtil.fromClass(request.payload)), 'utf-8');

        try {
            await this.publish('', queue, content, request);
        } catch (error) {
            throw new ExtendedError(`Unable to send "${command.name}" command request: ${error.message}`);
        }
    }

    protected async responseSend<U, V>(command: ITransportCommandAsync<U, V>, message: Message): Promise<void> {
        this.logCommand(command, TransportLogType.RESPONSE_SENDED);

        let queue = message.properties.replyTo;
        let response = this.createResponseOptions(command, message);
        let content = Buffer.from(TransformUtil.fromJSON(TransformUtil.fromClass(response.payload)), 'utf-8');

        let channel = this.channel;
        try {
            await this.publish('', queue, content, response);
            channel.ack(message);
        } catch (error) {
            this.error(new ExtendedError(`Unable to send "${command.name}" command response: ${error.message}`));
            this.requeue(message, channel);
        }
    }

    protected async eventSend<U>(event: ITransportEvent<U>): Promise<void> {
        if (!this.isConnected) {
            throw new ExtendedError(`Unable to send "${event.name}" event: transport is not connected`);
        }

        let request = this.createEventOptions(event);
        let content = Buffer.from(TransformUtil.fromJSON(TransformUtil.fromClass(request.payload)), 'utf-8');
        let exchange = this.eventExchangeName;
        try {
            await this.publish(exchange, '', content, request);
            this.logEvent(event, TransportLogType.EVENT_SENDED);
        } catch (error) {
            throw new ExtendedError(`Unable to send "${event.name}" event: ${error.message}`);
        }
    }

    protected async waitSend<U>(command: ITransportCommand<U>, waitDelay: TransportCommandWaitDelay, message: Message): Promise<void> {
        if (!this.isConnected) {
            throw new ExtendedError(`Unable to send wait "${command.name}" command: transport is not connected`);
        }

        this.logCommand(command, TransportLogType.RESPONSE_WAIT);

        let queue = this.createQueueName(command.name);
        let waitExchange = this.createWaitExchangeName(waitDelay);
        let channel = this.channel;
        try {
            await this.createIfNeed(this.createExchangeForWait, waitExchange, waitDelay);
            let request = this.requests.get(command.id);
            let options: Options.Publish = {
                ...message.properties,
                headers: {
                    ...message.properties.headers,
                    [TransportAmqp.HEADER_WAITED]: (_.isNil(request) ? 0 : request.waited) + 1
                }
            };
            await this.publish(waitExchange, queue, message.content, options);
            channel.ack(message);
            if (this.requests.get(command.id)?.message === message) {
                this.requests.delete(command.id);
            }
        } catch (error) {
            this.error(new ExtendedError(`Unable to send wait "${command.name}" command: ${error.message}`));
            this.requeue(message, channel);
        }
    }

    protected requeue(message: Message, channel: Channel): void {
        // Closed channels return their unacknowledged messages automatically.
        if (!this.isConnected || channel !== this.channel) {
            return;
        }
        try {
            channel.nack(message, false, true);
        } catch (error) {
            this.error(error);
        }
    }

    // --------------------------------------------------------------------------
    //
    //  Receive Methods
    //
    // --------------------------------------------------------------------------

    protected eventReceived<U>(event: ITransportEvent<U>): void {
            let item = this.dispatchers.get(event.name);
            if (_.isNil(item)) {
                return;
            }
            item.next(event);
    }

    // --------------------------------------------------------------------------
    //
    //  Receive Message Methods
    //
    // --------------------------------------------------------------------------

    protected requestMessageReceived = <U>(message: Message): void => {
        if (_.isNil(message)) {
            this.warn(`Received nil request message: probably queue was destroyed`);
            return;
        }

        let command: ITransportCommand<U> = null;
        let payload: TransportAmqpRequestPayload<U> = null;
        try {
            payload = TransportAmqpRequestPayload.parse(message);
            command = TransportAmqpRequestPayload.createCommand(payload);
        } catch (error) {
            this.error(error);
            this.channel.nack(message, false, false);
            return;
        }

        this.logCommand(command, TransportLogType.REQUEST_RECEIVED);
        let request = this.checkRequestStorage(command, payload, message);

        if (this.isCommandRequestExpired(request)) {
            this.logCommand(command, TransportLogType.REQUEST_EXPIRED);
            this.warn(`Received "${command.name}" command with already expired timeout: ignore`);
            this.requests.delete(command.id);
            this.channel.nack(message, false, false);
            return;
        }

        let listener = this.listeners.get(command.name);
        if (_.isNil(listener)) {
            this.complete(command, new ExtendedError(`No listener for "${command.name}" command`));
            return;
        }
        listener.next(command);
    };

    protected responseMessageReceived = (message: Message): void => {
        if (_.isNil(message)) {
            this.warn(`Received nil response message: probably queue was destroyed`);
            return;
        }

        let payload: TransportAmqpResponsePayload = null;
        try {
            payload = TransportAmqpResponsePayload.parse(message);
        } catch (error) {
            this.error(error);
            return;
        }

        let promise = this.promises.get(payload.id);
        if (_.isNil(promise)) {
            this.error(`Invalid response: unable to find command "${payload.id}" (probably timeout already expired)`);
            return;
        }
        let command = promise.command;
        command.response(payload.response);

        // Remove stack from error because it's useless
        if (this.isCommandHasError(command)) {
            command.error.stack = null;
        }

        this.logCommand(command, TransportLogType.RESPONSE_RECEIVED);
        this.commandProcessed(command);
    };

    protected eventMessageReceived = <U>(message: Message): void => {
        if (_.isNil(message)) {
            this.warn(`Received nil event message: probably queue was destroyed`);
            return;
        }

        let event: ITransportEvent<U> = null;
        try {
            event = TransportAmqpEventPayload.parse(message);
        } catch (error) {
            this.error(error);
            return;
        }
        this.eventReceived(event);
    };

    protected checkRequestStorage<U>(command: ITransportCommand<U>, payload: TransportAmqpRequestPayload<U>, message: Message): ITransportAmqpCommandRequest {
        let waited = message.properties?.headers?.[TransportAmqp.HEADER_WAITED];
        let isWaitedValid = Number.isSafeInteger(waited) && waited >= 0;
        let item = this.requests.get(command.id);
        if (!_.isNil(item)) {
            item.command = command;
            item.message = message;
            item.waited = isWaitedValid ? waited : item.waited + 1;
            return item;
        }

        item = ObjectUtil.copyProperties(payload.options, { waited: 0, isNeedReply: payload.isNeedReply, message, payload });
        item.command = command;
        item.waited = isWaitedValid ? waited : 0;
        if (payload.isNeedReply) {
            let timestamp = message.properties?.timestamp;
            item.expired = DateUtil.getDate((_.isNumber(timestamp) ? timestamp : Date.now()) + this.getCommandTimeoutDelay(command, payload.options));
        }
        this.requests.set(command.id, item);
        return item;
    }

    // --------------------------------------------------------------------------
    //
    //  Queue Methods
    //
    // --------------------------------------------------------------------------

    protected async createIfNeed(builder: (name: string, ...params) => Promise<string>, name: string, ...params): Promise<string> {
        let items = this.queueOrExchanger.get(builder);
        if (_.isNil(items)) {
            items = new Map();
            this.queueOrExchanger.set(builder, items);
        }
        if (items.has(name)) {
            return items.get(name).promise;
        }
        let key = name;

        if (_.isEmpty(params)) {
            params = [];
        }
        params.unshift(name);
        let promise = PromiseHandler.create<string, ExtendedError<void>>();
        items.set(key, promise);
        Promise.resolve().then(() => builder.apply(this, params)).then(value => promise.resolve(value), error => {
            if (items.get(key) === promise) items.delete(key);
            promise.reject(ExtendedError.create(error));
        });
        return promise.promise;
    }

    protected listenQueueForRequest = async (name: string): Promise<string> => {
        await this.createQueueForCommand(name);
        const channel = this.channel;
        await channel.consume(name, message => {
            if (channel !== this.channel) return;
            if (this.isConnected) return this.requestMessageReceived(message);
            // RabbitMQ can redeliver before the remaining consumers finish subscribing.
            this.connectionPromise?.promise.then(() => {
                if (channel === this.channel) this.requestMessageReceived(message);
            }).catch(error => this.warn(error));
        });
        return name;
    };

    protected listenQueueForReply = async (name: string): Promise<string> => {
        let { queue } = await this.channel.assertQueue(name, { exclusive: true });
        await this.channel.consume(queue, this.responseMessageReceived, { noAck: true });
        return queue;
    };

    protected listenQueueForEvents = async (exchange: string): Promise<string> => {
        await this.channel.assertExchange(exchange, 'fanout', { durable: false });
        let { queue } = await this.channel.assertQueue('', { exclusive: true });
        await this.channel.bindQueue(queue, exchange, '');
        await this.channel.consume(queue, this.eventMessageReceived, { noAck: true });
        return exchange;
    };

    protected createQueueForCommand = async (name: string): Promise<string> => {
        await this.channel.assertExchange(name, 'direct');
        await this.channel.assertQueue(name, { durable: true });
        await this.channel.bindQueue(name, name, name);
        await this.channel.bindQueue(name, this.deadExchangeName, name);
        return name;
    };

    private createExchangeForWait = async (exchange: string, delay: TransportCommandWaitDelay): Promise<string> => {
        await this.channel.assertExchange(exchange, 'fanout');

        let queue = this.createWaitQueueName(delay);
        await this.channel.assertQueue(queue, { durable: true, deadLetterExchange: this.deadExchangeName, messageTtl: delay });
        await this.channel.bindQueue(queue, exchange, '');
        return exchange;
    };

    private createExchangeForDead = async (exchange: string): Promise<string> => {
        await this.channel.assertExchange(exchange, 'direct');
        return exchange;
    };

    protected createEventOptions<U>(event: ITransportEvent<U>): ITransportAmqpEventOptions<U> {
        let payload = new TransportAmqpEventPayload<U>(event);
        return { payload };
    }

    protected createRequestOptions<U>(command: ITransportCommand<U>, options: ITransportCommandOptions, isNeedReply: boolean): ITransportAmqpRequestOptions<U> {
        let payload = new TransportAmqpRequestPayload<U>();
        payload.options = options;
        payload.isNeedReply = isNeedReply;
        ObjectUtil.copyProperties(command, payload, ['id', 'name', 'request']);

        let request: ITransportAmqpRequestOptions = { payload };
        request.persistent = true;
        request.contentType = 'application/json';
        request.contentEncoding = 'utf-8';
        request.timestamp = Date.now();

        if (isNeedReply) {
            request.messageId = request.correlationId = command.id;
            request.expiration = options.timeout;
        }
        return request;
    }

    protected createResponseOptions<U, V>(command: ITransportCommandAsync<U, V>, message: Message): ITransportAmqpResponseOptions<U> {
        return { payload: new TransportAmqpResponsePayload<U, V>(command) };
    }

    protected createQueueName(name: string): string {
        return this.prefixAdd(name);
    }

    protected createQueueReplyName(): string {
        return this.prefixAdd(`${TransportAmqp.QUEUE_REPLY}.${this.uid}`);
    }

    protected createWaitQueueName(waitDelay: TransportCommandWaitDelay): string {
        return this.prefixAdd(`${TransportAmqp.QUEUE_WAIT}.${waitDelay}`);
    }

    protected createWaitExchangeName(waitDelay: TransportCommandWaitDelay): string {
        return this.prefixAdd(`${TransportAmqp.EXCHANGE_WAIT}.${waitDelay}`);
    }

    protected createConnectionUrl(settings: ITransportAmqpSettings): string {
        let value = settings.amqpProtocol + '://' + encodeURIComponent(settings.amqpUserName) + ':' + encodeURIComponent(settings.amqpPassword) + '@' + settings.amqpHost + ':' + settings.amqpPort;
        if (!_.isEmpty(settings.amqpVhost) && settings.amqpVhost !== '/') {
            value += '/' + encodeURIComponent(settings.amqpVhost);
        }
        return value;
    }

    protected prefixAdd(value: string): string {
        return `${this.settings.amqpQueuePrefix}.${value}`;
    }

    // --------------------------------------------------------------------------
    //
    //  Event Handlers
    //
    // --------------------------------------------------------------------------

    protected connectionConnectCompleteHandler = (): void => {
        this._isConnected = true;
        if (!_.isNil(this.connectionPromise)) {
            this.connectionPromise.resolve();
        }
    };

    protected connectionConnectErrorHandler = (error: ExtendedError): void => {
        this.error(`Connection connect error: ${!_.isNil(error) ? error.toString() : ''}`);
        this.disconnect(error);
    };

    protected connectionErrorHandler = (error: any): void => {
        this.error(`Connection error ${!_.isNil(error) ? error.toString() : ''}`);
    };

    protected connectionClosedHandler = (error: any): void => {
        this.error(`Connection closed ${!_.isNil(error) ? error.toString() : ''}`);
        this.connectionLost(error);
    };

    protected channelErrorHandler = (error: any): void => {
        this.error(`Channel error: ${!_.isNil(error) ? error.toString() : ''}`);
        if (this.settings.isDisconnectOnChannelClose) {
            this.connectionLost(error);
        }
    };

    protected channelClosedHandler = (error: any): void => {
        this.error(`Channel closed ${!_.isNil(error) ? error.toString() : ''}`);
        if (this.settings.isDisconnectOnChannelClose) {
            this.connectionLost(error);
        }
    };

    // --------------------------------------------------------------------------
    //
    //  Protected Methods
    //
    // --------------------------------------------------------------------------

    public getChannel(): Channel {
        return this.channel;
    }

    public getConnection(): ChannelModel {
        return this.connection;
    }

    protected get channel(): Channel {
        return this._channel;
    }
    protected set channel(value: Channel) {
        if (!_.isNil(this._channel)) {
            this._channel.off('error', this.channelErrorHandler);
            this._channel.off('close', this.channelClosedHandler);
            this._channel.close().catch(error => this.debug(`Channel close: ${error.message}`));
        }
        this._channel = value;
        if (!_.isNil(this._channel)) {
            this._channel.on('error', this.channelErrorHandler);
            this._channel.on('close', this.channelClosedHandler);
            this._channel.prefetch(1).catch(error => this.error(error));
        }
    }

    protected get connection(): ChannelModel {
        return this._connection;
    }
    protected set connection(value: ChannelModel) {
        if (!_.isNil(this._connection)) {
            this._connection.off('error', this.connectionErrorHandler);
            this._connection.off('close', this.connectionClosedHandler);
            this._connection.close().catch(error => this.debug(`Connection close: ${error.message}`));
        }
        this._connection = value;
        if (!_.isNil(this._connection)) {
            this._connection.on('error', this.connectionErrorHandler);
            this._connection.on('close', this.connectionClosedHandler);
        }
    }

    // --------------------------------------------------------------------------
    //
    //  Protected Amqp Methods
    //
    // --------------------------------------------------------------------------

    protected closeConnection(error?: ExtendedError): void {
        if (!_.isNil(error)) {
            error = ExtendedError.create(error);
        }

        this.queueOrExchanger.forEach(items => items.forEach(item => item.reject(error)));
        this.queueOrExchanger.clear();

        // Closing the channel returns unacknowledged messages to the broker.
        this.promises.forEach(item => {
            item.command.response(error || new ExtendedError('Transport disconnected'));
            this.commandProcessed(item.command);
        });
        this.requests.clear();

        this.channel = null;
        this.connection = null;
        this._isConnected = false;
    }

    protected connectionLost(error?: ExtendedError): void {
        if (!this.settings.isAutoReconnect) {
            this.disconnect(error);
            return;
        }
        // During setup the pending channel operation rejects and owns the retry.
        if (!this.isConnected) {
            this.closeConnection(error);
            return;
        }
        this.disconnect(error);
        this.connect().catch(reason => {
            if (!this.isDestroyed) this.warn(reason);
        });
    }

    protected async reconnect(attempt: number = 0): Promise<void> {
        const pending = this.connectionPromise;
        this.debug(`Connecting to ${this.settings.amqpHost}:${this.settings.amqpPort}...`);
        try {
            const connection = await this.createConnection();
            if (pending !== this.connectionPromise) {
                await connection.close();
                return;
            }
            this.connection = connection;
            const channel = await connection.createConfirmChannel();
            if (pending !== this.connectionPromise) return;
            if (connection !== this.connection) throw new ExtendedError('Connection closed during setup');
            this.channel = channel;
            await this.createIfNeed(this.createExchangeForDead, this.deadExchangeName);
            if (pending !== this.connectionPromise) return;
            await this.createIfNeed(this.listenQueueForEvents, this.eventExchangeName);
            for (let name of this.listeners.keys()) {
                if (pending !== this.connectionPromise) return;
                await this.createIfNeed(this.listenQueueForRequest, this.createQueueName(name));
            }
            if (pending !== this.connectionPromise) return;
            if (channel !== this.channel) throw new ExtendedError('Channel closed during setup');
            this.connectionConnectCompleteHandler();
        } catch (error) {
            if (pending !== this.connectionPromise) return;
            error = ExtendedError.create(error, TransportTimeoutError.ERROR_CODE);
            const unlimited = this.settings.isAutoReconnect && this.settings.reconnectMaxAttempts === 0;
            if (!unlimited && attempt >= this.settings.reconnectMaxAttempts) {
                this.connectionConnectErrorHandler(error);
                return;
            }
            this.closeConnection(error);
            this.debug(`Trying to reconnect (attempt ${attempt + 1}): ${error.message}`);
            this.reconnectTimer = setTimeout(() => this.reconnect(attempt + 1), this.settings.reconnectDelay);
        }
    }

    // --------------------------------------------------------------------------
    //
    //  Public Properties
    //
    // --------------------------------------------------------------------------

    protected get deadExchangeName(): string {
        return this.prefixAdd(TransportAmqp.EXCHANGE_DEAD);
    }

    protected get eventExchangeName(): string {
        return this.prefixAdd(TransportAmqp.EXCHANGE_EVENT);
    }

    // --------------------------------------------------------------------------
    //
    //  Public Properties
    //
    // --------------------------------------------------------------------------

    public get isConnected(): boolean {
        return this._isConnected;
    }
}

export interface ITransportAmqpSettings extends IAmqpSettings, ITransportSettings {
    amqpQueuePrefix?: string;

    isAutoReconnect?: boolean;
    reconnectDelay?: number;
    reconnectMaxAttempts?: number;
    isDisconnectOnChannelClose?: boolean;
    isExitApplicationOnDisconnect?: boolean;
}

interface ITransportAmqpCommandRequest extends ITransportCommandRequest {
    command: ITransportCommand<any>;
    message: Message;
    payload: TransportAmqpRequestPayload;
}
