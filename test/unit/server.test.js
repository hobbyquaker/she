'use strict';

const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const bcrypt = require('bcryptjs');

// Pre-compute once — 1 round is enough for test speed
const TEST_HASH = bcrypt.hashSync('secret', 1);

function httpGet(port, urlPath, headers = {}) {
    return new Promise((resolve, reject) => {
        const req = http.get({ host: '127.0.0.1', port, path: urlPath, headers }, (res) => {
            let data = '';
            res.on('data', (c) => (data += c));
            res.on('end', () => {
                let body = null;
                try {
                    body = JSON.parse(data);
                } catch {
                    /* not JSON — tests that care pass a JSON route */
                }
                resolve({ status: res.statusCode, body });
            });
        });
        req.on('error', reject);
    });
}

function httpPost(port, urlPath, body, headers = {}) {
    return new Promise((resolve, reject) => {
        const bodyStr = JSON.stringify(body);
        const options = {
            host: '127.0.0.1',
            port,
            path: urlPath,
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                'Content-Length': Buffer.byteLength(bodyStr),
                ...headers,
            },
        };
        const req = http.request(options, (res) => {
            const cookies = res.headers['set-cookie'] || [];
            let data = '';
            res.on('data', (c) => (data += c));
            res.on('end', () => resolve({ status: res.statusCode, cookies }));
        });
        req.on('error', reject);
        req.write(bodyStr);
        req.end();
    });
}

describe('web server registry', () => {
    let registerRoute, unregisterRoutesByScript;

    // Use a fresh module (and fresh registry Map) for every test
    beforeEach(() => {
        jest.resetModules();
        ({ registerRoute, unregisterRoutesByScript } = require('../../src/web/server'));
    });

    test('registers a new route without error', () => {
        expect(() => registerRoute('get', '/api/s/foo', () => {})).not.toThrow();
    });

    test('throws on duplicate method+path', () => {
        registerRoute('get', '/api/s/dup', () => {});
        expect(() => registerRoute('get', '/api/s/dup', () => {})).toThrow('Route already registered: GET /api/s/dup');
    });

    test('allows same path with a different HTTP method', () => {
        registerRoute('get', '/api/s/shared', () => {});
        expect(() => registerRoute('post', '/api/s/shared', () => {})).not.toThrow();
    });

    test('allows different paths to coexist', () => {
        registerRoute('get', '/api/s/a', () => {});
        expect(() => registerRoute('get', '/api/s/b', () => {})).not.toThrow();
    });

    test('unregisterRoutesByScript allows re-registration after unload', () => {
        registerRoute('get', '/api/myscript/foo', () => {});
        registerRoute('post', '/api/myscript/bar', () => {});
        expect(() => registerRoute('get', '/api/myscript/foo', () => {})).toThrow('Route already registered');

        unregisterRoutesByScript('myscript');

        expect(() => registerRoute('get', '/api/myscript/foo', () => {})).not.toThrow();
        expect(() => registerRoute('post', '/api/myscript/bar', () => {})).not.toThrow();
    });

    test('unregisterRoutesByScript does not affect other scripts', () => {
        registerRoute('get', '/api/scriptA/foo', () => {});
        registerRoute('get', '/api/scriptB/foo', () => {});

        unregisterRoutesByScript('scriptA');

        // scriptB's route should still be registered
        expect(() => registerRoute('get', '/api/scriptB/foo', () => {})).toThrow('Route already registered');
        // scriptA's route can be re-registered
        expect(() => registerRoute('get', '/api/scriptA/foo', () => {})).not.toThrow();
    });
});

describe('password authentication', () => {
    let startServer, stopServer, serverPort;

    beforeEach(() => {
        jest.resetModules();
        ({ startServer, stopServer } = require('../../src/web/server'));
    });

    afterEach(() => stopServer());

    test('passes /she/* requests when no auth is configured', async () => {
        serverPort = await startServer(0);
        const res = await httpGet(serverPort, '/she/config');
        expect(res.status).not.toBe(401);
    });

    test('rejects /she/* request with no session cookie when password auth is set', async () => {
        serverPort = await startServer(0, { auth: 'password', password: TEST_HASH });
        const res = await httpGet(serverPort, '/she/config');
        expect(res.status).toBe(401);
    });

    test('protects HA metadata and state with the same session authentication', async () => {
        serverPort = await startServer(0, { auth: 'password', password: TEST_HASH });
        for (const route of ['/she/ha/status', '/she/ha/state']) {
            expect((await httpGet(serverPort, route)).status).toBe(401);
        }
        const login = await httpPost(serverPort, '/she/auth/login', { password: 'secret' });
        const cookie = login.cookies.find((value) => value.startsWith('she_session=')).split(';')[0];
        expect(await httpGet(serverPort, '/she/ha/status', { cookie })).toEqual({
            status: 200,
            body: { configured: false, status: 'disabled', eventStatus: 'disabled', eventError: null },
        });
        expect((await httpGet(serverPort, '/she/ha/state', { cookie })).body).toMatchObject({ configured: false, entities: [], revision: 0 });
    });

    test('rejects /she/* request with wrong session cookie when password auth is set', async () => {
        serverPort = await startServer(0, { auth: 'password', password: TEST_HASH });
        const res = await httpGet(serverPort, '/she/config', { cookie: 'she_session=' + 'a'.repeat(64) });
        expect(res.status).toBe(401);
    });

    test('accepts /she/* request with valid session cookie after login', async () => {
        serverPort = await startServer(0, { auth: 'password', password: TEST_HASH });
        const loginRes = await httpPost(serverPort, '/she/auth/login', { password: 'secret' });
        expect(loginRes.status).toBe(200);
        const sessionCookie = loginRes.cookies.find((c) => c.startsWith('she_session='));
        const cookieHeader = sessionCookie.split(';')[0];
        const res = await httpGet(serverPort, '/she/config', { cookie: cookieHeader });
        expect(res.status).not.toBe(401);
    });

    test('/api/* requests are not protected by password auth', async () => {
        serverPort = await startServer(0, { auth: 'password', password: TEST_HASH });
        const res = await httpGet(serverPort, '/api/anything');
        expect(res.status).not.toBe(401);
    });
});

// The whole login flow against the real server: the route order (public auth routes before the
// middleware, the scripts router behind it) is what protects the scripts, and only the assembled
// app can show that.
describe('password mode end to end', () => {
    let startServer, stopServer, port, scriptDir;

    beforeEach(async () => {
        jest.resetModules();
        ({ startServer, stopServer } = require('../../src/web/server'));
        scriptDir = fs.mkdtempSync(path.join(os.tmpdir(), 'she-server-'));
        fs.writeFileSync(path.join(scriptDir, 'hello.js'), "log.info('hello');\n");
        port = await startServer(0, { auth: 'password', password: TEST_HASH, scriptDir, bindAddress: '127.0.0.1' });
    });

    afterEach(async () => {
        await stopServer();
        fs.rmSync(scriptDir, { recursive: true, force: true });
    });

    const sessionCookie = (res) => (res.cookies.find((c) => c.startsWith('she_session=')) || '').split(';')[0];

    test('/she/scripts answers 401 without a cookie and does not list anything', async () => {
        const res = await httpGet(port, '/she/scripts');
        expect(res.status).toBe(401);
        expect(res.body).toEqual({ error: 'Unauthorized' });
    });

    test('/she/scripts answers 401 with a cookie nobody was given', async () => {
        const res = await httpGet(port, '/she/scripts', { cookie: 'she_session=' + 'b'.repeat(64) });
        expect(res.status).toBe(401);
    });

    test('a wrong password is answered with 401 and no cookie', async () => {
        const res = await httpPost(port, '/she/auth/login', { password: 'not-the-secret' });
        expect(res.status).toBe(401);
        expect(res.cookies).toEqual([]);
    });

    test('the right password sets a cookie that opens /she/scripts', async () => {
        const loginRes = await httpPost(port, '/she/auth/login', { password: 'secret' });
        expect(loginRes.status).toBe(200);
        const cookie = sessionCookie(loginRes);
        expect(cookie).toMatch(/^she_session=[a-f0-9]{64}$/);

        const res = await httpGet(port, '/she/scripts', { cookie });
        expect(res.status).toBe(200);
        expect(res.body.map((f) => f.path)).toEqual(['hello.js']);
    });

    test('logout ends the session on the server, not only in the browser', async () => {
        const cookie = sessionCookie(await httpPost(port, '/she/auth/login', { password: 'secret' }));
        expect((await httpGet(port, '/she/scripts', { cookie })).status).toBe(200);

        expect((await httpPost(port, '/she/auth/logout', {}, { cookie })).status).toBe(200);
        expect((await httpGet(port, '/she/scripts', { cookie })).status).toBe(401);
    });

    test('/she/auth/mode is public and names the mode', async () => {
        const res = await httpGet(port, '/she/auth/mode');
        expect(res.status).toBe(200);
        expect(res.body).toEqual({ mode: 'password' });
    });

    test('a login survives a restart of the server when it is given a session file', async () => {
        // next to the scripts only so that afterEach removes it; the daemon keeps it in its data directory
        const sessionFile = path.join(scriptDir, '.data', 'sessions.json');
        const options = { auth: 'password', password: TEST_HASH, scriptDir, sessionFile, bindAddress: '127.0.0.1' };
        await stopServer();
        port = await startServer(0, options);
        const cookie = sessionCookie(await httpPost(port, '/she/auth/login', { password: 'secret' }));
        await stopServer();

        // a new process: nothing in memory, only the file
        jest.resetModules();
        ({ startServer, stopServer } = require('../../src/web/server'));
        port = await startServer(0, options);
        expect((await httpGet(port, '/she/scripts', { cookie })).status).toBe(200);
    });
});

test.each(['none', 'proxy'])('/she/auth/mode is public in %s mode', async (mode) => {
    jest.resetModules();
    const { startServer, stopServer } = require('../../src/web/server');
    try {
        const port = await startServer(0, { auth: mode, bindAddress: '127.0.0.1' });
        const res = await httpGet(port, '/she/auth/mode');
        expect(res.status).toBe(200);
        expect(res.body).toEqual({ mode });
    } finally {
        await stopServer();
    }
});

describe('health endpoint (A1)', () => {
    let startServer, stopServer, setHealthProvider, serverPort;

    beforeEach(() => {
        jest.resetModules();
        ({ startServer, stopServer, setHealthProvider } = require('../../src/web/server'));
    });

    afterEach(() => stopServer());

    const health = (over = {}) => ({ started: true, mqttConfigured: true, mqttConnected: true, scripts: 3, safeMode: false, ...over });

    test('200 and status ok when started and the broker is connected', async () => {
        setHealthProvider(() => health());
        serverPort = await startServer(0);
        const res = await httpGet(serverPort, '/she/health');
        expect(res.status).toBe(200);
        expect(res.body).toMatchObject({ status: 'ok', started: true, mqtt: 'connected', scripts: 3 });
        expect(res.body.safeMode).toBeUndefined();
    });

    test('200 when no broker is configured at all', async () => {
        setHealthProvider(() => health({ mqttConfigured: false, mqttConnected: false }));
        serverPort = await startServer(0);
        const res = await httpGet(serverPort, '/she/health');
        expect(res.status).toBe(200);
        expect(res.body.mqtt).toBe('disabled');
    });

    test('503 while a configured broker is disconnected', async () => {
        setHealthProvider(() => health({ mqttConnected: false }));
        serverPort = await startServer(0);
        const res = await httpGet(serverPort, '/she/health');
        expect(res.status).toBe(503);
        expect(res.body).toMatchObject({ status: 'degraded', mqtt: 'disconnected' });
    });

    test('503 while the daemon is still waiting to start scripts', async () => {
        setHealthProvider(() => health({ started: false }));
        serverPort = await startServer(0);
        const res = await httpGet(serverPort, '/she/health');
        expect(res.status).toBe(503);
        expect(res.body.started).toBe(false);
    });

    test('503 when no provider is registered (daemon not wired up)', async () => {
        serverPort = await startServer(0);
        const res = await httpGet(serverPort, '/she/health');
        expect(res.status).toBe(503);
        expect(res.body.mqtt).toBe('unknown');
    });

    test('safe mode stays healthy but is reported', async () => {
        setHealthProvider(() => health({ safeMode: true, scripts: 0 }));
        serverPort = await startServer(0);
        const res = await httpGet(serverPort, '/she/health');
        expect(res.status).toBe(200);
        expect(res.body.safeMode).toBe(true);
    });

    test('reachable without a session in password mode, and hides the version there', async () => {
        setHealthProvider(() => health());
        serverPort = await startServer(0, { auth: 'password', password: TEST_HASH });
        const res = await httpGet(serverPort, '/she/health');
        expect(res.status).toBe(200);
        expect(res.body.version).toBeUndefined();
    });

    test('includes the version when the caller is authenticated', async () => {
        setHealthProvider(() => health());
        serverPort = await startServer(0);
        const res = await httpGet(serverPort, '/she/health');
        expect(res.body.version).toBe(require('../../package.json').version);
    });
});
