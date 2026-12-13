'use strict';

const { once } = require('events');
const { WebSocketServer } = require('ws');
const HaClient = require('../../src/lib/ha-client');
const StateStore = require('../../src/lib/state-store');

const TOKEN = 'private-test-token';
const LC = 1700000000.125;
const LU = LC + 5;
const iso = (seconds) => new Date(seconds * 1000).toISOString();
const compact = (overrides = {}) => ({ s: 'on', a: { brightness: 100, nested: { list: [1, 2] }, obsolete: true }, c: 'ctx-1', lc: LC, ...overrides });
const send = (socket, message) => socket.send(JSON.stringify(message));
const event = (socket, update) => send(socket, { id: 1, type: 'event', event: update });
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function until(predicate) {
    const deadline = Date.now() + 3000;
    while (!predicate()) {
        if (Date.now() > deadline) throw new Error('Timed out waiting for fake HA server/client');
        await sleep(5);
    }
}

describe('HaClient — real WebSocket transport, compact entity subscription', () => {
    let server, url, store, client, connections, requests, log, onRequest, onConnection;

    beforeEach(async () => {
        client = null;
        server = new WebSocketServer({ host: '127.0.0.1', port: 0 });
        await once(server, 'listening');
        url = `http://127.0.0.1:${server.address().port}`;
        store = new StateStore();
        connections = [];
        requests = [];
        log = { warn: jest.fn() };
        onConnection = (socket) => send(socket, { type: 'auth_required' });
        onRequest = (socket, message) => {
            if (message.type === 'auth') send(socket, { type: 'auth_ok' });
            if (message.type === 'subscribe_entities') {
                send(socket, { id: message.id, type: 'result', success: true, result: null });
                event(socket, { a: { 'light.desk': compact() } });
            }
            if (message.type === 'ping') send(socket, { type: 'pong', id: message.id });
            if (message.type === 'subscribe_events') {
                send(socket, { id: message.id, type: 'result', success: true });
            }
        };
        server.on('connection', (socket, request) => {
            connections.push({ socket, path: request.url });
            socket.on('message', (data) => {
                const message = JSON.parse(data.toString());
                requests.push(message);
                onRequest(socket, message);
            });
            onConnection(socket);
        });
    });

    afterEach(async () => {
        client?.stop();
        for (const { socket } of connections) socket.terminate();
        await new Promise((resolve) => server.close(resolve));
        jest.restoreAllMocks();
    });

    function create(options = {}) {
        client = new HaClient({ url, token: TOKEN, store, log, retryMinMs: 20, retryMaxMs: 60, timeoutMs: 150, heartbeatMs: 1000, ...options });

        return client;
    }

    async function ready(options) {
        create(options).start();
        await until(() => client.status() === 'ready');

        return connections.at(-1).socket;
    }

    it('authenticates once, uses one unfiltered subscription, and silently hydrates HA-derived records', async () => {
        store.set('mqtt::keep', 12);
        create();
        const callback = jest.fn();
        client.sub('light.desk', callback);
        const storeChange = jest.fn();
        store.on('change', storeChange);
        client.start().start();
        expect(client.status()).toBe('loading');
        await until(() => client.status() === 'ready');
        const record = {
            entity_id: 'light.desk',
            state: 'on',
            attributes: compact().a,
            context: { id: 'ctx-1', parent_id: null, user_id: null },
            last_changed: iso(LC),
            last_updated: iso(LC),
        };
        expect(client.getState('light.desk')).toEqual(record);
        expect(store.getObject('ha::light.desk')).toEqual({ val: record, ts: LC * 1000, lc: LC * 1000 });
        expect(store.get('mqtt::keep')).toBe(12);
        expect(store.keys()).toEqual(['mqtt::keep', 'ha::light.desk']);
        expect(callback).not.toHaveBeenCalled();
        // Standard StateStore observers retain their existing synchronous semantics.
        expect(storeChange).toHaveBeenCalledTimes(1);
        expect(requests).toEqual([
            { type: 'auth', access_token: TOKEN },
            { id: 1, type: 'subscribe_entities' },
            { id: 2, type: 'subscribe_events', event_type: 'automation_triggered' },
        ]);
        expect(connections).toHaveLength(1);
        expect(connections[0].path).toBe('/api/websocket');
        expect(log.warn).not.toHaveBeenCalled();
    });

    it('treats an empty first snapshot as hydrated, then notifies an added entity', async () => {
        onRequest = (socket, message) => {
            if (message.type === 'auth') send(socket, { type: 'auth_ok' });
            if (message.type === 'subscribe_entities') {
                send(socket, { id: 1, type: 'result', success: true });
                event(socket, { a: {} });
            }
        };
        create();
        const callback = jest.fn();
        client.sub('light.desk', callback);
        client.start();
        await until(() => client.status() === 'ready');
        expect(store.keys('ha::')).toEqual([]);
        expect(callback).not.toHaveBeenCalled();
        event(connections[0].socket, { a: { 'light.desk': compact({ lu: LU }) } });
        await until(() => callback.mock.calls.length === 1);
        expect(callback.mock.calls[0]).toEqual([client.getState('light.desk'), undefined]);
        expect(client.getState('light.desk').last_updated).toBe(iso(LU));
    });

    it('applies attribute-only changes, removals, partial context and timestamp inheritance exactly', async () => {
        const socket = await ready();
        const callback = jest.fn();
        client.sub('light.desk', callback);
        event(socket, { c: { 'light.desk': { '+': { a: { brightness: 200 }, lu: LU, c: { user_id: 'user', parent_id: 'parent' } }, '-': { a: ['obsolete'] } } } });
        await until(() => callback.mock.calls.length === 1);
        expect(client.getState('light.desk')).toEqual({
            entity_id: 'light.desk',
            state: 'on',
            attributes: { brightness: 200, nested: { list: [1, 2] } },
            context: { id: 'ctx-1', user_id: 'user', parent_id: 'parent' },
            last_changed: iso(LC),
            last_updated: iso(LU),
        });
        expect(callback.mock.calls[0][1].attributes.brightness).toBe(100);
        expect(store.getObject('ha::light.desk')).toMatchObject({ ts: LU * 1000, lc: LC * 1000 });
        event(socket, { c: { 'light.desk': { '+': { s: 'off', c: 'ctx-2', lc: LU + 1 } } } });
        await until(() => callback.mock.calls.length === 2);
        expect(client.getState('light.desk')).toMatchObject({
            state: 'off',
            last_changed: iso(LU + 1),
            last_updated: iso(LU + 1),
            context: { id: 'ctx-2', user_id: 'user', parent_id: 'parent' },
        });
        event(socket, { c: { 'light.desk': { '+': { c: { parent_id: null, user_id: null } }, '-': { a: ['brightness'] } } } });
        await until(() => callback.mock.calls.length === 3);
        expect(client.getState('light.desk').attributes).toEqual({ nested: { list: [1, 2] } });
        expect(client.getState('light.desk').context).toEqual({ id: 'ctx-2', user_id: null, parent_id: null });
        expect(client.getState('light.desk').last_updated).toBe(iso(LU + 1));
    });

    it('preserves zero timestamps and handles attribute removals without additions', async () => {
        const socket = await ready();
        event(socket, { a: { 'sensor.epoch': compact({ lc: 0, lu: 0, a: {}, c: { id: 'epoch', parent_id: 'p', user_id: null } }) } });
        await until(() => client.getState('sensor.epoch'));
        expect(store.getObject('ha::sensor.epoch')).toMatchObject({ ts: 0, lc: 0 });
        event(socket, { c: { 'light.desk': { '-': { a: ['brightness', 'obsolete'] } }, 'sensor.epoch': { '+': { lc: 0 } } } });
        await until(() => client.getState('light.desk').attributes.brightness === undefined);
        expect(client.getState('light.desk').attributes).toEqual({ nested: { list: [1, 2] } });
    });

    it('safely merges special attribute keys without prototype pollution', async () => {
        const socket = await ready();
        const attrs = JSON.parse('{"__proto__":{"polluted":true},"constructor":"attribute"}');
        event(socket, { c: { 'light.desk': { '+': { a: attrs } } } });
        await until(() => Object.hasOwn(client.getState('light.desk').attributes, '__proto__'));
        expect({}.polluted).toBeUndefined();
        expect(client.getState('light.desk').attributes.__proto__).toEqual({ polluted: true });
        event(socket, { c: { 'light.desk': { '-': { a: ['__proto__', 'constructor'] } } } });
        await until(() => !Object.hasOwn(client.getState('light.desk').attributes, '__proto__'));
        expect({}.polluted).toBeUndefined();
    });

    it('delivers isolated copies, additions/deletions and idempotent cancellation', async () => {
        const socket = await ready();
        const read = client.getState('light.desk');
        read.attributes.nested.list.push('read mutation');
        read.context.id = 'mutation';
        const mutator = jest.fn((current, previous) => {
            if (current) current.attributes.nested.list.push('subscriber mutation');
            if (previous) previous.attributes.nested.list.push('previous mutation');
        });
        const other = jest.fn();
        client.sub('light.desk', mutator);
        const handle = client.sub('light.desk', other);
        event(socket, { c: { 'light.desk': { '+': { a: { brightness: 125 } } } } });
        await until(() => other.mock.calls.length === 1);
        expect(other.mock.calls[0][0].attributes.nested.list).toEqual([1, 2]);
        expect(other.mock.calls[0][1].attributes.nested.list).toEqual([1, 2]);
        expect(client.getState('light.desk').context.id).toBe('ctx-1');
        const beforeDelete = client.getState('light.desk');
        event(socket, { r: ['light.desk'] });
        await until(() => other.mock.calls.length === 2);
        expect(other.mock.calls[1]).toEqual([undefined, beforeDelete]);
        expect(client.getState('light.desk')).toBeUndefined();
        handle.cancel();
        handle.cancel();
        event(socket, { a: { 'light.desk': compact() } });
        await until(() => mutator.mock.calls.length === 3);
        expect(other).toHaveBeenCalledTimes(2);
        expect(client.getState('light.desk').attributes.nested.list).toEqual([1, 2]);
    });

    it('keeps callbacks isolated from throwing subscribers and logs no callback error payload', async () => {
        const socket = await ready();
        client.sub('light.desk', () => {
            throw new Error(TOKEN);
        });
        const callback = jest.fn();
        client.sub('light.desk', callback);
        event(socket, { r: ['light.desk'] });
        await until(() => callback.mock.calls.length === 1);
        expect(log.warn.mock.calls).toEqual([['Home Assistant: subscriber callback failed']]);
        expect(client.status()).toBe('ready');
    });

    it('reconciles reconnect snapshots authoritatively before notifying only differences', async () => {
        const socket = await ready();
        event(socket, { a: { 'sensor.removed': compact({ s: 'old' }), 'sensor.identical': compact({ s: 'same' }) } });
        await until(() => client.getState('sensor.identical'));
        const callbacks = [];
        for (const id of ['light.desk', 'sensor.removed', 'sensor.identical', 'sensor.new']) {
            client.sub(id, (current, previous) => {
                callbacks.push({ id, current, previous });
                expect(client.status()).toBe('ready');
                expect(client.getState('sensor.removed')).toBeUndefined();
                expect(client.getState('light.desk').attributes.brightness).toBe(250);
                expect(client.getState('sensor.new').state).toBe('new');
            });
        }
        // Hold the new subscription before its snapshot to check stale-cache retention.
        onRequest = (next, message) => {
            if (message.type === 'auth') send(next, { type: 'auth_ok' });
            if (message.type === 'subscribe_entities') send(next, { id: 1, type: 'result', success: true });
        };
        socket.terminate();
        await until(() => client.status() === 'stale');
        expect(client.getState('sensor.removed').state).toBe('old');
        await until(() => connections.length === 2 && requests.filter((r) => r.type === 'subscribe_entities').length === 2);
        expect(client.status()).toBe('stale');
        expect(callbacks).toEqual([]);
        event(connections[1].socket, {
            a: {
                'light.desk': compact({ a: { ...compact().a, brightness: 250 } }),
                'sensor.identical': compact({ s: 'same' }),
                'sensor.new': compact({ s: 'new' }),
            },
        });
        await until(() => client.status() === 'ready');
        expect(callbacks.map((c) => c.id).sort()).toEqual(['light.desk', 'sensor.new', 'sensor.removed']);
        expect(callbacks.find((c) => c.id === 'sensor.removed')).toMatchObject({ current: undefined, previous: { state: 'old' } });
        // Assertions in callbacks must not have been swallowed as subscriber errors.
        expect(log.warn.mock.calls).toEqual([['Home Assistant: connection closed']]);
        expect(requests.filter((r) => r.type === 'subscribe_entities')).toEqual([
            { id: 1, type: 'subscribe_entities' },
            { id: 1, type: 'subscribe_entities' },
        ]);
        // An identical snapshot on another reconnect emits nothing.
        const snapshot = Object.fromEntries(['light.desk', 'sensor.identical', 'sensor.new'].map((id) => [id, client.getState(id)]));
        connections[1].socket.terminate();
        await until(() => connections.length === 3 && requests.filter((r) => r.type === 'subscribe_entities').length === 3);
        event(connections[2].socket, {
            a: Object.fromEntries(Object.entries(snapshot).map(([id, state]) => [id, compact({ s: state.state, a: state.attributes })])),
        });
        await until(() => client.status() === 'ready');
        expect(callbacks).toHaveLength(3);
    });

    it('reconciles an empty reconnect snapshot, including all removals', async () => {
        const socket = await ready();
        const callback = jest.fn();
        client.sub('light.desk', callback);
        onRequest = (next, message) => {
            if (message.type === 'auth') send(next, { type: 'auth_ok' });
            if (message.type === 'subscribe_entities') {
                send(next, { id: 1, type: 'result', success: true });
                event(next, { a: {} });
            }
        };
        socket.terminate();
        await until(() => callback.mock.calls.length === 1);
        expect(callback.mock.calls[0]).toEqual([undefined, expect.objectContaining({ state: 'on' })]);
        expect(store.keys('ha::')).toEqual([]);
        expect(client.status()).toBe('ready');
    });

    it('ignores duplicate auth frames without duplicate auth requests or subscriptions', async () => {
        onConnection = (socket) => {
            send(socket, { type: 'auth_required' });
            send(socket, { type: 'auth_required' });
        };
        const original = onRequest;
        onRequest = (socket, message) => {
            original(socket, message);
            if (message.type === 'auth') {
                send(socket, { type: 'auth_ok' });
                send(socket, { type: 'auth_required' });
            }
        };
        await ready();
        await sleep(20);
        client.start();
        expect(connections).toHaveLength(1);
        expect(requests.filter((r) => r.type === 'auth')).toHaveLength(1);
        expect(requests.filter((r) => r.type === 'subscribe_entities')).toHaveLength(1);
    });

    it('uses increasing capped retry delays without overlapping sockets and resets only after hydration', async () => {
        onConnection = (socket) => send(socket, { type: 'auth_invalid', message: TOKEN });
        create();
        const delays = [];
        const retry = client._retry.bind(client);
        jest.spyOn(client, '_retry').mockImplementation(() => {
            retry();
            if (client._retryTimer) delays.push(client._retryTimer._idleTimeout);
        });
        let overlap = false;
        server.on('connection', () => {
            if (server.clients.size > 1) overlap = true;
        });
        client.start().start();
        await until(() => delays.length >= 4);
        expect(delays.slice(0, 4)).toEqual([20, 40, 60, 60]);
        expect(client.status()).toBe('stale');
        onConnection = (socket) => send(socket, { type: 'auth_required' });
        await until(() => client.status() === 'ready');
        expect(overlap).toBe(false);
        expect(client._nextRetryMs).toBe(20);
        expect(JSON.stringify(log.warn.mock.calls)).not.toContain(TOKEN);
    });

    it.each(['auth greeting', 'authentication', 'subscription result', 'subscription snapshot'])('times out a missing %s', async (stage) => {
        onConnection = (socket) => {
            if (stage !== 'auth greeting') send(socket, { type: 'auth_required' });
        };
        onRequest = (socket, message) => {
            if (message.type === 'auth' && stage !== 'authentication') send(socket, { type: 'auth_ok' });
            if (message.type === 'subscribe_entities' && stage === 'subscription snapshot') send(socket, { id: 1, type: 'result', success: true });
        };
        create({ timeoutMs: 35, retryMinMs: 1000 }).start();
        await until(() => client.status() === 'stale');
        expect(log.warn.mock.calls).toEqual([['Home Assistant: response timeout']]);
        expect(store.keys('ha::')).toEqual([]);
    });

    it('handles a refused HTTP upgrade without leaking its response or endpoint', async () => {
        server.on('headers', (headers) => headers.push(`X-Remote-Diagnostic: ${TOKEN}`));
        // Reject before ws accepts the connection; the client sees an unexpected HTTP response.
        server.options.verifyClient = (_info, done) => done(false, 401, TOKEN);
        create({ retryMinMs: 1000 }).start();
        await until(() => client.status() === 'stale');
        expect(log.warn.mock.calls).toEqual([['Home Assistant: connection failed']]);
        expect(connections).toHaveLength(0);
    });

    it.each(['auth_invalid', 'subscription rejection'])('handles %s without logging remote payloads', async (failure) => {
        onRequest = (socket, message) => {
            if (message.type === 'auth') send(socket, failure === 'auth_invalid' ? { type: 'auth_invalid', message: TOKEN } : { type: 'auth_ok' });
            if (message.type === 'subscribe_entities') send(socket, { type: 'result', id: 1, success: false, error: { code: TOKEN, message: TOKEN } });
        };
        create({ retryMinMs: 1000 }).start();
        await until(() => client.status() === 'stale');
        expect(log.warn.mock.calls).toEqual([[`Home Assistant: ${failure === 'auth_invalid' ? 'authentication' : 'subscription'} rejected`]]);
    });

    it.each(['invalid JSON', 'null', 'binary', 'bad delta', 'unknown entity'])('rejects %s without partial cache updates or sensitive diagnostics', async (failure) => {
        const socket = await ready({ retryMinMs: 1000 });
        const before = client.getState('light.desk');
        const callback = jest.fn();
        client.sub('light.desk', callback);
        if (failure === 'invalid JSON') socket.send(`{${TOKEN}`);
        if (failure === 'null') socket.send('null');
        if (failure === 'binary') socket.send(Buffer.from(TOKEN));
        if (failure === 'bad delta') event(socket, { a: { 'sensor.partial': compact() }, c: { 'light.desk': { '+': { lc: TOKEN } } } });
        if (failure === 'unknown entity') event(socket, { c: { 'sensor.unknown': { '+': { s: 'new' } } } });
        await until(() => client.status() === 'stale');
        expect(client.getState('light.desk')).toEqual(before);
        expect(client.getState('sensor.partial')).toBeUndefined();
        expect(callback).not.toHaveBeenCalled();
        expect(JSON.stringify(log.warn.mock.calls)).not.toContain(TOKEN);
        expect(log.warn).toHaveBeenCalledTimes(1);
    });

    it('does not partially reconcile a malformed reconnect snapshot', async () => {
        const socket = await ready();
        onRequest = (next, message) => {
            if (message.type === 'auth') send(next, { type: 'auth_ok' });
            if (message.type === 'subscribe_entities') {
                send(next, { id: 1, type: 'result', success: true });
                event(next, { a: { 'sensor.good': compact(), 'sensor.bad': { s: TOKEN } } });
            }
        };
        socket.terminate();
        await until(() => log.warn.mock.calls.some(([line]) => line === 'Home Assistant: invalid entity update'));
        client.stop();
        expect(client.getState('light.desk').state).toBe('on');
        expect(client.getState('sensor.good')).toBeUndefined();
        expect(JSON.stringify(log.warn.mock.calls)).not.toContain(TOKEN);
    });

    it('keeps a quiet but responsive connection ready with application ping/pong', async () => {
        await ready({ heartbeatMs: 15, timeoutMs: 60 });
        await until(() => requests.filter((r) => r.type === 'ping').length >= 3);
        expect(client.status()).toBe('ready');
        expect(connections).toHaveLength(1);
        expect(log.warn).not.toHaveBeenCalled();
    });

    it('detects an unresponsive server even if it still answers WebSocket control pings', async () => {
        await ready({ heartbeatMs: 15, timeoutMs: 35, retryMinMs: 1000 });
        onRequest = () => {};
        await until(() => client.status() === 'stale');
        expect(client.getState('light.desk').state).toBe('on');
        expect(log.warn.mock.calls).toEqual([['Home Assistant: response timeout']]);
    });

    it.each(['connecting', 'authenticating', 'ready', 'retrying'])('stop during %s cancels all client timers and prevents future reconnection', async (stage) => {
        if (stage === 'authenticating') onRequest = () => {};
        create({ heartbeatMs: 15, timeoutMs: 35 });
        const callback = jest.fn();
        client.sub('light.desk', callback);
        client.start();
        if (stage === 'authenticating') await until(() => requests.length === 1);
        if (['ready', 'retrying'].includes(stage)) await until(() => client.status() === 'ready');
        if (stage === 'retrying') {
            connections[0].socket.terminate();
            await until(() => client._retryTimer !== null);
        }
        client.stop();
        client.stop();
        client.start();
        const count = connections.length;
        expect(client._deadlineTimer).toBeNull();
        expect(client._retryTimer).toBeNull();
        expect(client._heartbeatTimer).toBeNull();
        expect(client._subs.size).toBe(0);
        await until(() => client._socket === null);
        await sleep(100);
        expect(connections).toHaveLength(count);
        expect(callback).not.toHaveBeenCalled();
        expect(client.status()).toBe('stale');
    });

    it('is inactive when unconfigured, and handles invalid configuration without throwing or exposing values', async () => {
        create({ url: undefined, token: undefined }).start();
        const callback = jest.fn();
        const handle = client.sub('light.desk', callback);
        handle.cancel();
        handle.cancel();
        expect(client.status()).toBe('disabled');
        expect(client.getState('light.desk')).toBeUndefined();
        client.stop();
        expect(client.status()).toBe('disabled');
        for (const options of [{ url: `not-a-url-${TOKEN}` }, { url: `http://user:${TOKEN}@localhost` }, { token: '' }, { url: `ftp://${TOKEN}` }]) {
            expect(() => create(options).start()).not.toThrow();
            expect(client.status()).toBe('stale');
            expect(client._retryTimer).toBeNull();
            client.stop();
        }
        await sleep(20);
        expect(connections).toHaveLength(0);
        expect(callback).not.toHaveBeenCalled();
        expect(log.warn.mock.calls).toEqual(Array(4).fill(['Home Assistant: invalid configuration']));
    });

    it('accepts a reverse-proxy base path or an explicit ws endpoint', async () => {
        await ready({ url: url.replace('http:', 'ws:') + '/proxy/api/websocket' });
        expect(connections[0].path).toBe('/proxy/api/websocket');
    });

    describe('automation events and frontend synchronization', () => {
        const automation = () => ({
            event_type: 'automation_triggered',
            data: { entity_id: 'automation.evening', name: 'Evening', nested: { list: [1] } },
            origin: 'LOCAL',
            time_fired: iso(LU),
            context: { id: 'trigger', parent_id: null, user_id: null },
        });
        const eventRequest = () => requests.filter((request) => request.type === 'subscribe_events').at(-1);
        const emitAutomation = (socket, payload = automation(), id = eventRequest().id) => send(socket, { type: 'event', id, event: payload });

        it('targets only automation_triggered and delivers independent copies once to each active listener', async () => {
            const socket = await ready();
            await until(() => client.metadata().eventStatus === 'ready');
            expect(eventRequest()).toEqual({ id: 2, type: 'subscribe_events', event_type: 'automation_triggered' });
            expect(() => client.subEvent('state_changed', () => {})).toThrow(TypeError);
            expect(() => client.subEvent('automation_triggered', null)).toThrow(TypeError);
            const observer = jest.fn((message) => {
                if (message.type === 'ha:event') {
                    message.event.data.nested.list.push('observer');
                }
            });
            client.observe(observer);
            const mutator = client.subEvent('automation_triggered', (payload) => {
                payload.data.nested.list.push('script');
                throw new Error(TOKEN);
            });
            const callback = jest.fn();
            const handle = client.subEvent('automation_triggered', callback);
            expect(callback).not.toHaveBeenCalled();
            emitAutomation(socket);
            await until(() => callback.mock.calls.length === 1);
            expect(callback).toHaveBeenLastCalledWith(automation());
            expect(observer).toHaveBeenCalledTimes(1);
            mutator.cancel();
            mutator.cancel();
            handle.cancel();
            emitAutomation(socket);
            await until(() => observer.mock.calls.length === 2);
            expect(callback).toHaveBeenCalledTimes(1);
            expect(log.warn).toHaveBeenCalledWith('Home Assistant: subscriber callback failed');
            expect(JSON.stringify(log.warn.mock.calls)).not.toContain(TOKEN);
        });

        it.each(['reject', 'timeout'])('isolates event subscription %s from state and action readiness', async (failure) => {
            const normal = onRequest;
            onRequest = (socket, message) => {
                if (message.type !== 'subscribe_events') {
                    normal(socket, message);

                    return;
                }
                if (failure === 'reject') {
                    send(socket, { type: 'result', id: message.id, success: false, error: { code: TOKEN, message: TOKEN } });
                }
            };
            const socket = await ready();
            const callback = jest.fn();
            client.subEvent('automation_triggered', callback);
            await until(() => client.metadata().eventStatus === 'error');
            expect(client.metadata()).toEqual({
                status: 'ready',
                eventStatus: 'error',
                eventError: { reject: 'subscription_rejected', timeout: 'timeout' }[failure],
            });
            // Late success/event must not revive a failed subscription.
            send(socket, { type: 'result', id: eventRequest().id, success: true });
            emitAutomation(socket);
            const call = client.callService('light', 'turn_on');
            await until(() => requests.some((request) => request.type === 'call_service'));
            const action = requests.find((request) => request.type === 'call_service');
            send(socket, { type: 'result', id: action.id, success: true, result: null });
            await expect(call).resolves.toBeNull();
            expect(callback).not.toHaveBeenCalled();
            expect(JSON.stringify(client.metadata())).not.toContain(TOKEN);
            event(socket, { c: { 'light.desk': { '+': { s: 'off', lc: LU } } } });
            await until(() => client.getState('light.desk').state === 'off');
            expect(connections).toHaveLength(1);
        });

        it('drops malformed events without disabling later automation events or exposing remote data', async () => {
            const socket = await ready();
            await until(() => client.metadata().eventStatus === 'ready');
            const callback = jest.fn();
            const observer = jest.fn();
            client.subEvent('automation_triggered', callback);
            client.observe(observer);
            emitAutomation(socket, { ...automation(), context: { id: 42 }, data: { secret: TOKEN } });
            await until(() => log.warn.mock.calls.some(([message]) => message === 'Home Assistant: invalid automation event'));
            expect(client.metadata()).toEqual({ status: 'ready', eventStatus: 'ready', eventError: null });
            expect(callback).not.toHaveBeenCalled();
            expect(observer).not.toHaveBeenCalled();
            expect(JSON.stringify(log.warn.mock.calls)).not.toContain(TOKEN);
            emitAutomation(socket);
            await until(() => callback.mock.calls.length === 1);
            expect(callback).toHaveBeenLastCalledWith(automation());
            expect(observer).toHaveBeenCalledTimes(1);
            expect(connections).toHaveLength(1);
        });

        it('reconciles with authoritative snapshots, restores one event subscription and never journals synchronization', async () => {
            create();
            const messages = [];
            client.observe((message) => messages.push(message));
            const callback = jest.fn();
            client.subEvent('automation_triggered', callback);
            client.start();
            await until(() => client.metadata().eventStatus === 'ready' && client.status() === 'ready');
            expect(messages.filter((message) => message.type === 'ha:snapshot')).toHaveLength(1);
            expect(messages.filter((message) => message.type === 'ha:entities')).toHaveLength(0);
            const firstSnapshot = client.snapshot();
            firstSnapshot.entities[0].attributes.nested.list.push('mutation');
            expect(client.snapshot().entities[0].attributes.nested.list).toEqual([1, 2]);
            event(connections[0].socket, { c: { 'light.desk': { '+': { s: 'off', lc: LU } } } });
            await until(() => messages.some((message) => message.type === 'ha:entities'));
            expect(messages.find((message) => message.type === 'ha:entities')).toMatchObject({
                revision: 2,
                changes: [{ entity_id: 'light.desk', current: { state: 'off' }, previous: { state: 'on' } }],
            });
            const oldId = eventRequest().id;
            connections[0].socket.terminate();
            await until(() => connections.length === 2 && client.status() === 'ready' && client.metadata().eventStatus === 'ready');
            expect(client.snapshot()).toMatchObject({ revision: 3, entities: [{ state: 'on' }] });
            expect(messages.filter((message) => message.type === 'ha:entities')).toHaveLength(1);
            expect(messages.filter((message) => message.type === 'ha:snapshot')).toHaveLength(2);
            expect(messages).toContainEqual({ type: 'ha:status', status: 'stale', eventStatus: 'stale', eventError: null });
            expect(requests.filter((request) => request.type === 'subscribe_events')).toHaveLength(2);
            expect(eventRequest().id).toBeGreaterThan(oldId);
            emitAutomation(connections[1].socket, automation(), oldId);
            emitAutomation(connections[1].socket);
            await until(() => callback.mock.calls.length === 1);
            expect(callback).toHaveBeenCalledTimes(1);
            client.stop();
            expect(client._eventTimer).toBeNull();
            expect(client._eventSubs.size).toBe(0);
            expect(client._observers.size).toBe(0);
            expect(client.metadata()).toMatchObject({ status: 'stale', eventStatus: 'stale' });
        });

        it('honors cancellation and shutdown during event dispatch', async () => {
            const socket = await ready();
            await until(() => client.metadata().eventStatus === 'ready');
            let other;
            const first = client.subEvent('automation_triggered', () => other.cancel());
            const callback = jest.fn();
            other = client.subEvent('automation_triggered', callback);
            emitAutomation(socket);
            await sleep(20);
            expect(callback).not.toHaveBeenCalled();
            first.cancel();
            client.subEvent('automation_triggered', () => client.stop());
            client.subEvent('automation_triggered', callback);
            emitAutomation(socket);
            await until(() => client._stopped);
            expect(callback).not.toHaveBeenCalled();
        });
    });

    describe('callService', () => {
        const calls = () => requests.filter((request) => request.type === 'call_service');
        const result = (socket, id, value) => send(socket, { type: 'result', id, success: true, result: value });

        it('routes concurrent results out of order, sharing increasing IDs with heartbeats, without optimistic writes', async () => {
            const socket = await ready({ heartbeatMs: 15 });
            const callback = jest.fn();
            client.sub('light.desk', callback);
            const before = client.getState('light.desk');
            const first = client.callService('light', 'turn_off', { target: { entity_id: 'light.desk' }, data: { transition: 2 } });
            await until(() => requests.some((request) => request.type === 'ping'));
            const second = client.callService('climate', 'set_temperature', { data: { temperature: 21 } });
            await until(() => calls().length === 2);
            expect(calls()[0]).toEqual({
                id: 3,
                type: 'call_service',
                domain: 'light',
                service: 'turn_off',
                target: { entity_id: 'light.desk' },
                service_data: { transition: 2 },
            });
            const commandIds = requests.filter((request) => request.id !== undefined).map((request) => request.id);
            expect(commandIds).toEqual([...commandIds].sort((a, b) => a - b));
            expect(new Set(commandIds).size).toBe(commandIds.length);
            const haResult = { context: { id: 'action-context', parent_id: null, user_id: 'user' } };
            result(socket, calls()[1].id, haResult);
            await expect(second).resolves.toEqual(haResult);
            expect(client._pendingCalls.size).toBe(1);
            result(socket, calls()[0].id, null);
            await expect(first).resolves.toBeNull();
            expect(client._pendingCalls.size).toBe(0);
            expect(client.getState('light.desk')).toEqual(before);
            expect(callback).not.toHaveBeenCalled();
            event(socket, { c: { 'light.desk': { '+': { s: 'off', lc: LU } } } });
            await until(() => callback.mock.calls.length === 1);
            expect(client.getState('light.desk').state).toBe('off');
        });

        it.each(['unauthorized', 'service_validation_error', 'timeout', TOKEN, { message: TOKEN }, null])('isolates and sanitizes HA errors (%j)', async (code) => {
            const socket = await ready();
            const failed = client.callService('light', 'turn_on');
            const other = client.callService('light', 'turn_off');
            await until(() => calls().length === 2);
            send(socket, { type: 'result', id: calls()[0].id, success: false, error: { code, message: TOKEN, translation_placeholders: { token: TOKEN } } });
            const error = await failed.catch((value) => value);
            const expectedCode = ['unauthorized', 'service_validation_error', 'timeout'].includes(code) ? code : 'unknown_error';
            expect(error).toMatchObject({ name: 'HaServiceError', code: expectedCode });
            expect(error.message).toContain(expectedCode);
            if (code === 'timeout') {
                expect(error.message).toContain('outcome unknown');
            }
            expect(String(error.stack) + JSON.stringify(error)).not.toContain(TOKEN);
            result(socket, calls()[1].id, { context: { id: 'other' } });
            await expect(other).resolves.toEqual({ context: { id: 'other' } });
            event(socket, { r: ['light.desk'] });
            await until(() => client.getState('light.desk') === undefined);
            expect(client.status()).toBe('ready');
            expect(log.warn).not.toHaveBeenCalled();
            expect(calls()).toHaveLength(2);
        });

        it.each(['disabled', 'loading', 'stale', 'stopped'])('refuses calls while %s without sending or tracking them', async (state) => {
            if (state === 'disabled') {
                create({ url: undefined, token: undefined }).start();
            } else if (state === 'loading') {
                onRequest = () => {};
                create().start();
            } else if (state === 'stale') {
                create({ url: 'invalid' }).start();
            } else {
                await ready();
                client.stop();
            }
            await expect(client.callService('light', 'turn_on')).rejects.toMatchObject({ code: 'not_ready' });
            expect(client._pendingCalls.size).toBe(0);
            expect(calls()).toHaveLength(0);
        });

        it('expires calls independently, ignores unknown/duplicate/late results and never resends', async () => {
            const socket = await ready({ timeoutMs: 90, heartbeatMs: 15 });
            const controller = new AbortController();
            const remove = jest.spyOn(controller.signal, 'removeEventListener');
            const expired = client.callService('light', 'turn_on', { signal: controller.signal });
            await until(() => calls().length === 1);
            const oldId = calls()[0].id;
            send(socket, { type: 'result', id: 99999, success: false, error: { code: TOKEN, message: TOKEN } });
            send(socket, { type: 'result', id: String(oldId), success: true, result: TOKEN });
            await sleep(45);
            const next = client.callService('light', 'turn_off');
            await until(() => calls().length === 2);
            const error = await expired.catch((value) => value);
            expect(error).toMatchObject({ code: 'timeout' });
            expect(error.message).toMatch(/outcome unknown.*may already have executed.*check state before retrying/);
            expect(client._pendingCalls.size).toBe(1);
            expect(remove).toHaveBeenCalledTimes(1);
            result(socket, oldId, TOKEN);
            await sleep(15);
            expect(client._pendingCalls.size).toBe(1);
            result(socket, calls()[1].id, 'next');
            result(socket, calls()[1].id, TOKEN);
            await expect(next).resolves.toBe('next');
            await sleep(110);
            expect(calls()).toHaveLength(2);
            expect(client._pendingCalls.size).toBe(0);
            expect(client.status()).toBe('ready');
            expect(log.warn).not.toHaveBeenCalled();
        });

        it('rejects all calls on disconnect, never replays and cannot confuse old IDs or old socket frames after reconnect', async () => {
            const socket = await ready();
            const oldSocket = client._socket;
            const controller = new AbortController();
            const remove = jest.spyOn(controller.signal, 'removeEventListener');
            const first = client.callService('light', 'turn_on', { signal: controller.signal });
            const second = client.callService('light', 'turn_off');
            await until(() => calls().length === 2);
            const oldIds = calls().map((call) => call.id);
            socket.close(1000, TOKEN);
            await expect(first).rejects.toMatchObject({ code: 'disconnected' });
            await expect(second).rejects.toMatchObject({ code: 'disconnected' });
            expect(client._pendingCalls.size).toBe(0);
            expect(remove).toHaveBeenCalledTimes(1);
            await until(() => connections.length === 2 && client.status() === 'ready');
            expect(calls()).toHaveLength(2);
            const next = client.callService('light', 'turn_on');
            await until(() => calls().length === 3);
            const nextId = calls()[2].id;
            expect(nextId).toBeGreaterThan(Math.max(...oldIds));
            // Even an old socket frame claiming a current ID cannot settle the call.
            oldSocket.emit('message', Buffer.from(JSON.stringify({ type: 'result', id: nextId, success: true, result: TOKEN })), false);
            for (const id of oldIds) {
                result(connections[1].socket, id, TOKEN);
            }
            await sleep(15);
            expect(client._pendingCalls.size).toBe(1);
            result(connections[1].socket, nextId, 'fresh');
            await expect(next).resolves.toBe('fresh');
            expect(JSON.stringify(log.warn.mock.calls)).not.toContain(TOKEN);
        });

        it('cleans up every call timer and abort listener synchronously on terminal stop', async () => {
            await ready();
            const setTimer = jest.spyOn(global, 'setTimeout');
            const controller = new AbortController();
            const remove = jest.spyOn(controller.signal, 'removeEventListener');
            const first = client.callService('light', 'turn_on', { signal: controller.signal });
            const second = client.callService('light', 'turn_off');
            const callTimers = setTimer.mock.results.map((entry) => entry.value);
            expect(callTimers).toHaveLength(2);
            expect(callTimers.every((timer) => !timer._destroyed)).toBe(true);
            client.stop();
            client.stop();
            expect(client._pendingCalls.size).toBe(0);
            expect(callTimers.every((timer) => timer._destroyed)).toBe(true);
            expect(remove).toHaveBeenCalledTimes(1);
            await expect(first).rejects.toMatchObject({ code: 'stopped' });
            await expect(second).rejects.toMatchObject({ code: 'stopped' });
            expect(client._deadlineTimer).toBeNull();
            expect(client._heartbeatTimer).toBeNull();
            expect(client._retryTimer).toBeNull();
        });

        it('supports independent AbortSignals before and after sending, cleans listeners, and ignores abort reasons', async () => {
            const socket = await ready();
            const controller = new AbortController();
            controller.abort(TOKEN);
            await expect(client.callService('light', 'turn_on', { signal: controller.signal })).rejects.toMatchObject({ code: 'cancelled' });
            expect(calls()).toHaveLength(0);
            const active = new AbortController();
            const remove = jest.spyOn(active.signal, 'removeEventListener');
            const cancelled = client.callService('light', 'turn_on', { signal: active.signal });
            const otherController = new AbortController();
            const otherRemove = jest.spyOn(otherController.signal, 'removeEventListener');
            const other = client.callService('light', 'turn_off', { signal: otherController.signal });
            await until(() => calls().length === 2);
            active.abort(new Error(TOKEN));
            const error = await cancelled.catch((value) => value);
            expect(error.code).toBe('cancelled');
            expect(error.message).toContain('does not undo');
            expect(error.stack).not.toContain(TOKEN);
            expect(remove).toHaveBeenCalledTimes(1);
            expect(client._pendingCalls.size).toBe(1);
            result(socket, calls()[0].id, TOKEN);
            result(socket, calls()[1].id, null);
            await expect(other).resolves.toBeNull();
            expect(otherRemove).toHaveBeenCalledTimes(1);
            otherController.abort(TOKEN);
            expect(client._pendingCalls.size).toBe(0);
        });

        it('rejects malformed or nonserializable inputs without sending or exposing their values', async () => {
            await ready();
            const circular = {};
            circular.self = circular;
            const throwing = {
                toJSON() {
                    throw new Error(TOKEN);
                },
            };
            const invalidCalls = [
                [null, 'turn_on'],
                ['light', ''],
                [TOKEN, 'turn_on'],
                ['light.bad', 'turn_on'],
                ['light', 'turn_on', null],
                ['light', 'turn_on', []],
                ...[null, [], TOKEN, 12].flatMap((value) => [
                    ['light', 'turn_on', { target: value }],
                    ['light', 'turn_on', { data: value }],
                ]),
                ...[circular, { value: 1n }, { value: () => {} }, { value: Symbol(TOKEN) }, { value: Infinity }, throwing, { toJSON: () => null }].map((data) => [
                    'light',
                    'turn_on',
                    { data },
                ]),
                ['light', 'turn_on', { signal: {} }],
                [
                    'light',
                    'turn_on',
                    {
                        get data() {
                            throw new Error(TOKEN);
                        },
                    },
                ],
            ];
            for (const args of invalidCalls) {
                const error = await client.callService(...args).catch((value) => value);
                expect(error).toMatchObject({ code: 'invalid_arguments' });
                expect(error.stack + JSON.stringify(error)).not.toContain(TOKEN);
            }
            expect(calls()).toHaveLength(0);
            expect(client._pendingCalls.size).toBe(0);
            expect(log.warn).not.toHaveBeenCalled();
        });

        it('does not send if serialization stops the client', async () => {
            await ready();
            const data = {
                toJSON() {
                    client.stop();

                    return {};
                },
            };
            await expect(client.callService('light', 'turn_on', { data })).rejects.toMatchObject({ code: 'not_ready' });
            expect(calls()).toHaveLength(0);
            expect(client._pendingCalls.size).toBe(0);
        });

        it.each(['throw', 'callback'])('handles a %s send error without leaking it or leaving pending calls', async (mode) => {
            await ready({ retryMinMs: 1000 });
            jest.spyOn(client._socket, 'send').mockImplementation((_data, callback) => {
                if (mode === 'throw') {
                    throw new Error(TOKEN);
                }
                callback(new Error(TOKEN));
            });
            const error = await client.callService('light', 'turn_on').catch((value) => value);
            expect(error).toMatchObject({ code: 'disconnected' });
            expect(error.stack + JSON.stringify(log.warn.mock.calls)).not.toContain(TOKEN);
            expect(client._pendingCalls.size).toBe(0);
            expect(client.status()).toBe('stale');
            expect(calls()).toHaveLength(0);
        });

        it('keeps ignored failures handled while returning the original catchable rejected Promise', async () => {
            await ready({ timeoutMs: 35 });
            client.callService('light', 'turn_on');
            await sleep(60);
            expect(client._pendingCalls.size).toBe(0);
            client.stop();
            client.callService('light', 'turn_off');
            const caught = client.callService('light', 'turn_off');
            await expect(caught).rejects.toMatchObject({ code: 'not_ready' });
            await sleep(10);
        });
    });
});
