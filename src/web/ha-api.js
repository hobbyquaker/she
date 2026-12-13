'use strict';

const crypto = require('crypto');
const express = require('express');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { onClientMessage, onClientClose, sendWs } = require('./log-ws');
const { getConfigPath } = require('../lib/storage');
const secrets = require('../lib/secrets');
const haAuth = require('../lib/ha-auth');
const haFind = require('../lib/ha-find');

const router = express.Router();
let _hub = null;
let _observer;
const _subscribers = new Set();

const TOKEN_GROUP = 'homeassistant';
const TOKEN_FIELD = 'token';
const DEFAULT_TOKEN_SECRET = `${TOKEN_GROUP}/${TOKEN_FIELD}`;
const PAIR_TTL_MS = 10 * 60 * 1000;

// the services this module calls; replaced by the tests
let _deps = { haAuth, haFind, secrets };

function metadata() {
    const configured = !!_hub?.configured;
    return {
        configured,
        ...(_hub?.metadata() ?? { status: configured ? 'stale' : 'disabled', eventStatus: configured ? 'stale' : 'disabled', eventError: null }),
    };
}

function snapshot() {
    return { ...(_hub?.snapshot() ?? { revision: 0, entities: [] }), ...metadata() };
}

/** @param {import('../lib/ha-hub').HaHub|null} hub */
function init(hub) {
    _observer?.cancel();
    _hub = hub;
    _observer = hub?.observe((message) => {
        for (const ws of _subscribers) {
            sendWs(ws, { ...message, configured: !!_hub?.configured });
        }
    });
}

onClientMessage('ha:subscribe', (ws) => {
    if (_subscribers.has(ws)) {
        return;
    }

    _subscribers.add(ws);
    sendWs(ws, { type: 'ha:snapshot', ...snapshot() });
});
onClientMessage('ha:unsubscribe', (ws) => _subscribers.delete(ws));
onClientClose((ws) => _subscribers.delete(ws));
router.get('/status', (_req, res) => res.json(metadata()));
router.get('/state', (_req, res) => res.json(snapshot()));

// ---------------------------------------------------------------------------
// Settings: discovery, pairing, a token by hand, disconnecting — applied without a restart
// ---------------------------------------------------------------------------

function configPathOf(req) {
    return req.app.locals.configPath || getConfigPath();
}

function readConfig(file) {
    try {
        const c = JSON.parse(fs.readFileSync(file, 'utf8'));
        return c && typeof c === 'object' && !Array.isArray(c) ? c : {};
    } catch {
        return {};
    }
}

/** write the `homeAssistant` block (only it: the rest of the file stays as it is on disk) and apply it */
function writeBlock(req, block) {
    const file = configPathOf(req);
    const config = readConfig(file);
    if (block === undefined) delete config.homeAssistant;
    else config.homeAssistant = block;
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify(config, null, 2), 'utf8');
    _hub?.configure(block);
    _info = null;
}

function currentBlock(req) {
    const b = readConfig(configPathOf(req)).homeAssistant;
    return b && typeof b === 'object' && !Array.isArray(b) ? b : {};
}

function splitSecret(ref) {
    const [group, field] = String(ref || '').split('/');
    return group && field ? { group, field } : null;
}

function secretsWritable() {
    const st = _deps.secrets.status().status;
    return st !== 'locked' && st !== 'error';
}

function lockedError(res) {
    return res.status(409).json({ error: 'Secrets is locked: the token cannot be stored. Make the key available and restart she, then pair again.' });
}

// what the instance said about itself and the token's user, for the page; asked at most once a minute
let _info = null; // { at, url, value }
async function instanceInfo(block) {
    if (!block.url || !_hub?.configured || _hub.status() !== 'ready') return null;
    if (_info && _info.url === block.url && Date.now() - _info.at < 60000) return _info.value;
    const token = _deps.secrets.get(block.tokenSecret);
    if (!token) return null;
    let value = null;
    try {
        value = await _deps.haAuth.probe(block.url, token, { timeoutMs: 5000 });
    } catch {
        value = null;
    }
    _info = { at: Date.now(), url: block.url, value };
    return value;
}

// GET /she/ha/settings — the block, what is stored, the connection
router.get('/settings', async (req, res) => {
    const block = currentBlock(req);
    const ref = block.tokenSecret || DEFAULT_TOKEN_SECRET;
    const s = splitSecret(ref);
    const field = _deps.secrets
        .list()
        .find((g) => g.name === s?.group)
        ?.fields.find((f) => f.name === s?.field);
    res.json({
        url: block.url || '',
        tokenSecret: ref,
        enabled: block.enabled !== false && !!block.url,
        tokenName: block.tokenName || null,
        pairedAt: block.pairedAt || null,
        tokenStored: !!field,
        tokenChanged: field?.changed || null,
        tokenPlain: !!field && !field.secret,
        secrets: _deps.secrets.status().status,
        problem: _hub?.problem || null,
        info: await instanceInfo(block),
        ...metadata(),
    });
});

// GET /she/ha/discover — instances that announce themselves (mDNS) or answer at the usual addresses
router.get('/discover', async (_req, res) => {
    try {
        res.json({ instances: await _deps.haFind.discover() });
    } catch (e) {
        res.json({ instances: [], error: e.message });
    }
});

// POST /she/ha/test — { url, token? }: reach the instance with the given token, or the stored one
router.post('/test', async (req, res) => {
    let url;
    try {
        url = _deps.haAuth.normalizeUrl(req.body?.url);
    } catch (e) {
        return res.status(400).json({ error: e.message });
    }
    const token = typeof req.body?.token === 'string' && req.body.token.trim() ? req.body.token.trim() : _deps.secrets.get(currentBlock(req).tokenSecret || DEFAULT_TOKEN_SECRET);
    if (!token) return res.status(400).json({ error: 'no token: pair with Home Assistant or paste a long-lived access token' });
    try {
        res.json({ ok: true, ...(await _deps.haAuth.probe(url, token)) });
    } catch (e) {
        res.json({ ok: false, error: e.message });
    }
});

// POST /she/ha/settings — { url, token? }: connect with a pasted long-lived token (checked first), or with the stored one
router.post('/settings', async (req, res) => {
    let url;
    try {
        url = _deps.haAuth.normalizeUrl(req.body?.url);
    } catch (e) {
        return res.status(400).json({ error: e.message });
    }
    const block = currentBlock(req);
    const ref = block.tokenSecret || DEFAULT_TOKEN_SECRET;
    const pasted = typeof req.body?.token === 'string' ? req.body.token.trim() : '';
    const token = pasted || _deps.secrets.get(ref);
    if (!token) return res.status(400).json({ error: 'no token: pair with Home Assistant or paste a long-lived access token' });
    let info;
    try {
        info = await _deps.haAuth.probe(url, token);
    } catch (e) {
        return res.status(400).json({ error: `Home Assistant could not be reached with this token: ${e.message}` });
    }
    const next = { ...block, url, tokenSecret: ref };
    delete next.enabled;
    if (pasted) {
        if (!secretsWritable()) return lockedError(res);
        const s = splitSecret(ref);
        try {
            _deps.secrets.set(s.group, s.field, pasted, { secret: true });
        } catch (e) {
            return res.status(400).json({ error: e.message });
        }
        delete next.tokenName; // a pasted token is not one she created
        delete next.pairedAt;
    }
    writeBlock(req, next);
    res.json({ ok: true, info });
});

// POST /she/ha/enable — { enabled }: switch the connection off and on, keeping URL and token
router.post('/enable', (req, res) => {
    const block = currentBlock(req);
    if (!block.url) return res.status(400).json({ error: 'not configured' });
    const next = { ...block };
    if (req.body?.enabled === false) next.enabled = false;
    else delete next.enabled;
    writeBlock(req, next);
    res.json({ ok: true, ...metadata() });
});

// POST /she/ha/disconnect — { removeToken? }: forget the connection; with removeToken the token goes from Secrets,
// and a token she created is deleted in Home Assistant too
router.post('/disconnect', async (req, res) => {
    const block = currentBlock(req);
    const ref = block.tokenSecret || DEFAULT_TOKEN_SECRET;
    let revoked = false;
    if (req.body?.removeToken) {
        if (!secretsWritable()) return lockedError(res);
        const token = _deps.secrets.get(ref);
        if (token && block.url && block.tokenName) {
            revoked = await deleteOwnToken(block.url, token, block.tokenName);
        }
        const s = splitSecret(ref);
        if (s && _deps.secrets.has(ref)) _deps.secrets.remove(s.group, s.field);
    }
    writeBlock(req, undefined);
    res.json({ ok: true, revoked });
});

/** delete she's own long-lived token in HA, with the token itself; false when HA did not */
async function deleteOwnToken(url, token, name) {
    let own;
    try {
        const { results } = await _deps.haAuth.wsCommands(url, token, [{ type: 'auth/refresh_tokens' }], { timeoutMs: 5000 });
        own = (results[0] || []).filter((t) => t && t.client_name === name && t.type === 'long_lived_access_token');
        if (!own.length) return false;
    } catch {
        return false;
    }
    try {
        await _deps.haAuth.wsCommands(
            url,
            token,
            own.map((t) => ({ type: 'auth/delete_refresh_token', refresh_token_id: t.id })),
            { timeoutMs: 5000 },
        );
        return true;
    } catch {
        // HA closes the connection as soon as the token it runs on is deleted, before it sends the result:
        // whether the token is gone shows only in a new connection, which HA then refuses
        try {
            await _deps.haAuth.wsCommands(url, token, [], { timeoutMs: 5000 });
            return false;
        } catch (e) {
            return e?.code === 'auth_invalid';
        }
    }
}

// --- pairing through Home Assistant's login ---

const _pending = new Map(); // state → { url, clientId, created }

function prunePending() {
    const now = Date.now();
    for (const [k, v] of _pending) if (now - v.created > PAIR_TTL_MS) _pending.delete(k);
}

/** the origin the browser shows she under: the client id HA's login is asked for */
function parseOrigin(raw) {
    try {
        const u = new URL(String(raw || ''));
        if (!['http:', 'https:'].includes(u.protocol)) return null;
        return u.origin;
    } catch {
        return null;
    }
}

// POST /she/ha/pair/start — { url, origin }: where to send the browser for the login
router.post('/pair/start', (req, res) => {
    let url;
    try {
        url = _deps.haAuth.normalizeUrl(req.body?.url);
    } catch (e) {
        return res.status(400).json({ error: e.message });
    }
    const origin = parseOrigin(req.body?.origin);
    if (!origin) return res.status(400).json({ error: 'origin required' });
    if (!secretsWritable()) return lockedError(res);
    prunePending();
    const state = crypto.randomBytes(24).toString('base64url');
    const clientId = origin + '/';
    const redirectUri = origin + '/she/ha/pair/callback';
    _pending.set(state, { url, clientId, created: Date.now() });
    res.json({ authorizeUrl: _deps.haAuth.authorizeUrl(url, clientId, redirectUri, state) });
});

// GET /she/ha/pair/callback — public (HA's redirect comes without she's SameSite=Strict session cookie): a page
// that hands code and state to /pair/finish from she's own origin, where the cookie is sent again. It does nothing
// by itself.
const CALLBACK_PAGE = `<!doctype html>
<html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>she — Home Assistant</title>
<style>body{font:15px system-ui,sans-serif;background:#1e1e1e;color:#ddd;display:flex;align-items:center;justify-content:center;height:100vh;margin:0}main{max-width:28rem;padding:2rem;text-align:center}.err{color:#f48771}.ok{color:#89d185}</style>
</head><body><main><p id="m">Connecting she to Home Assistant…</p></main>
<script>
(async () => {
    const m = document.getElementById('m');
    const q = new URLSearchParams(location.search);
    const done = (ok, text) => {
        m.className = ok ? 'ok' : 'err';
        m.textContent = text;
        try { window.opener && window.opener.postMessage({ type: 'she-ha-paired', ok, text }, location.origin); } catch (e) {}
        if (ok) setTimeout(() => { if (window.opener) window.close(); else location.replace('/#/config'); }, 1200);
    };
    if (!q.get('code') || !q.get('state')) return done(false, q.get('error') ? 'Home Assistant: ' + q.get('error') : 'The login was cancelled.');
    try {
        const r = await fetch('/she/ha/pair/finish', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ code: q.get('code'), state: q.get('state') }) });
        const j = await r.json().catch(() => ({}));
        if (!r.ok) return done(false, j.error || ('Pairing failed (' + r.status + ')'));
        done(true, 'Connected to ' + (j.info && j.info.locationName ? j.info.locationName : 'Home Assistant') + '. You can close this window.');
    } catch (e) { done(false, 'Pairing failed: ' + e.message); }
})();
</script></body></html>`;

router.get('/pair/callback', (_req, res) => {
    res.set('Cache-Control', 'no-store');
    res.set('Referrer-Policy', 'no-referrer');
    res.type('html').send(CALLBACK_PAGE);
});

// POST /she/ha/pair/finish — { code, state }: exchange the code, create she's long-lived token, store it, connect
router.post('/pair/finish', async (req, res) => {
    prunePending();
    const state = String(req.body?.state || '');
    const pending = _pending.get(state);
    if (!pending) return res.status(400).json({ error: 'This pairing expired or was already used; start it again from the settings.' });
    _pending.delete(state);
    if (!secretsWritable()) return lockedError(res);
    const block = currentBlock(req);
    const ref = block.tokenSecret || DEFAULT_TOKEN_SECRET;
    const s = splitSecret(ref);
    let login;
    try {
        login = await _deps.haAuth.exchangeCode(pending.url, req.body?.code, pending.clientId);
    } catch (e) {
        return res.status(400).json({ error: e.message });
    }
    let created;
    try {
        const stamp = new Date().toISOString().slice(0, 16).replace('T', ' ');
        created = await _deps.haAuth.createLongLivedToken(pending.url, login.access_token, {
            name: `she @ ${os.hostname()} (${stamp})`,
            replaceName: block.url === pending.url ? block.tokenName : undefined,
        });
    } catch (e) {
        return res.status(400).json({ error: `Home Assistant did not create a token: ${e.message}` });
    } finally {
        if (login?.refresh_token) await _deps.haAuth.revokeToken(pending.url, login.refresh_token);
    }
    try {
        _deps.secrets.set(s.group, s.field, created.token, { secret: true });
    } catch (e) {
        return res.status(500).json({ error: `the token could not be stored: ${e.message}` });
    }
    const next = { ...block, url: pending.url, tokenSecret: ref, tokenName: created.name, pairedAt: Date.now() };
    delete next.enabled;
    writeBlock(req, next);
    res.json({ ok: true, info: { version: created.version, locationName: created.locationName, user: created.user, isAdmin: created.isAdmin } });
});

module.exports = {
    router,
    init,
    metadata,
    /** the HA connection for other modules (the AI tools), or null */
    hub: () => _hub,
    _test: {
        setDeps: (d) => {
            _deps = { ...{ haAuth, haFind, secrets }, ...d };
        },
        pending: _pending,
        CALLBACK_PAGE,
    },
};
