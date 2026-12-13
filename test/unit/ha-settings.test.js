'use strict';

const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const express = require('express');
const { WebSocketServer } = require('ws');
const { EventEmitter } = require('events');

const { HaHub, isConfigured } = require('../../src/lib/ha-hub');
const haAuth = require('../../src/lib/ha-auth');
const haFind = require('../../src/lib/ha-find');
const haApi = require('../../src/web/ha-api');

/** a minimal StateStore */
function memStore() {
    const m = new Map();
    return {
        keys: (prefix) => [...m.keys()].filter((k) => k.startsWith(prefix)),
        get: (k) => m.get(k),
        set: (k, v) => m.set(k, v),
        delete: (k) => m.delete(k),
        _m: m,
    };
}

/** secrets with one map behind */
function memSecrets(initial = {}, status = 'ok') {
    const data = new Map(Object.entries(initial)); // 'g/f' → { value, secret }
    return {
        status: () => ({ status }),
        get: (ref) => data.get(ref)?.value,
        has: (ref) => data.has(ref),
        list: () => {
            const groups = new Map();
            for (const [ref, v] of data) {
                const [g, f] = ref.split('/');
                if (!groups.has(g)) groups.set(g, []);
                groups.get(g).push({ name: f, secret: v.secret !== false, changed: 1 });
            }
            return [...groups].map(([name, fields]) => ({ name, fields }));
        },
        set: (g, f, value, opts) => data.set(`${g}/${f}`, { value, secret: opts?.secret !== false }),
        remove: (g, f) => data.delete(`${g}/${f}`),
        _data: data,
    };
}

/** a fake HaClient that records what was asked of it */
function fakeClientFactory() {
    const made = [];
    const create = (opts) => {
        const subs = [];
        const c = {
            opts,
            subs,
            started: false,
            stopped: false,
            start() {
                c.started = true;
                return c;
            },
            stop() {
                c.stopped = true;
            },
            status: () => 'ready',
            metadata: () => ({ status: 'ready', eventStatus: 'ready', eventError: null }),
            snapshot: () => ({ status: 'ready', revision: 1, entities: [] }),
            observe: () => ({ cancel() {} }),
            getState: (id) => ({ entity_id: id, url: opts.url }),
            callService: () => Promise.resolve({}),
            sub(key, cb) {
                const s = { key, cb, cancelled: false };
                subs.push(s);
                return { cancel: () => (s.cancelled = true) };
            },
            subEvent(key, cb) {
                return c.sub(key, cb);
            },
        };
        made.push(c);
        return c;
    };
    return { create, made };
}

describe('HaHub', () => {
    it('reads a block as configured like the startup did, with enabled:false as off', () => {
        expect(isConfigured(undefined)).toBe(false);
        expect(isConfigured({})).toBe(false);
        expect(isConfigured(null)).toBe(true);
        expect(isConfigured({ url: 'x' })).toBe(true);
        expect(isConfigured({ url: 'x', enabled: false })).toBe(false);
        expect(isConfigured({ enabled: true })).toBe(false);
    });

    it('moves script subscriptions to a client configured later, and to its successor', () => {
        const { create, made } = fakeClientFactory();
        const secrets = memSecrets({ 'homeassistant/token': { value: 'T' } });
        const hub = new HaHub({ store: memStore(), secrets, createClient: create }).configure(undefined);
        expect(hub.status()).toBe('disabled');
        const cb = jest.fn();
        const sub = hub.sub('light.a', cb);
        expect(hub.getState('light.a')).toBeUndefined();

        hub.configure({ url: 'http://ha1', tokenSecret: 'homeassistant/token' });
        expect(made).toHaveLength(1);
        expect(made[0].started).toBe(true);
        expect(made[0].opts).toMatchObject({ url: 'http://ha1', token: 'T' });
        expect(made[0].subs.map((s) => s.key)).toEqual(['light.a']);
        expect(hub.getState('light.a').url).toBe('http://ha1');

        hub.configure({ url: 'http://ha2', tokenSecret: 'homeassistant/token' });
        expect(made[0].stopped).toBe(true);
        expect(made[1].subs.map((s) => s.key)).toEqual(['light.a']);

        sub.cancel();
        expect(made[1].subs[0].cancelled).toBe(true);
        hub.configure({ url: 'http://ha3', tokenSecret: 'homeassistant/token' });
        expect(made[2].subs).toHaveLength(0);
    });

    it('drops the cached entities when HA is switched off or another instance is configured, not on a new token', () => {
        const { create } = fakeClientFactory();
        const store = memStore();
        const secrets = memSecrets({ 'homeassistant/token': { value: 'T' } });
        const hub = new HaHub({ store, secrets, createClient: create }).configure({ url: 'http://ha1', tokenSecret: 'homeassistant/token' });
        store.set('ha::light.a', { state: 'on' });
        store.set('mqtt::x', 1);
        hub.configure({ url: 'http://ha1', tokenSecret: 'homeassistant/token' });
        expect(store.get('ha::light.a')).toBeDefined();
        hub.configure({ url: 'http://ha2', tokenSecret: 'homeassistant/token' });
        expect(store.get('ha::light.a')).toBeUndefined();
        store.set('ha::light.b', { state: 'on' });
        hub.configure({ url: 'http://ha2', tokenSecret: 'homeassistant/token', enabled: false });
        expect(store.get('ha::light.b')).toBeUndefined();
        expect(store.get('mqtt::x')).toBe(1);
        expect(hub.configured).toBe(false);
    });

    it('refuses a missing or plain token secret and says so', () => {
        const { create, made } = fakeClientFactory();
        const log = { warn: jest.fn() };
        const secrets = memSecrets({ 'homeassistant/token': { value: 'T', secret: false } });
        const hub = new HaHub({ store: memStore(), secrets, log, createClient: create }).configure({ url: 'http://ha', tokenSecret: 'homeassistant/token' });
        expect(made).toHaveLength(0);
        expect(hub.configured).toBe(true);
        expect(hub.problem).toBe('token');
        expect(hub.status()).toBe('stale');
        expect(log.warn).toHaveBeenCalled();
    });

    it('tells observers about a switch with a status and a snapshot', () => {
        const { create } = fakeClientFactory();
        const secrets = memSecrets({ 'homeassistant/token': { value: 'T' } });
        const hub = new HaHub({ store: memStore(), secrets, createClient: create });
        const seen = [];
        hub.observe((m) => seen.push(m.type));
        hub.configure({ url: 'http://ha', tokenSecret: 'homeassistant/token' });
        expect(seen).toEqual(['ha:status', 'ha:snapshot']);
    });
});

describe('ha-auth', () => {
    it('normalises a base URL', () => {
        expect(haAuth.normalizeUrl('http://ha.local:8123/')).toBe('http://ha.local:8123');
        expect(haAuth.normalizeUrl('wss://ha.example/api/websocket')).toBe('https://ha.example');
        expect(() => haAuth.normalizeUrl('ftp://x')).toThrow(/http/);
        expect(() => haAuth.normalizeUrl('http://u:p@x')).toThrow(/credentials/);
        expect(() => haAuth.normalizeUrl('nope')).toThrow(/URL/);
        expect(haAuth.wsEndpoint('https://ha.example/sub')).toBe('wss://ha.example/sub/api/websocket');
    });

    it('builds the authorize URL of HA’s login', () => {
        const u = new URL(haAuth.authorizeUrl('http://ha:8123', 'https://she.lan/', 'https://she.lan/she/ha/pair/callback', 'S'));
        expect(u.origin + u.pathname).toBe('http://ha:8123/auth/authorize');
        expect(Object.fromEntries(u.searchParams)).toEqual({ client_id: 'https://she.lan/', redirect_uri: 'https://she.lan/she/ha/pair/callback', state: 'S' });
    });

    it('exchanges the code with a form post and reports a refusal', async () => {
        const fetchImpl = jest.fn(async () => new Response(JSON.stringify({ access_token: 'A', refresh_token: 'R' }), { status: 200 }));
        const r = await haAuth.exchangeCode('http://ha:8123', 'C', 'https://she.lan/', { fetchImpl });
        expect(r.access_token).toBe('A');
        const [url, init] = fetchImpl.mock.calls[0];
        expect(url).toBe('http://ha:8123/auth/token');
        expect(Object.fromEntries(new URLSearchParams(init.body))).toEqual({ grant_type: 'authorization_code', code: 'C', client_id: 'https://she.lan/' });
        const bad = jest.fn(async () => new Response(JSON.stringify({ error: 'invalid_request' }), { status: 400 }));
        await expect(haAuth.exchangeCode('http://ha:8123', 'C', 'x', { fetchImpl: bad })).rejects.toThrow(/400 invalid_request/);
    });

    describe('over a WebSocket', () => {
        let server;
        let wss;
        let base;
        let tokens;
        let created;
        let deleted;

        beforeEach(async () => {
            tokens = [
                { id: 'old', client_name: 'she @ h (old)', type: 'long_lived_access_token' },
                { id: 'web', client_name: null, type: 'normal' },
            ];
            created = [];
            deleted = [];
            server = http.createServer();
            wss = new WebSocketServer({ server, path: '/api/websocket' });
            wss.on('connection', (ws) => {
                ws.send(JSON.stringify({ type: 'auth_required', ha_version: '2026.12.0' }));
                ws.on('message', (raw) => {
                    const m = JSON.parse(String(raw));
                    if (m.type === 'auth') {
                        ws.send(JSON.stringify(m.access_token === 'GOOD' ? { type: 'auth_ok', ha_version: '2026.12.0' } : { type: 'auth_invalid', message: 'bad' }));
                        return;
                    }
                    const reply = (result, success = true) =>
                        ws.send(JSON.stringify({ id: m.id, type: 'result', success, result, ...(success ? {} : { error: { code: 'x', message: 'nope' } }) }));
                    if (m.type === 'get_config') reply({ version: '2026.12.0', location_name: 'Home' });
                    else if (m.type === 'auth/current_user') reply({ name: 'Basti', is_admin: true });
                    else if (m.type === 'auth/refresh_tokens') reply(tokens);
                    else if (m.type === 'auth/long_lived_access_token') {
                        created.push(m);
                        reply('LLAT');
                    } else if (m.type === 'auth/delete_refresh_token') {
                        deleted.push(m.refresh_token_id);
                        reply(null);
                    } else reply(null, false);
                });
            });
            await new Promise((r) => server.listen(0, '127.0.0.1', r));
            base = `http://127.0.0.1:${server.address().port}`;
        });

        afterEach(async () => {
            for (const c of wss.clients) c.terminate();
            await new Promise((r) => wss.close(r));
            await new Promise((r) => server.close(r));
        });

        it('probes version, location and user', async () => {
            await expect(haAuth.probe(base, 'GOOD')).resolves.toEqual({ version: '2026.12.0', locationName: 'Home', user: 'Basti', isAdmin: true });
        });

        it('says when the token is refused', async () => {
            await expect(haAuth.probe(base, 'BAD')).rejects.toThrow(/refused the token/);
        });

        it('creates a long-lived token and deletes the earlier one of the same name afterwards', async () => {
            const r = await haAuth.createLongLivedToken(base, 'GOOD', { name: 'she @ h (new)', replaceName: 'she @ h (old)' });
            expect(r).toMatchObject({ token: 'LLAT', name: 'she @ h (new)', user: 'Basti', locationName: 'Home' });
            expect(created[0]).toMatchObject({ client_name: 'she @ h (new)', lifespan: 3650 });
            expect(deleted).toEqual(['old']);
        });

        it('fails on an unreachable instance', async () => {
            await expect(haAuth.probe('http://127.0.0.1:1', 'GOOD', { timeoutMs: 2000 })).rejects.toThrow();
        });
    });
});

describe('ha-find', () => {
    it('reads TXT records', () => {
        expect(haFind.txtRecords([Buffer.from('location_name=Home'), Buffer.from('version=2026.12.0'), Buffer.from('junk')])).toEqual({
            location_name: 'Home',
            version: '2026.12.0',
        });
    });

    it('collects instances from mDNS answers', async () => {
        const mdns = new EventEmitter();
        mdns.query = () =>
            setImmediate(() =>
                mdns.emit('response', {
                    answers: [{ type: 'PTR', name: haFind.SERVICE, data: 'Home._home-assistant._tcp.local' }],
                    additionals: [
                        { type: 'SRV', name: 'Home._home-assistant._tcp.local', data: { target: 'ha.local', port: 8123 } },
                        {
                            type: 'TXT',
                            name: 'Home._home-assistant._tcp.local',
                            data: [
                                Buffer.from('location_name=Zuhause'),
                                Buffer.from('internal_url=http://192.168.1.5:8123/'),
                                Buffer.from('uuid=u1'),
                                Buffer.from('version=2026.12.0'),
                            ],
                        },
                        { type: 'A', name: 'ha.local', data: '192.168.1.5' },
                    ],
                }),
            );
        mdns.destroy = jest.fn();
        const found = await haFind.browseMdns({ timeoutMs: 30, mdnsFactory: () => mdns });
        expect(found).toEqual([
            { url: 'http://192.168.1.5:8123', urls: ['http://192.168.1.5:8123', 'http://ha.local:8123'], name: 'Zuhause', version: '2026.12.0', uuid: 'u1', source: 'mdns' },
        ]);
        expect(mdns.destroy).toHaveBeenCalled();
    });

    it('probes the usual addresses when mDNS finds nothing', async () => {
        const mdns = new EventEmitter();
        mdns.query = () => {};
        mdns.destroy = () => {};
        const fetchImpl = jest.fn(async (u) => (u.startsWith('http://a') ? new Response(JSON.stringify({ name: 'Home Assistant' })) : new Response('{}', { status: 404 })));
        const found = await haFind.discover({ timeoutMs: 10, mdnsFactory: () => mdns, fetchImpl, probeUrls: ['http://a:8123', 'http://b:8123'] });
        expect(found).toEqual([{ url: 'http://a:8123', urls: ['http://a:8123'], name: null, version: null, uuid: null, source: 'probe' }]);
    });
});

describe('ha-api settings routes', () => {
    let server;
    let base;
    let dir;
    let configPath;
    let secrets;
    let hub;
    let made;
    let auth;

    beforeEach(async () => {
        dir = fs.mkdtempSync(path.join(os.tmpdir(), 'she-ha-settings-'));
        configPath = path.join(dir, 'config.json');
        fs.writeFileSync(configPath, JSON.stringify({ name: 'she', other: { keep: true } }));
        secrets = memSecrets();
        const f = fakeClientFactory();
        made = f.made;
        hub = new HaHub({ store: memStore(), secrets, createClient: f.create }).configure(undefined);
        auth = {
            ...haAuth,
            probe: jest.fn(async (url, token) => {
                if (token !== 'GOOD' && token !== 'LLAT') throw new Error('Home Assistant refused the token');
                return { version: '2026.12.0', locationName: 'Home', user: 'Basti', isAdmin: true };
            }),
            exchangeCode: jest.fn(async () => ({ access_token: 'A', refresh_token: 'R' })),
            createLongLivedToken: jest.fn(async (url, access, { name }) => ({ token: 'LLAT', name, user: 'Basti', isAdmin: true, version: '2026.12.0', locationName: 'Home' })),
            revokeToken: jest.fn(async () => {}),
            wsCommands: jest.fn(async () => ({ results: [[{ id: 'x', client_name: 'mine', type: 'long_lived_access_token' }]] })),
        };
        haApi._test.setDeps({ haAuth: auth, secrets, haFind: { discover: async () => [{ url: 'http://ha:8123', source: 'probe' }] } });
        haApi.init(hub);
        const app = express();
        app.use(express.json());
        app.locals.configPath = configPath;
        app.use('/she/ha', haApi.router);
        server = http.createServer(app);
        await new Promise((r) => server.listen(0, '127.0.0.1', r));
        base = `http://127.0.0.1:${server.address().port}/she/ha`;
    });

    afterEach(async () => {
        haApi.init(null);
        haApi._test.setDeps({});
        haApi._test.pending.clear();
        await new Promise((r) => server.close(r));
        fs.rmSync(dir, { recursive: true, force: true });
    });

    const post = (p, body) => fetch(base + p, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body || {}) });
    const config = () => JSON.parse(fs.readFileSync(configPath, 'utf8'));

    it('pairs: start gives HA’s login, finish stores the token, writes the block and connects', async () => {
        let r = await post('/pair/start', { url: 'http://ha:8123/', origin: 'https://she.lan/anything' });
        expect(r.status).toBe(200);
        const { authorizeUrl } = await r.json();
        const u = new URL(authorizeUrl);
        expect(u.searchParams.get('client_id')).toBe('https://she.lan/');
        expect(u.searchParams.get('redirect_uri')).toBe('https://she.lan/she/ha/pair/callback');
        const state = u.searchParams.get('state');

        r = await post('/pair/finish', { code: 'C', state });
        expect(r.status).toBe(200);
        expect((await r.json()).info.locationName).toBe('Home');
        expect(auth.exchangeCode).toHaveBeenCalledWith('http://ha:8123', 'C', 'https://she.lan/');
        expect(auth.revokeToken).toHaveBeenCalledWith('http://ha:8123', 'R');
        expect(secrets.get('homeassistant/token')).toBe('LLAT');
        const block = config().homeAssistant;
        expect(block).toMatchObject({ url: 'http://ha:8123', tokenSecret: 'homeassistant/token' });
        expect(block.tokenName).toMatch(/^she @ /);
        expect(config().other).toEqual({ keep: true });
        expect(hub.configured).toBe(true);
        expect(made.at(-1).opts.token).toBe('LLAT');

        // the state is used up
        r = await post('/pair/finish', { code: 'C', state });
        expect(r.status).toBe(400);
    });

    it('refuses to pair while Secrets is locked', async () => {
        haApi._test.setDeps({ haAuth: auth, secrets: { ...secrets, status: () => ({ status: 'locked' }) } });
        const r = await post('/pair/start', { url: 'http://ha:8123', origin: 'https://she.lan' });
        expect(r.status).toBe(409);
    });

    it('serves the callback page without doing anything by itself', async () => {
        const r = await fetch(base + '/pair/callback?code=C&state=S');
        expect(r.status).toBe(200);
        expect(r.headers.get('content-type')).toMatch(/html/);
        expect(await r.text()).toContain('/she/ha/pair/finish');
        expect(auth.exchangeCode).not.toHaveBeenCalled();
    });

    it('connects with a pasted token only after HA accepted it', async () => {
        let r = await post('/settings', { url: 'http://ha:8123', token: 'BAD' });
        expect(r.status).toBe(400);
        expect(config().homeAssistant).toBeUndefined();
        r = await post('/settings', { url: 'http://ha:8123', token: 'GOOD' });
        expect(r.status).toBe(200);
        expect(secrets.get('homeassistant/token')).toBe('GOOD');
        expect(config().homeAssistant).toEqual({ url: 'http://ha:8123', tokenSecret: 'homeassistant/token' });
        expect(hub.configured).toBe(true);
    });

    it('switches off and on, and disconnects with the token deleted in HA and in Secrets', async () => {
        secrets.set('homeassistant', 'token', 'LLAT', { secret: true });
        fs.writeFileSync(configPath, JSON.stringify({ homeAssistant: { url: 'http://ha:8123', tokenSecret: 'homeassistant/token', tokenName: 'mine' } }));
        hub.configure(config().homeAssistant);
        let r = await post('/enable', { enabled: false });
        expect(r.status).toBe(200);
        expect(config().homeAssistant.enabled).toBe(false);
        expect(hub.configured).toBe(false);
        let s = await (await fetch(base + '/settings')).json();
        expect(s).toMatchObject({ url: 'http://ha:8123', enabled: false, tokenStored: true, configured: false });
        await post('/enable', { enabled: true });
        expect(config().homeAssistant.enabled).toBeUndefined();
        expect(hub.configured).toBe(true);

        r = await post('/disconnect', { removeToken: true });
        expect(await r.json()).toEqual({ ok: true, revoked: true });
        expect(auth.wsCommands).toHaveBeenLastCalledWith('http://ha:8123', 'LLAT', [{ type: 'auth/delete_refresh_token', refresh_token_id: 'x' }], { timeoutMs: 5000 });
        expect(secrets.has('homeassistant/token')).toBe(false);
        expect(config().homeAssistant).toBeUndefined();
        expect(hub.configured).toBe(false);
        s = await (await fetch(base + '/settings')).json();
        expect(s).toMatchObject({ url: '', tokenStored: false, status: 'disabled' });
    });

    it('counts the token as deleted when HA drops the connection that used it and then refuses it', async () => {
        secrets.set('homeassistant', 'token', 'LLAT', { secret: true });
        fs.writeFileSync(configPath, JSON.stringify({ homeAssistant: { url: 'http://ha:8123', tokenSecret: 'homeassistant/token', tokenName: 'mine' } }));
        auth.wsCommands
            .mockImplementationOnce(async () => ({ results: [[{ id: 'x', client_name: 'mine', type: 'long_lived_access_token' }]] }))
            .mockImplementationOnce(async () => {
                throw new Error('Home Assistant closed the connection');
            })
            .mockImplementationOnce(async () => {
                throw Object.assign(new Error('Home Assistant refused the token'), { code: 'auth_invalid' });
            });
        const r = await post('/disconnect', { removeToken: true });
        expect(await r.json()).toEqual({ ok: true, revoked: true });
        expect(auth.wsCommands).toHaveBeenLastCalledWith('http://ha:8123', 'LLAT', [], { timeoutMs: 5000 });
        expect(secrets.has('homeassistant/token')).toBe(false);
    });

    it('does not count the token as deleted when it still works after the connection dropped', async () => {
        secrets.set('homeassistant', 'token', 'LLAT', { secret: true });
        fs.writeFileSync(configPath, JSON.stringify({ homeAssistant: { url: 'http://ha:8123', tokenSecret: 'homeassistant/token', tokenName: 'mine' } }));
        auth.wsCommands
            .mockImplementationOnce(async () => ({ results: [[{ id: 'x', client_name: 'mine', type: 'long_lived_access_token' }]] }))
            .mockImplementationOnce(async () => {
                throw new Error('Home Assistant closed the connection');
            })
            .mockImplementationOnce(async () => ({ results: [] }));
        const r = await post('/disconnect', { removeToken: true });
        expect(await r.json()).toEqual({ ok: true, revoked: false });
    });

    it('lists what discovery found', async () => {
        const r = await (await fetch(base + '/discover')).json();
        expect(r.instances).toEqual([{ url: 'http://ha:8123', source: 'probe' }]);
    });
});
