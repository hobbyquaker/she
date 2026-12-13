'use strict';

/**
 * Home Assistant pairing and probing, for the settings page.
 *
 * Pairing uses HA's own login (its IndieAuth-style OAuth flow: the client id is the URL of the she web UI, the
 * redirect goes back to the same origin, so nothing has to be registered in HA). The short-lived access token from
 * the code exchange creates a long-lived access token over the WebSocket API; the login's refresh token is revoked
 * afterwards, so HA lists only the long-lived token.
 *
 * Nothing here logs: URLs, codes and tokens never reach a log line.
 */

const WebSocket = require('ws');

const TIMEOUT_MS = 10000;

/** the base URL of an HA instance: http(s), no credentials, query or fragment, no trailing slash */
function normalizeUrl(raw) {
    let u;
    try {
        u = new URL(String(raw || '').trim());
    } catch {
        throw new Error('not a URL');
    }
    if (u.protocol === 'ws:') u.protocol = 'http:';
    if (u.protocol === 'wss:') u.protocol = 'https:';
    if (!['http:', 'https:'].includes(u.protocol)) throw new Error('the URL must start with http:// or https://');
    if (u.username || u.password || u.search || u.hash) throw new Error('the URL must not carry credentials, a query or a fragment');
    const path = u.pathname.replace(/\/api\/websocket\/?$/, '').replace(/\/+$/, '');
    return u.origin + path;
}

function wsEndpoint(base) {
    const u = new URL(normalizeUrl(base));
    u.protocol = u.protocol === 'https:' ? 'wss:' : 'ws:';
    u.pathname = u.pathname.replace(/\/$/, '') + '/api/websocket';
    return u.href;
}

/**
 * Open the WebSocket API, authenticate, run the commands one after another and close.
 * @param {string} base
 * @param {string} token  — an access token (short-lived or long-lived)
 * @param {Array<object>} commands  — messages without id
 * @returns {Promise<{ haVersion: string|null, results: Array<any> }>} the result of every command
 */
function wsCommands(base, token, commands, { timeoutMs = TIMEOUT_MS, WebSocketImpl = WebSocket } = {}) {
    return new Promise((resolve, reject) => {
        let socket;
        try {
            socket = new WebSocketImpl(wsEndpoint(base), { handshakeTimeout: timeoutMs });
        } catch (e) {
            reject(e);
            return;
        }
        let done = false;
        let haVersion = null;
        const results = [];
        let next = 0;
        const finish = (err, value) => {
            if (done) return;
            done = true;
            clearTimeout(timer);
            try {
                socket.terminate();
            } catch {
                /* already closed */
            }
            if (err) reject(err);
            else resolve(value);
        };
        const timer = setTimeout(() => finish(new Error('Home Assistant did not answer in time')), timeoutMs);
        const sendNext = () => {
            if (next >= commands.length) return finish(null, { haVersion, results });
            socket.send(JSON.stringify({ id: next + 1, ...commands[next] }));
        };
        socket.on('error', (e) => finish(new Error(e?.code === 'ECONNREFUSED' ? 'connection refused' : e?.message || 'connection failed')));
        socket.on('close', () => finish(new Error('Home Assistant closed the connection')));
        socket.on('message', (data) => {
            let msg;
            try {
                msg = JSON.parse(String(data));
            } catch {
                return;
            }
            if (msg.type === 'auth_required') {
                haVersion = msg.ha_version || null;
                socket.send(JSON.stringify({ type: 'auth', access_token: token }));
            } else if (msg.type === 'auth_invalid') {
                finish(Object.assign(new Error('Home Assistant refused the token'), { code: 'auth_invalid' }));
            } else if (msg.type === 'auth_ok') {
                haVersion = msg.ha_version || haVersion;
                sendNext();
            } else if (msg.type === 'result' && msg.id === next + 1) {
                if (!msg.success) {
                    finish(Object.assign(new Error(msg.error?.message || 'command failed'), { code: msg.error?.code || 'failed' }));
                    return;
                }
                results.push(msg.result);
                next++;
                sendNext();
            }
        });
    });
}

/**
 * What an instance and a token are: version, location name, the user the token belongs to.
 * @returns {Promise<{ version: string|null, locationName: string|null, user: string|null, isAdmin: boolean }>}
 */
async function probe(base, token, opts) {
    const { haVersion, results } = await wsCommands(base, token, [{ type: 'get_config' }, { type: 'auth/current_user' }], opts);
    const [cfg, user] = results;
    return { version: cfg?.version || haVersion, locationName: cfg?.location_name || null, user: user?.name || null, isAdmin: !!user?.is_admin };
}

/** the authorize URL of HA's login for a client (the she web UI's origin) */
function authorizeUrl(base, clientId, redirectUri, state) {
    const u = new URL(normalizeUrl(base) + '/auth/authorize');
    u.searchParams.set('client_id', clientId);
    u.searchParams.set('redirect_uri', redirectUri);
    u.searchParams.set('state', state);
    return u.href;
}

/** exchange the login's code for tokens: { access_token, refresh_token, expires_in } */
async function exchangeCode(base, code, clientId, { fetchImpl = fetch, timeoutMs = TIMEOUT_MS } = {}) {
    const body = new URLSearchParams({ grant_type: 'authorization_code', code: String(code), client_id: clientId });
    const res = await fetchImpl(normalizeUrl(base) + '/auth/token', {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: body.toString(),
        signal: AbortSignal.timeout(timeoutMs),
    });
    let json = null;
    try {
        json = await res.json();
    } catch {
        /* not JSON */
    }
    if (!res.ok || !json?.access_token) {
        throw new Error(`Home Assistant refused the login code (${res.status}${json?.error ? ' ' + json.error : ''})`);
    }
    return json;
}

/** revoke a refresh token (the login's); failures are ignored, the long-lived token works either way */
async function revokeToken(base, token, { fetchImpl = fetch, timeoutMs = TIMEOUT_MS } = {}) {
    try {
        await fetchImpl(normalizeUrl(base) + '/auth/revoke', {
            method: 'POST',
            headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
            body: new URLSearchParams({ token }).toString(),
            signal: AbortSignal.timeout(timeoutMs),
        });
    } catch {
        /* ignored */
    }
}

/**
 * Create a long-lived access token with a short-lived one, and delete an earlier she token of the same user by its
 * name (a re-pairing replaces it instead of piling up tokens in the HA profile).
 * @returns {Promise<{ token: string, name: string, user: string|null, version: string|null, locationName: string|null, isAdmin: boolean }>}
 */
async function createLongLivedToken(base, accessToken, { name, replaceName, lifespanDays = 3650, ...opts } = {}) {
    const commands = [{ type: 'get_config' }, { type: 'auth/current_user' }, { type: 'auth/refresh_tokens' }];
    const { haVersion, results } = await wsCommands(base, accessToken, commands, opts);
    const [cfg, user, tokens] = results;
    const stale = replaceName && Array.isArray(tokens) ? tokens.filter((t) => t && t.client_name === replaceName && t.type === 'long_lived_access_token') : [];
    const second = await wsCommands(base, accessToken, [{ type: 'auth/long_lived_access_token', client_name: name, lifespan: lifespanDays }], opts);
    const token = second.results[0];
    if (typeof token !== 'string' || !token) throw new Error('Home Assistant did not create a token');
    // the earlier token goes only once the new one exists; a failure leaves it in the profile, nothing worse
    if (stale.length) {
        await wsCommands(
            base,
            accessToken,
            stale.map((t) => ({ type: 'auth/delete_refresh_token', refresh_token_id: t.id })),
            opts,
        ).catch(() => {});
    }
    return { token, name, user: user?.name || null, isAdmin: !!user?.is_admin, version: cfg?.version || haVersion, locationName: cfg?.location_name || null };
}

module.exports = { normalizeUrl, wsEndpoint, wsCommands, probe, authorizeUrl, exchangeCode, revokeToken, createLongLivedToken };
