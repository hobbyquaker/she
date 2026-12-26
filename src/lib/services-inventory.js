'use strict';

/**
 * xyz2mqtt service inventory (roadmap I4, Tier 0).
 *
 * Pure functions over the daemon's state store. Adapters built on
 * mqtt-interfaces-core publish two retained topics per instance:
 *
 *   <name>/connected   0 (LWT / shut down) · 1 (mqtt only) · 2 (mqtt + device)
 *   <name>/info        {name: <npm package>, version, spec, node, host, pid, started, maintenance, …}
 *
 * An instance is "core" when it has an info payload with `name` and `version`;
 * a `connected` topic without info is a *legacy* instance (pre-core adapters
 * such as hm2mqtt, hue2mqtt) which only supports the connected state.
 *
 * An adapter that needs a login with a vendor says so, retained, on
 *   <name>/status/bridge/auth   {state: 'ok' | 'pending' | 'required', url?, code?, expires?, error?}
 * and starts a new login on <name>/set/bridge/login.
 *
 * Nothing here talks to MQTT — the API layer publishes to the maintenance
 * topics and clears retained messages; this module only derives the picture
 * and the list of topics a wipe would clear.
 */

const { analyzeDiscovery, DEFAULT_PREFIX } = require('./ha-discovery');

const LOG_LEVELS = ['error', 'warn', 'info', 'debug'];

/**
 * Parse a `<name>/connected` payload to 0 | 1 | 2, or null when unusable.
 * @param {*} val
 * @returns {0|1|2|null}
 */
function parseConnected(val) {
    if (val === null || val === undefined) return null;
    // adapters running with --json-payloads still publish connected as a plain number,
    // but tolerate {val} objects and JSON strings in case somebody wraps it
    let v = val;
    if (typeof v === 'string') {
        const t = v.trim();
        if (t.startsWith('{')) {
            try {
                v = JSON.parse(t);
            } catch {
                return null;
            }
        } else {
            v = t;
        }
    }
    if (v && typeof v === 'object' && 'val' in v) v = v.val;
    const n = Number(v);
    return n === 0 || n === 1 || n === 2 ? n : null;
}

/**
 * Parse a `<name>/info` payload into an object, or null.
 * @param {*} val
 * @returns {object|null}
 */
function parseInfo(val) {
    let v = val;
    if (typeof v === 'string') {
        try {
            v = JSON.parse(v);
        } catch {
            return null;
        }
    }
    if (!v || typeof v !== 'object' || Array.isArray(v)) return null;
    // adapters publish info as a plain object; a {val: {...}} wrapper is tolerated
    if (v.val && typeof v.val === 'object' && !('name' in v) && 'name' in v.val) v = v.val;
    return v;
}

/** `<name>/maintenance/stats` payload (core 0.8+): numbers only, anything else → null. */
function parseStats(v) {
    if (typeof v === 'string') {
        try {
            v = JSON.parse(v);
        } catch {
            return null;
        }
    }
    if (!v || typeof v !== 'object' || Array.isArray(v)) return null;
    const out = {};
    for (const k of ['rss', 'heapUsed', 'heapTotal', 'cpu', 'eventLoopLag', 'uptime', 'ts']) if (typeof v[k] === 'number' && Number.isFinite(v[k])) out[k] = v[k];
    return typeof out.rss === 'number' ? out : null;
}

/**
 * Parse a `<name>/status/bridge/auth` payload, or null. The url ends up as a link in the browser of
 * an administrator and anybody on the broker can publish it, so only http(s) addresses pass.
 * @param {*} val
 * @returns {{state: 'ok'|'pending'|'required', url: string|null, code: string|null, expires: number|null, error: string|null}|null}
 */
function parseAuth(val) {
    let v = val;
    if (typeof v === 'string') {
        try {
            v = JSON.parse(v);
        } catch {
            return null;
        }
    }
    if (v && typeof v === 'object' && !('state' in v) && v.val && typeof v.val === 'object') v = v.val;
    if (!v || typeof v !== 'object' || !['ok', 'pending', 'required'].includes(v.state)) return null;
    const text = (x) => (typeof x === 'string' && x ? x.slice(0, 500) : null);
    let url = null;
    if (typeof v.url === 'string') {
        try {
            const u = new URL(v.url);
            if (u.protocol === 'https:' || u.protocol === 'http:') url = u.href;
        } catch {
            /* not an address */
        }
    }
    const expires = typeof v.expires === 'number' ? v.expires : Date.parse(v.expires);
    return { state: v.state, url, code: text(v.code), expires: Number.isFinite(expires) ? expires : null, error: text(v.error) };
}

/**
 * Derive the service inventory from the retained MQTT state.
 *
 * @param {Iterable<[string, {val:*, ts:number, lc?:number}]>} entries  `store.mqttEntries()`
 * @param {{now?: number}} [opts]
 * @returns {{instances: Array<object>, coreCount: number, legacyCount: number}}
 */
function analyzeServices(entries, opts = {}) {
    const now = opts.now ?? Date.now();
    const infos = new Map(); // instance → {info, ts}
    const conns = new Map(); // instance → {connected, ts, lc}
    const stats = new Map(); // instance → {stats, ts}  (<name>/maintenance/stats, core 0.8+)
    const auths = new Map(); // instance → login state  (<name>/status/bridge/auth)
    const topics = new Set();

    for (const [topic, obj] of entries) {
        topics.add(topic);
        const slash = topic.indexOf('/');
        if (slash > 0 && topic.slice(slash) === '/maintenance/stats') {
            const st = parseStats(obj && obj.val);
            if (st) stats.set(topic.slice(0, slash), { stats: st, ts: obj.ts });
            continue;
        }
        if (slash > 0 && topic.slice(slash) === '/status/bridge/auth') {
            const auth = parseAuth(obj && obj.val);
            if (auth) auths.set(topic.slice(0, slash), auth);
            continue;
        }
        if (slash <= 0 || topic.indexOf('/', slash + 1) !== -1) continue; // exactly two levels
        const instance = topic.slice(0, slash);
        const leaf = topic.slice(slash + 1);
        if (instance.startsWith('$')) continue;
        if (leaf === 'info') {
            const info = parseInfo(obj && obj.val);
            if (info && typeof info.name === 'string' && info.name) infos.set(instance, { info, ts: obj.ts });
        } else if (leaf === 'connected') {
            const connected = parseConnected(obj && obj.val);
            if (connected !== null) conns.set(instance, { connected, ts: obj.ts, lc: obj.lc });
        }
    }

    const names = new Set([...infos.keys(), ...conns.keys()]);
    const instances = [];
    for (const instance of names) {
        const i = infos.get(instance);
        const c = conns.get(instance);
        const info = i ? i.info : null;
        const connected = c ? c.connected : null;
        let started = null;
        if (info && typeof info.started === 'string') {
            const t = Date.parse(info.started);
            if (!Number.isNaN(t)) started = t;
        }
        const statusTopics = [...topics].filter((t) => t.startsWith(instance + '/status/')).length;
        instances.push({
            instance,
            legacy: !info,
            adapter: info ? info.name : null,
            version: info && typeof info.version === 'string' ? info.version : null,
            spec: info && typeof info.spec === 'string' ? info.spec : null,
            host: info && typeof info.host === 'string' ? info.host : null,
            node: info && typeof info.node === 'string' ? info.node : null,
            pid: info && Number.isInteger(info.pid) ? info.pid : null,
            started,
            // uptime only means something while the process is up; a `started` of a
            // retained info from a dead instance would just grow forever
            uptime: started !== null && connected !== null && connected > 0 ? Math.max(0, now - started) : null,
            maintenance: info ? info.maintenance === true : false,
            connected,
            connectedTs: c ? c.ts : null,
            connectedLc: c ? (c.lc ?? c.ts) : null,
            infoTs: i ? i.ts : null,
            stats: stats.has(instance) && connected !== null && connected > 0 ? { ...stats.get(instance).stats, receivedTs: stats.get(instance).ts } : null,
            statusTopics,
            // a retained login prompt of a process that is gone leads nowhere
            auth: info && connected !== null && connected > 0 ? (auths.get(instance) ?? null) : null,
            info,
        });
    }
    instances.sort((a, b) => a.instance.localeCompare(b.instance));
    return {
        instances,
        coreCount: instances.filter((x) => !x.legacy).length,
        legacyCount: instances.filter((x) => x.legacy).length,
    };
}

/**
 * Retained topics that belong to an instance and can be cleared when it is gone:
 * `<name>/info`, `<name>/connected`, everything below `<name>/status/` and
 * `<name>/maintenance/`, plus the Home Assistant discovery announcements whose
 * availability or state topics point at the instance (never announcements that
 * also belong to another device — `analyzeDiscovery` already excludes shared ones).
 *
 * @param {Iterable<[string, {val:*, ts:number}]>} entries `store.mqttEntries()`
 * @param {string} instance topic prefix
 * @param {{haPrefix?: string}} [opts]
 * @returns {{own: string[], discovery: string[]}}
 */
function wipeTopics(entries, instance, opts = {}) {
    const list = Array.isArray(entries) ? entries : [...entries];
    const own = [];
    for (const [topic] of list) {
        if (topic === instance + '/info' || topic === instance + '/connected' || topic.startsWith(instance + '/status/') || topic.startsWith(instance + '/maintenance/')) {
            own.push(topic);
        }
    }
    own.sort();

    const haPrefix = opts.haPrefix || DEFAULT_PREFIX;
    const discovery = new Set();
    const { devices } = analyzeDiscovery(list, { prefix: haPrefix });
    const isOurs = (t) => t === instance + '/connected' || t.startsWith(instance + '/');
    for (const d of devices) {
        // a device is the instance's when every topic it references lives under the instance
        // prefix — the core builds availability from <name>/connected and state from <name>/status/…
        if (d.refTopics.length > 0 && d.refTopics.every(isOurs)) {
            for (const t of d.configTopics) discovery.add(t);
        }
    }
    return { own, discovery: [...discovery].sort() };
}

module.exports = { analyzeServices, wipeTopics, parseConnected, parseInfo, parseAuth, LOG_LEVELS };
