'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const net = require('net');
const { spawn } = require('child_process');
const { once } = require('events');
const { WebSocket, WebSocketServer } = require('ws');
const secrets = require('../../src/lib/secrets');

const ROOT = path.resolve(__dirname, '../..');
const TOKEN = 'private-daemon-home-assistant-token';
const REMOTE_ERROR = 'untrusted-remote-error-do-not-log';
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const send = (socket, message) => socket.send(JSON.stringify(message));

async function until(predicate) {
    const deadline = Date.now() + 10000;
    while (!(await predicate())) {
        if (Date.now() > deadline) {
            throw new Error('Timed out waiting for daemon lifecycle');
        }
        await sleep(10);
    }
}

describe('daemon-owned Home Assistant lifecycle', () => {
    let dir, dataDir, configFile, reportFile, child, childClosed, output, port, server, url, connections, requests, onRequest, observers;

    beforeEach(async () => {
        dir = fs.mkdtempSync(path.join(os.tmpdir(), 'she-ha-daemon-'));
        dataDir = path.join(dir, 'data');
        configFile = path.join(dataDir, 'config', 'config.json');
        reportFile = path.join(dir, 'shutdown.json');
        fs.mkdirSync(path.dirname(configFile), { recursive: true });
        fs.mkdirSync(path.join(dataDir, 'scripts'));
        fs.writeFileSync(
            path.join(dataDir, 'scripts', 'probe.js'),
            `
            she.api.get('/probe', () => ({
                running: true,
                hasHa: Object.hasOwn(she, 'ha'),
                haKeys: Object.keys(she.ha).sort(),
                haStatus: she.ha.status(),
                unknown: she.ha.getState('sensor.unknown') === undefined,
                events: she.global.haEvents || {},
                actions: she.global.haActions || {},
                config: she.config
            }));
        `,
        );
        secrets.init({ file: path.join(dataDir, 'config', 'secrets.enc'), keyFile: path.join(dataDir, 'config', 'secrets.key'), env: {} });
        secrets.load();
        secrets.set('homeassistant', 'token', TOKEN);
        // Test-only observers delegate to the real methods. No production test hooks, exposed
        // state endpoints, or mock HA transport: this checks the actual shared daemon store and
        // verifies stop() was called, rather than accepting process.exit() as timer cleanup.
        fs.writeFileSync(
            path.join(dir, 'observe.cjs'),
            `
            const fs = require('fs');
            const api = require(${JSON.stringify(path.join(ROOT, 'src/web/mqtt-api'))});
            let sharedStore;
            const init = api.init;
            api.init = function(store, ...args) {
                sharedStore = store;
                return init.call(this, store, ...args);
            };
            const HaClient = require(${JSON.stringify(path.join(ROOT, 'src/lib/ha-client'))});
            const stop = HaClient.prototype.stop;
            HaClient.prototype.stop = function() {
                stop.call(this);
                fs.writeFileSync(${JSON.stringify(reportFile)}, JSON.stringify({
                    shared: this._store === sharedStore,
                    timersCleared: [this._retryTimer, this._deadlineTimer, this._heartbeatTimer].every(timer => timer === null),
                    stopped: this._stopped,
                    keys: this._store.keys('ha::'),
                    record: this._store.getObject('ha::light.desk')
                }));
            };
        `,
        );
        child = null;
        output = '';
        observers = [];
        connections = [];
        requests = [];
        server = new WebSocketServer({ host: '127.0.0.1', port: 0 });
        await once(server, 'listening');
        url = `http://127.0.0.1:${server.address().port}`;
        onRequest = (socket, message) => {
            if (message.type === 'auth') {
                send(socket, { type: 'auth_ok' });
            }
            if (message.type === 'subscribe_entities') {
                send(socket, { id: 1, type: 'result', success: true });
                // Compact fixture: a=added entities, s=state, a=attributes, c=context,
                // lc=last_changed in epoch seconds (also last_updated when lu is absent).
                send(socket, { id: 1, type: 'event', event: { a: { 'light.desk': { s: 'on', a: { brightness: 100 }, c: 'ctx', lc: 1700000000 } } } });
            }
            if (message.type === 'ping') {
                send(socket, { id: message.id, type: 'pong' });
            }
            if (message.type === 'subscribe_events') {
                send(socket, { id: message.id, type: 'result', success: true });
            }
        };
        server.on('connection', (socket) => {
            connections.push(socket);
            send(socket, { type: 'auth_required' });
            socket.on('message', (data) => {
                const message = JSON.parse(data.toString());
                requests.push(message);
                onRequest(socket, message);
            });
        });
    });

    afterEach(async () => {
        for (const observer of observers) {
            observer.terminate();
        }
        if (child && child.exitCode === null && child.signalCode === null) {
            await stop();
        }
        for (const socket of connections) {
            socket.terminate();
        }
        await new Promise((resolve) => server.close(resolve));
        fs.rmSync(dir, { recursive: true, force: true });
    });

    async function start(homeAssistant = { url, tokenSecret: 'homeassistant/token' }, { watch = false } = {}) {
        const definition = { port: 0, verbosity: 'debug', disableWatch: !watch, statsInterval: 0, gitAutoCommit: false };
        if (homeAssistant !== 'absent') {
            definition.homeAssistant = homeAssistant;
        }
        fs.writeFileSync(configFile, JSON.stringify(definition));
        const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('SHE_')));
        child = spawn(process.execPath, ['--require', path.join(dir, 'observe.cjs'), path.join(ROOT, 'src/index.js'), '--data-dir', dataDir], { cwd: ROOT, env });
        childClosed = once(child, 'close');
        child.stdout.on('data', (data) => {
            output += data.toString();
        });
        child.stderr.on('data', (data) => {
            output += data.toString();
        });
        await until(() => {
            if (child.exitCode !== null || child.signalCode !== null) {
                throw new Error('Daemon exited before starting HTTP');
            }
            const match = output.match(/http server listening on :(\d+)/);
            port = match ? Number(match[1]) : null;

            return port !== null;
        });
        await until(async () => (await request('GET', '/api/probe/probe')).status === 200);
    }

    async function stop(signal = 'SIGTERM') {
        child.kill(signal);
        const timeout = setTimeout(() => child.kill('SIGKILL'), 5000);
        try {
            const [code, exitSignal] = await childClosed;
            expect({ code, exitSignal }).toEqual({ code: 0, exitSignal: null });
        } finally {
            clearTimeout(timeout);
        }
    }

    function request(method, route, body) {
        return new Promise((resolve, reject) => {
            const payload = body === undefined ? undefined : JSON.stringify(body);
            const req = http.request(
                {
                    host: '127.0.0.1',
                    port,
                    path: route,
                    method,
                    agent: false,
                    headers: payload ? { 'content-type': 'application/json', 'content-length': Buffer.byteLength(payload) } : {},
                },
                (res) => {
                    let text = '';
                    res.on('data', (chunk) => {
                        text += chunk;
                    });
                    res.on('end', () => {
                        let parsed;
                        try {
                            parsed = JSON.parse(text);
                        } catch {
                            parsed = text;
                        }
                        resolve({ status: res.statusCode, body: parsed });
                    });
                },
            );
            req.on('error', reject);
            req.setTimeout(3000, () => req.destroy(new Error('Daemon HTTP timeout')));
            req.end(payload);
        });
    }

    async function status(expected) {
        let body;
        await until(async () => {
            ({ body } = await request('GET', '/she/status'));

            return body.homeAssistant === expected;
        });

        return body;
    }

    function assertPrivate(value) {
        const text = JSON.stringify(value);
        expect(text).not.toContain(TOKEN);
        expect(text).not.toContain(REMOTE_ERROR);
        expect(text).not.toContain('_socket');
        expect(text).not.toContain('_token');
    }

    function filesUnder(directory) {
        return fs.readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
            const file = path.join(directory, entry.name);

            return entry.isDirectory() ? filesUnder(file) : [file];
        });
    }

    function watcherSource(name, generation = 0, mutate = false) {
        return `
            she.global.haEvents = she.global.haEvents || {};
            const events = she.global.haEvents[${JSON.stringify(name)}] = she.global.haEvents[${JSON.stringify(name)}] || [];
            const handle = she.ha.sub('light.desk', (current, previous) => {
                if (${mutate}) {
                    if (current) {
                        current.attributes.nested.list.push('current mutation');
                    }
                    if (previous) {
                        previous.attributes.nested.list.push('previous mutation');
                    }
                }
                events.push({
                    generation: ${generation},
                    current: current === undefined ? null : current,
                    previous: previous === undefined ? null : previous,
                    other: she.ha.getState('sensor.other') || null,
                    removed: she.ha.getState('sensor.gone') || null,
                    status: she.ha.status()
                });
            });
            she.api.get('/generation', () => ({ generation: ${generation} }));
            she.api.get('/read', (req) => she.ha.getState(req.query.entity || 'light.desk') || null);
            she.api.post('/cancel', () => { handle.cancel(); handle.cancel(); return { ok: true }; });
            she.api.post('/mutate-read', () => {
                const read = she.ha.getState('light.desk');
                read.attributes.nested.list.push('read mutation');
                read.context.id = 'read mutation';
                return { ok: true };
            });
        `;
    }

    function writeWatcher(name, generation = 0, mutate = false) {
        fs.writeFileSync(path.join(dataDir, 'scripts', name + '.js'), watcherSource(name, generation, mutate));
    }

    async function waitGeneration(name, generation) {
        await until(async () => (await request('GET', `/api/${name}/generation`)).body.generation === generation);
    }

    async function events() {
        return (await request('GET', '/api/probe/probe')).body.events;
    }

    function writeActionScript(name) {
        fs.writeFileSync(
            path.join(dataDir, 'scripts', name + '.js'),
            `
            she.global.haActions = she.global.haActions || {};
            const results = she.global.haActions[${JSON.stringify(name)}] = [];
            she.api.post('/call', (_req, body) => {
                const promise = she.ha.callService(body.domain, body.service, body.options);
                if (!body.ignore) {
                    (async () => {
                        try {
                            results.push({ result: await promise });
                        } catch (error) {
                            results.push({ error: { name: error.name, code: error.code, message: error.message } });
                            if (body.afterUnload) {
                                try {
                                    await she.ha.callService('light', 'turn_on');
                                } catch (lateError) {
                                    results.push({ lateError: { code: lateError.code, message: lateError.message } });
                                }
                            }
                        }
                    })();
                }
                return { accepted: true };
            });
            she.api.post('/invalid', async () => {
                const circular = {};
                circular.self = circular;
                const failures = [];
                for (const args of [
                    [null, 'turn_on'], ['light', ''],
                    ['light', 'turn_on', null], ['light', 'turn_on', []],
                    ['light', 'turn_on', { target: 'light.desk' }],
                    ['light', 'turn_on', { data: circular }],
                    ['light', 'turn_on', { data: { brightness: () => 128 } }]
                ]) {
                    try {
                        await she.ha.callService(...args);
                        failures.push({ unexpectedSuccess: true });
                    } catch (error) {
                        failures.push({ name: error.name, code: error.code, message: error.message });
                    }
                }
                return failures;
            });
        `,
        );
    }

    async function actions() {
        return (await request('GET', '/api/probe/probe')).body.actions;
    }

    it('is disabled without configuration; scripts receive an inactive HA API without any HA connection', async () => {
        writeWatcher('first');
        await start('absent');
        const stats = await status('disabled');
        expect(stats.topics).toBe(0);
        expect(connections).toHaveLength(0);
        const probe = (await request('GET', '/api/probe/probe')).body;
        expect(probe).toMatchObject({ running: true, hasHa: true, haKeys: ['callService', 'getState', 'status', 'sub', 'subEvent'], haStatus: 'disabled', unknown: true });
        expect(probe.config).not.toHaveProperty('homeAssistant');
        await waitGeneration('first', 0);
        expect((await request('GET', '/api/first/read')).body).toBeNull();
        expect((await request('POST', '/api/first/cancel')).body).toEqual({ ok: true });
        expect(await events()).toEqual({ first: [] });
        assertPrivate(probe);
        expect(output).not.toContain('Home Assistant:');
    });

    it('treats an empty HA config block like an absent integration', async () => {
        await start({});
        await status('disabled');
        expect((await request('GET', '/she/ha/status')).body).toEqual({ configured: false, status: 'disabled', eventStatus: 'disabled', eventError: null });
        expect(connections).toHaveLength(0);
        expect(output).not.toContain('Home Assistant:');
    });

    it('sends HA data only to subscribed clients and stops on unsubscribe', async () => {
        await start();
        await status('ready');
        const frames = [[], []];
        const sockets = frames.map((messages) => {
            const socket = new WebSocket(`ws://127.0.0.1:${port}/she/ws`);
            observers.push(socket);
            socket.on('message', (data) => messages.push(JSON.parse(data.toString())));

            return socket;
        });
        await Promise.all(sockets.map((socket) => once(socket, 'open')));
        // A ping/pong round trip orders all earlier server messages without a sleep.
        const barrier = async (socket) => {
            const pong = once(socket, 'pong');
            socket.ping();
            await pong;
        };
        await Promise.all(sockets.map(barrier));
        expect(frames.flat().filter((frame) => frame.type.startsWith('ha:'))).toEqual([]);
        send(sockets[0], { type: 'ha:subscribe' });
        send(sockets[0], { type: 'ha:subscribe' });
        await barrier(sockets[0]);
        expect(frames[0].filter((frame) => frame.type === 'ha:snapshot')).toHaveLength(1);
        send(connections[0], { id: 1, type: 'event', event: { r: ['light.desk'] } });
        await until(() => frames[0].some((frame) => frame.type === 'ha:entities'));
        await barrier(sockets[1]);
        expect(frames[1].filter((frame) => frame.type.startsWith('ha:'))).toEqual([]);
        send(sockets[0], { type: 'ha:unsubscribe' });
        await barrier(sockets[0]);
        send(sockets[1], { type: 'ha:subscribe' });
        await until(() => frames[1].some((frame) => frame.type === 'ha:snapshot'));
        const snapshot = frames[1].find((frame) => frame.type === 'ha:snapshot');
        expect(snapshot).toMatchObject({ revision: 2, entities: [] });
        const count = frames[0].length;
        connections[0].terminate();
        await until(() => frames[1].some((frame) => frame.type === 'ha:status' && frame.status === 'stale'));
        await barrier(sockets[0]);
        expect(frames[0].slice(count).filter((frame) => frame.type.startsWith('ha:'))).toEqual([]);
    });

    it('serves safe HA snapshots, streams live batches/events and replaces the cache on reconnect without replay', async () => {
        fs.writeFileSync(
            path.join(dataDir, 'scripts', 'automation.js'),
            `
            const events = [];
            she.ha.subEvent('automation_triggered', event => events.push(event));
            she.api.get('/events', () => events);
            `,
        );
        await start();
        await status('ready');
        await until(async () => (await request('GET', '/she/ha/status')).body.eventStatus === 'ready');
        const snapshot = (await request('GET', '/she/ha/state')).body;
        expect(snapshot).toMatchObject({
            configured: true,
            status: 'ready',
            eventStatus: 'ready',
            eventError: null,
            revision: 1,
            entities: [{ entity_id: 'light.desk', state: 'on' }],
        });
        expect(Object.keys(snapshot).sort()).toEqual(['configured', 'entities', 'eventError', 'eventStatus', 'revision', 'status']);
        const frames = [];
        function connect() {
            const observer = new WebSocket(`ws://127.0.0.1:${port}/she/ws`);
            observers.push(observer);
            observer.on('message', (data) => frames.push(JSON.parse(data.toString())));

            return observer;
        }
        const observer = connect();
        await once(observer, 'open');
        send(observer, { type: 'ha:subscribe' });
        await until(() => frames.some((frame) => frame.type === 'ha:snapshot'));
        expect(frames.find((frame) => frame.type === 'ha:snapshot')).toEqual({ type: 'ha:snapshot', ...snapshot });
        expect(frames.filter((frame) => frame.type === 'ha:event' || frame.type === 'ha:entities')).toEqual([]);
        send(connections[0], { id: 1, type: 'event', event: { r: ['light.desk'] } });
        await until(() => frames.some((frame) => frame.type === 'ha:entities'));
        expect(frames.find((frame) => frame.type === 'ha:entities')).toMatchObject({
            configured: true,
            revision: 2,
            ts: expect.any(Number),
            changes: [{ entity_id: 'light.desk', current: null, previous: { state: 'on' } }],
        });
        const payload = {
            event_type: 'automation_triggered',
            data: { entity_id: 'automation.evening', name: 'Evening' },
            origin: 'LOCAL',
            time_fired: '2026-12-12T12:00:00.123Z',
            context: { id: 'trigger', parent_id: null, user_id: null },
        };
        send(connections[0], { id: requests.find((message) => message.type === 'subscribe_events').id, type: 'event', event: payload });
        await until(() => frames.some((frame) => frame.type === 'ha:event'));
        await until(async () => (await request('GET', '/api/automation/events')).body.length === 1);
        expect(frames.find((frame) => frame.type === 'ha:event')).toEqual({ type: 'ha:event', configured: true, event: payload, ts: expect.any(Number) });
        connections[0].terminate();
        await until(() => frames.some((frame) => frame.type === 'ha:status' && frame.status === 'stale'));
        await until(() => frames.filter((frame) => frame.type === 'ha:snapshot').length === 2);
        expect(frames.filter((frame) => frame.type === 'ha:snapshot').at(-1)).toMatchObject({ revision: 3, entities: [{ entity_id: 'light.desk', state: 'on' }] });
        expect(frames.filter((frame) => frame.type === 'ha:entities')).toHaveLength(1);
        expect(frames.filter((frame) => frame.type === 'ha:event')).toHaveLength(1);
        observer.close();
        await once(observer, 'close');
        frames.length = 0;
        const reconnected = connect();
        await once(reconnected, 'open');
        send(reconnected, { type: 'ha:subscribe' });
        await until(() => frames.some((frame) => frame.type === 'ha:snapshot'));
        expect(frames.filter((frame) => frame.type === 'ha:event' || frame.type === 'ha:entities')).toEqual([]);
        expect((await request('GET', '/api/automation/events')).body).toEqual([payload]);
        assertPrivate([snapshot, frames, output]);
    });

    it('cleans up automation listeners on reload, manual cancellation and deletion without affecting other scripts or the UI', async () => {
        const source = (name, generation = 0, mutate = false) => `
            she.global.haEvents ||= {};
            const events = she.global.haEvents[${JSON.stringify(name)}] ||= [];
            const handle = she.ha.subEvent('automation_triggered', event => {
                if (${mutate}) { event.data.nested.list.push('mutation'); }
                events.push({ generation: ${generation}, event });
            });
            she.api.get('/generation', () => ({ generation: ${generation} }));
            she.api.post('/cancel', () => { handle.cancel(); handle.cancel(); return true; });
        `;
        fs.writeFileSync(path.join(dataDir, 'scripts', 'first.js'), source('first', 0, true));
        fs.writeFileSync(path.join(dataDir, 'scripts', 'second.js'), source('second'));
        await start(undefined, { watch: true });
        await waitGeneration('first', 0);
        await waitGeneration('second', 0);
        await until(async () => (await request('GET', '/she/ha/status')).body.eventStatus === 'ready');
        const observer = new WebSocket(`ws://127.0.0.1:${port}/she/ws`);
        observers.push(observer);
        const frames = [];
        observer.on('message', (data) => frames.push(JSON.parse(data.toString())));
        await once(observer, 'open');
        send(observer, { type: 'ha:subscribe' });
        await until(() => frames.some((frame) => frame.type === 'ha:snapshot'));
        const emit = () =>
            send(connections[0], {
                id: requests.find((message) => message.type === 'subscribe_events').id,
                type: 'event',
                event: { event_type: 'automation_triggered', data: { nested: { list: [1] } }, origin: 'LOCAL', time_fired: '2026-12-12T12:00:00Z', context: { id: 'trigger' } },
            });
        emit();
        await until(async () => (await events()).second.length === 1);
        expect((await events()).first[0].event.data.nested.list).toEqual([1, 'mutation']);
        expect((await events()).second[0].event.data.nested.list).toEqual([1]);
        for (let generation = 1; generation <= 2; generation++) {
            await request('PUT', '/she/scripts/first.js', { content: source('first', generation) });
            await waitGeneration('first', generation);
            emit();
            await until(async () => (await events()).second.length === generation + 1);
            expect((await events()).first).toHaveLength(generation + 1);
            expect((await events()).first.at(-1).generation).toBe(generation);
        }
        await request('POST', '/api/first/cancel');
        emit();
        await until(async () => (await events()).second.length === 4);
        expect((await events()).first).toHaveLength(3);
        await request('DELETE', '/she/scripts/second.js');
        await until(async () => (await request('GET', '/api/second/generation')).status === 404);
        emit();
        await until(() => frames.filter((frame) => frame.type === 'ha:event').length === 5);
        expect((await events()).second).toHaveLength(4);
        expect(frames.filter((frame) => frame.type === 'ha:event').every((frame) => frame.event.data.nested.list.length === 1)).toBe(true);
        expect(connections).toHaveLength(1);
        expect(requests.filter((message) => message.type === 'subscribe_events')).toHaveLength(1);
    });

    it('reports targeted event subscription rejection without leaking remote errors or disabling HA states', async () => {
        const normal = onRequest;
        onRequest = (socket, message) => {
            if (message.type === 'subscribe_events') {
                send(socket, { id: message.id, type: 'result', success: false, error: { code: TOKEN, message: REMOTE_ERROR } });

                return;
            }
            normal(socket, message);
        };
        await start();
        await status('ready');
        const metadata = (await request('GET', '/she/ha/status')).body;
        expect(metadata).toEqual({ configured: true, status: 'ready', eventStatus: 'error', eventError: 'subscription_rejected' });
        expect((await request('GET', '/she/ha/state')).body.entities).toHaveLength(1);
        assertPrivate([metadata, output]);
    });

    it('keeps HA state in the shared store, without leaking it to MQTT/persistence or credentials to public APIs', async () => {
        await start();
        const stats = await status('ready');
        expect(stats.topics).toBe(0);
        expect((await request('GET', '/she/mqtt/state')).body).toEqual([]);
        const config = (await request('GET', '/she/config')).body;
        expect(config.homeAssistant).toEqual({ url, tokenSecret: 'homeassistant/token' });
        const secretStatus = (await request('GET', '/she/secrets')).body;
        expect(secretStatus.groups[0].fields[0]).toMatchObject({ name: 'token', secret: true });
        expect(secretStatus.groups[0].fields[0]).not.toHaveProperty('value');
        assertPrivate([stats, config, secretStatus, (await request('GET', '/api/probe/probe')).body, output]);
        const observer = new WebSocket(`ws://127.0.0.1:${port}/she/ws`);
        observers.push(observer);
        const frames = [];
        observer.on('message', (data) => frames.push(JSON.parse(data.toString())));
        await once(observer, 'open');
        // c=changed entities; "+" merges attributes and lu advances last_updated only.
        send(connections[0], { id: 1, type: 'event', event: { c: { 'light.desk': { '+': { a: { brightness: 200 }, lu: 1700000005 } } } } });
        await sleep(60);
        expect(frames.some((frame) => frame.type === 'mqtt')).toBe(false);
        assertPrivate(frames);
        observer.close();
        await once(observer, 'close');
        await stop();
        const report = JSON.parse(fs.readFileSync(reportFile, 'utf8'));
        expect(report).toMatchObject({
            shared: true,
            timersCleared: true,
            stopped: true,
            record: { val: { entity_id: 'light.desk', attributes: { brightness: 200 } }, ts: 1700000005000, lc: 1700000000000 },
        });
        for (const file of filesUnder(dataDir)) {
            const text = fs.readFileSync(file, 'utf8');
            expect(text).not.toContain('ha::light.desk');
            expect(text).not.toContain('"entity_id":"light.desk"');
            expect(text).not.toContain(TOKEN);
        }
        expect(connections).toHaveLength(1);
        expect(requests.filter((message) => message.type === 'subscribe_entities')).toEqual([{ id: 1, type: 'subscribe_entities' }]);
    });

    it.each(['SIGINT', 'SIGTERM'])('%s invokes client cleanup, closes the socket and does not reconnect', async (signal) => {
        await start();
        await status('ready');
        await stop(signal);
        expect(JSON.parse(fs.readFileSync(reportFile, 'utf8'))).toMatchObject({ timersCleared: true, stopped: true, shared: true });
        await until(() => server.clients.size === 0);
        await sleep(1100);
        expect(connections).toHaveLength(1);
    });

    it('does not await an unresponsive HA authentication before starting scripts/HTTP, and stops its pending deadline', async () => {
        onRequest = () => {};
        await start();
        await status('loading');
        expect((await request('GET', '/api/probe/probe')).body).toMatchObject({ running: true, haStatus: 'loading', unknown: true });
        await stop();
        expect(JSON.parse(fs.readFileSync(reportFile, 'utf8'))).toMatchObject({ timersCleared: true, stopped: true });
        await until(() => server.clients.size === 0);
    });

    it('an unavailable HA server does not block the daemon; stopping cancels the queued retry', async () => {
        const unavailable = net.createServer();
        await new Promise((resolve) => unavailable.listen(0, '127.0.0.1', resolve));
        const unavailableUrl = `http://127.0.0.1:${unavailable.address().port}`;
        await new Promise((resolve) => unavailable.close(resolve));
        await start({ url: unavailableUrl, tokenSecret: 'homeassistant/token' });
        await status('stale');
        expect((await request('GET', '/api/probe/probe')).body).toMatchObject({ running: true, haStatus: 'stale', unknown: true });
        expect(output).toContain('Home Assistant: connection failed');
        await stop();
        expect(JSON.parse(fs.readFileSync(reportFile, 'utf8'))).toMatchObject({ timersCleared: true, stopped: true });
        assertPrivate(output);
    });

    it('authentication rejection is nonfatal, safe to log, and its retry is cancelled on shutdown', async () => {
        onRequest = (socket, message) => {
            if (message.type === 'auth') {
                send(socket, { type: 'auth_invalid', message: `${TOKEN} ${REMOTE_ERROR}` });
            }
        };
        await start();
        await status('stale');
        expect(output).toContain('Home Assistant: authentication rejected');
        assertPrivate(output);
        const count = connections.length;
        await stop();
        expect(JSON.parse(fs.readFileSync(reportFile, 'utf8'))).toMatchObject({ timersCleared: true, stopped: true });
        await sleep(1100);
        expect(connections).toHaveLength(count);
    });

    it.each(['missing', 'locked', 'malformed'])('starts normally with %s secrets and emits only safe diagnostics', async (failure) => {
        if (failure === 'missing') {
            secrets.remove('homeassistant', 'token');
        } else if (failure === 'locked') {
            fs.unlinkSync(path.join(dataDir, 'config', 'secrets.key'));
        } else {
            fs.writeFileSync(path.join(dataDir, 'config', 'secrets.enc'), TOKEN + ' malformed encrypted file');
        }
        await start();
        await status('stale');
        expect(connections).toHaveLength(0);
        expect(output).toContain('Home Assistant: invalid configuration or unavailable token secret');
        assertPrivate([output, (await request('GET', '/she/secrets')).body, (await request('GET', '/she/config')).body]);
    });

    it('refuses a plain field as an HA token without opening a connection', async () => {
        secrets.remove('homeassistant', 'token');
        secrets.set('homeassistant', 'token', TOKEN, { secret: false });
        await start();
        await status('stale');
        expect(connections).toHaveLength(0);
        expect(output).toContain('Home Assistant: invalid configuration or unavailable token secret');
        expect(output).not.toContain(TOKEN);
    });

    it.each(['homeassistant', 'homeassistant/token/extra', 'bad name/token', ''])('rejects invalid token references without opening a connection (%s)', async (tokenSecret) => {
        await start({ url, tokenSecret });
        await status('stale');
        expect(connections).toHaveLength(0);
        expect(output).toContain('Home Assistant: invalid configuration or unavailable token secret');
        assertPrivate(output);
    });

    it.each([
        null,
        false,
        [],
        TOKEN,
        { url: 'http://ha' },
        { url: 12, tokenSecret: 'homeassistant/token' },
        { url: 'http://user:credential@localhost', tokenSecret: 'homeassistant/token' },
    ])('invalid configuration never prevents daemon startup or leaks through the config diagnostic (%j)', async (definition) => {
        await start(definition);
        await status('stale');
        expect(connections).toHaveLength(0);
        expect(output).toContain('Home Assistant: invalid configuration');
        assertPrivate(output);
        expect(output).not.toContain('credential');
    });

    it('configuration edits require restart and do not replace the live daemon connection', async () => {
        await start();
        await status('ready');
        const update = await request('PATCH', '/she/config', { path: 'homeAssistant', value: { url: 'http://127.0.0.1:1', tokenSecret: 'homeassistant/token' } });
        expect(update.body).toMatchObject({ ok: true, restartRequired: true });
        await sleep(50);
        await status('ready');
        expect(connections).toHaveLength(1);
        expect(requests.filter((message) => message.type === 'subscribe_entities')).toHaveLength(1);
    });

    it('reports stale until the reconnect snapshot arrives, then reconciles removed entities in the shared store', async () => {
        await start();
        await status('ready');
        onRequest = (socket, message) => {
            if (message.type === 'auth') {
                send(socket, { type: 'auth_ok' });
            }
            if (message.type === 'subscribe_entities') {
                send(socket, { id: 1, type: 'result', success: true });
            }
        };
        connections[0].terminate();
        await status('stale');
        await until(() => connections.length === 2 && requests.filter((message) => message.type === 'subscribe_entities').length === 2);
        await status('stale');
        send(connections[1], { id: 1, type: 'event', event: { a: {} } });
        await status('ready');
        await stop();
        expect(JSON.parse(fs.readFileSync(reportFile, 'utf8'))).toMatchObject({ shared: true, keys: [], timersCleared: true });
    });

    it('hydrates silently and gives scripts isolated reads and callbacks for attribute changes, removals and deletion', async () => {
        writeWatcher('first', 0, true);
        writeWatcher('second');
        onRequest = (socket, message) => {
            if (message.type === 'auth') {
                send(socket, { type: 'auth_ok' });
            }
            if (message.type === 'subscribe_entities') {
                send(socket, { id: 1, type: 'result', success: true });
            }
        };
        await start();
        await waitGeneration('first', 0);
        await waitGeneration('second', 0);
        await status('loading');
        send(connections[0], {
            id: 1,
            type: 'event',
            event: { a: { 'light.desk': { s: 'on', a: { brightness: 100, nested: { list: [1, 2] } }, c: 'ctx', lc: 1700000000 } } },
        });
        await status('ready');
        expect(await events()).toEqual({ first: [], second: [] });
        expect((await request('POST', '/api/first/mutate-read')).body).toEqual({ ok: true });
        expect((await request('GET', '/api/second/read')).body).toMatchObject({
            attributes: { nested: { list: [1, 2] } },
            context: { id: 'ctx' },
        });
        send(connections[0], { id: 1, type: 'event', event: { c: { 'light.desk': { '+': { a: { brightness: 200 }, lu: 1700000005 } } } } });
        await until(async () => (await events()).second.length === 1);
        const heard = await events();
        expect(heard.first[0].current.attributes.nested.list).toEqual([1, 2, 'current mutation']);
        expect(heard.second[0]).toMatchObject({
            current: { state: 'on', attributes: { brightness: 200, nested: { list: [1, 2] } } },
            previous: { state: 'on', attributes: { brightness: 100, nested: { list: [1, 2] } } },
            status: 'ready',
        });
        expect((await request('GET', '/api/second/read')).body.attributes.nested.list).toEqual([1, 2]);
        // "-" removes only the named attribute, not the untouched nested attributes.
        send(connections[0], { id: 1, type: 'event', event: { c: { 'light.desk': { '-': { a: ['brightness'] } } } } });
        await until(async () => (await events()).second.length === 2);
        expect((await events()).second[1].current.attributes).toEqual({ nested: { list: [1, 2] } });
        send(connections[0], { id: 1, type: 'event', event: { r: ['light.desk'] } });
        await until(async () => (await events()).second.length === 3);
        expect((await events()).second[2]).toMatchObject({
            current: null,
            previous: { entity_id: 'light.desk', attributes: { nested: { list: [1, 2] } } },
        });
        expect((await request('GET', '/api/second/read')).body).toBeNull();
        expect(connections).toHaveLength(1);
        expect(requests.filter((message) => message.type === 'subscribe_entities')).toEqual([{ id: 1, type: 'subscribe_entities' }]);
        assertPrivate(await events());
    });

    it('also hydrates an empty snapshot silently before notifying scripts of a newly added entity', async () => {
        writeWatcher('first');
        onRequest = (socket, message) => {
            if (message.type === 'auth') {
                send(socket, { type: 'auth_ok' });
            }
            if (message.type === 'subscribe_entities') {
                send(socket, { id: 1, type: 'result', success: true });
            }
        };
        await start();
        await waitGeneration('first', 0);
        send(connections[0], { id: 1, type: 'event', event: { a: {} } });
        await status('ready');
        expect(await events()).toEqual({ first: [] });
        send(connections[0], { id: 1, type: 'event', event: { a: { 'light.desk': { s: 'off', a: {}, c: 'ctx', lc: 1700000000 } } } });
        await until(async () => (await events()).first.length === 1);
        expect((await events()).first[0]).toMatchObject({ current: { state: 'off' }, previous: null });
    });

    it('removes callbacks on repeated saves, manual cancellation, script stop and deletion without disconnecting other scripts', async () => {
        writeWatcher('first');
        writeWatcher('second');
        await start(undefined, { watch: true });
        await until(() => /watch .* initialized/.test(output));
        await waitGeneration('first', 0);
        await waitGeneration('second', 0);
        await status('ready');
        const change = (brightness) => send(connections[0], { id: 1, type: 'event', event: { c: { 'light.desk': { '+': { a: { brightness } } } } } });
        change(101);
        await until(async () => (await events()).second.length === 1);
        for (let generation = 1; generation <= 3; generation++) {
            const saved = await request('PUT', '/she/scripts/first.js', { content: watcherSource('first', generation) });
            expect(saved.body.ok).toBe(true);
            await waitGeneration('first', generation);
            change(101 + generation);
            await until(async () => (await events()).second.length === generation + 1);
            const heard = await events();
            expect(heard.first).toHaveLength(generation + 1);
            expect(heard.first.at(-1).generation).toBe(generation);
        }
        await request('POST', '/api/first/cancel');
        change(105);
        await until(async () => (await events()).second.length === 5);
        expect((await events()).first).toHaveLength(4);
        await request('PUT', '/she/scripts/first.js', { content: watcherSource('first', 4) });
        await waitGeneration('first', 4);
        change(106);
        await until(async () => (await events()).second.length === 6);
        expect((await events()).first).toHaveLength(5);

        fs.writeFileSync(path.join(dataDir, 'scripts', '.shedisable-first.js'), '');
        await until(async () => (await request('GET', '/api/first/generation')).status === 404);
        change(107);
        await until(async () => (await events()).second.length === 7);
        expect((await events()).first).toHaveLength(5);
        expect((await request('DELETE', '/she/scripts/second.js')).body.ok).toBe(true);
        await until(async () => (await request('GET', '/api/second/generation')).status === 404);
        change(108);
        await sleep(60);
        expect((await events()).second).toHaveLength(7);
        expect(connections).toHaveLength(1);
        expect(requests.filter((message) => message.type === 'subscribe_entities')).toHaveLength(1);
        await status('ready');
    });

    it('callbacks read the fully reconciled cache on reconnect, with no notification for identical snapshots', async () => {
        writeWatcher('first');
        await start();
        await waitGeneration('first', 0);
        await status('ready');
        send(connections[0], { id: 1, type: 'event', event: { a: { 'sensor.gone': { s: 'old', a: {}, c: 'ctx', lc: 1700000000 } } } });
        await until(async () => (await request('GET', '/api/first/read?entity=sensor.gone')).body?.state === 'old');
        onRequest = (socket, message) => {
            if (message.type === 'auth') {
                send(socket, { type: 'auth_ok' });
            }
            if (message.type === 'subscribe_entities') {
                send(socket, { id: 1, type: 'result', success: true });
            }
        };
        connections[0].terminate();
        await status('stale');
        expect((await request('GET', '/api/probe/probe')).body.haStatus).toBe('stale');
        expect((await request('GET', '/api/first/read')).body.attributes.brightness).toBe(100);
        await until(() => requests.filter((message) => message.type === 'subscribe_entities').length === 2);
        const snapshot = {
            'light.desk': { s: 'on', a: { brightness: 250 }, c: 'ctx', lc: 1700000000 },
            'sensor.other': { s: 'fresh', a: {}, c: 'ctx', lc: 1700000000 },
        };
        send(connections[1], { id: 1, type: 'event', event: { a: snapshot } });
        await until(async () => (await events()).first.length === 1);
        expect((await events()).first[0]).toMatchObject({
            current: { attributes: { brightness: 250 } },
            previous: { attributes: { brightness: 100 } },
            other: { state: 'fresh' },
            removed: null,
            status: 'ready',
        });
        connections[1].terminate();
        await until(() => requests.filter((message) => message.type === 'subscribe_entities').length === 3);
        send(connections[2], { id: 1, type: 'event', event: { a: snapshot } });
        await status('ready');
        expect((await events()).first).toHaveLength(1);
    });

    it('attributes callback errors to the script domain and continues notifying other scripts', async () => {
        fs.writeFileSync(
            path.join(dataDir, 'scripts', 'thrower.js'),
            `
            she.ha.sub('light.desk', () => { throw new Error('HA callback failure marker'); });
            she.api.get('/ready', () => ({ ready: true }));
        `,
        );
        writeWatcher('second');
        await start();
        await until(async () => (await request('GET', '/api/thrower/ready')).status === 200);
        await waitGeneration('second', 0);
        await status('ready');
        send(connections[0], { id: 1, type: 'event', event: { c: { 'light.desk': { '+': { a: { brightness: 200 } } } } } });
        await until(async () => (await events()).second.length === 1);
        await until(() => output.includes('thrower.js: Error: HA callback failure marker'));
        expect(output).not.toContain('Home Assistant: subscriber callback failed');
        await status('ready');
        assertPrivate(output);
    });

    it('commands a light and thermostat from two scripts, routes out-of-order results and only updates state on HA events', async () => {
        writeActionScript('first');
        writeActionScript('second');
        writeWatcher('watcher');
        await start();
        await status('ready');
        const light = { domain: 'light', service: 'turn_on', options: { target: { entity_id: 'light.desk' }, data: { brightness: 128 } } };
        const climate = { domain: 'climate', service: 'set_temperature', options: { target: { entity_id: 'climate.room' }, data: { temperature: 21 } } };
        expect((await request('POST', '/api/first/call', light)).body).toEqual({ accepted: true });
        expect((await request('POST', '/api/second/call', climate)).body).toEqual({ accepted: true });
        await until(() => requests.filter((message) => message.type === 'call_service').length === 2);
        const [lightCall, climateCall] = requests.filter((message) => message.type === 'call_service');
        expect(lightCall).toEqual({
            id: expect.any(Number),
            type: 'call_service',
            domain: 'light',
            service: 'turn_on',
            target: light.options.target,
            service_data: light.options.data,
        });
        expect(climateCall).toEqual({
            id: expect.any(Number),
            type: 'call_service',
            domain: 'climate',
            service: 'set_temperature',
            target: climate.options.target,
            service_data: climate.options.data,
        });
        send(connections[0], { type: 'result', id: climateCall.id, success: true, result: { context: { id: 'climate-action' } } });
        await until(async () => (await actions()).second.length === 1);
        expect((await actions()).first).toEqual([]);
        send(connections[0], { type: 'result', id: lightCall.id, success: true, result: { context: { id: 'light-action' } } });
        await until(async () => (await actions()).first.length === 1);
        expect(await actions()).toEqual({
            first: [{ result: { context: { id: 'light-action' } } }],
            second: [{ result: { context: { id: 'climate-action' } } }],
        });
        expect((await request('GET', '/api/watcher/read')).body.attributes.brightness).toBe(100);
        expect((await events()).watcher).toEqual([]);
        send(connections[0], { id: 1, type: 'event', event: { c: { 'light.desk': { '+': { a: { brightness: 128 }, lu: 1700000005 } } } } });
        await until(async () => (await events()).watcher.length === 1);
        expect((await request('GET', '/api/watcher/read')).body.attributes.brightness).toBe(128);
        const original = onRequest;
        onRequest = (socket, message) => {
            original(socket, message);
            if (message.type === 'call_service') {
                send(socket, { id: message.id, type: 'result', success: true, result: null });
            }
        };
        for (let index = 0; index < 5; index++) {
            await request('POST', '/api/first/call', light);
        }
        await until(async () => (await actions()).first.length === 6);
        expect(connections).toHaveLength(1);
        expect(requests.filter((message) => message.type === 'subscribe_entities')).toHaveLength(1);
        expect(output).not.toContain('unhandled promise rejection');
        assertPrivate([await actions(), output]);
    });

    it('rejects invalid script arguments and HA errors safely, including ignored rejections', async () => {
        writeActionScript('first');
        const original = onRequest;
        onRequest = (socket, message) => {
            original(socket, message);
            if (message.type === 'call_service') {
                send(socket, { type: 'result', id: message.id, success: false, error: { code: 'service_validation_error', message: `${TOKEN} ${REMOTE_ERROR}` } });
            }
        };
        await start();
        await status('ready');
        const invalid = await request('POST', '/api/first/invalid');
        expect(invalid.status).toBe(200);
        expect(invalid.body).toHaveLength(7);
        for (const error of invalid.body) {
            expect(error).toMatchObject({ name: 'HaServiceError', code: 'invalid_arguments' });
        }
        expect(requests.filter((message) => message.type === 'call_service')).toHaveLength(0);
        const command = { domain: 'light', service: 'turn_on', options: { data: { brightness: 9999 } } };
        await request('POST', '/api/first/call', command);
        await until(async () => (await actions()).first.length === 1);
        expect((await actions()).first[0]).toMatchObject({ error: { name: 'HaServiceError', code: 'service_validation_error' } });
        await request('POST', '/api/first/call', { ...command, ignore: true });
        await until(() => requests.filter((message) => message.type === 'call_service').length === 2);
        await sleep(50);
        await status('ready');
        expect(output).not.toContain('unhandled promise rejection');
        expect(output).not.toContain('HaServiceError');
        assertPrivate([invalid.body, await actions(), output]);
    });

    it.each(['disabled', 'unavailable', 'loading'])('returns rejected script promises when HA is %s', async (state) => {
        writeActionScript('first');
        let configuration = 'absent';
        if (state === 'unavailable') {
            secrets.remove('homeassistant', 'token');
            configuration = { url, tokenSecret: 'homeassistant/token' };
        }
        if (state === 'loading') {
            onRequest = () => {};
            configuration = { url, tokenSecret: 'homeassistant/token' };
        }
        await start(configuration);
        await status(state === 'unavailable' ? 'stale' : state);
        const command = { domain: 'light', service: 'turn_on' };
        await request('POST', '/api/first/call', command);
        await request('POST', '/api/first/call', { ...command, ignore: true });
        await until(async () => (await actions()).first.length === 1);
        expect((await actions()).first[0]).toMatchObject({ error: { name: 'HaServiceError', code: 'not_ready' } });
        expect(requests.filter((message) => message.type === 'call_service')).toHaveLength(0);
        await sleep(30);
        expect(output).not.toContain('unhandled promise rejection');
        assertPrivate([await actions(), output]);
    });

    it('unloading one script releases its calls, refuses follow-up actions and leaves another script and connection intact', async () => {
        writeActionScript('first');
        writeActionScript('second');
        await start(undefined, { watch: true });
        await until(() => /watch .* initialized/.test(output));
        await status('ready');
        const command = { domain: 'light', service: 'turn_on' };
        await request('POST', '/api/first/call', { ...command, afterUnload: true });
        await request('POST', '/api/first/call', { ...command, ignore: true });
        await request('POST', '/api/second/call', command);
        await until(() => requests.filter((message) => message.type === 'call_service').length === 3);
        const calls = requests.filter((message) => message.type === 'call_service');
        fs.writeFileSync(path.join(dataDir, 'scripts', '.shedisable-first.js'), '');
        await until(async () => (await actions()).first.length === 2);
        const firstResults = (await actions()).first;
        expect(firstResults[0]).toMatchObject({ error: { code: 'cancelled' } });
        expect(firstResults[0].error.message).toContain('does not undo');
        expect(firstResults[1]).toMatchObject({ lateError: { code: 'cancelled' } });
        expect((await actions()).second).toEqual([]);
        for (const call of calls) {
            send(connections[0], { type: 'result', id: call.id, success: true, result: { context: { id: `action-${call.id}` } } });
        }
        await until(async () => (await actions()).second.length === 1);
        expect((await actions()).second).toEqual([{ result: { context: { id: `action-${calls[2].id}` } } }]);
        expect((await actions()).first).toEqual(firstResults);
        await status('ready');
        expect(connections).toHaveLength(1);
        expect(requests.filter((message) => message.type === 'call_service')).toHaveLength(3);
        expect(output).not.toContain('unhandled promise rejection');
        assertPrivate([await actions(), output]);
    });
});
