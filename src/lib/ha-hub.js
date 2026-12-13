'use strict';

/**
 * The daemon's Home Assistant connection, changeable while it runs (the settings page pairs and disconnects without
 * a restart).
 *
 * Holds the current HaClient and the subscriptions made through it: scripts and the HA page subscribe here, and when
 * the connection is replaced their subscriptions move to the new client, so a script that called `she.ha.sub` before
 * HA was configured starts receiving once it is. The client's semantics are unchanged (a new client hydrates
 * silently, as at startup).
 */

const PREFIX = 'ha::';

class HaHub {
    /**
     * @param {{ store: any, log?: any, secrets: any, createClient?: (opts: object) => any }} opts
     */
    constructor({ store, log, secrets, createClient }) {
        this._store = store;
        this._log = log;
        this._secrets = secrets;
        this._create = createClient || ((o) => new (require('./ha-client'))(o));
        this._client = null;
        this._configured = false;
        this._problem = null;
        this._url = undefined;
        this._follows = new Set(); // { method, key, callback, inner }
        this._observers = new Set();
        this._observerInner = null;
    }

    /** whether a connection is configured (the HA page and the status show it, even when it is offline) */
    get configured() {
        return this._configured;
    }

    /** why a configured connection did not start: 'token' (the secret is missing or plain), or null */
    get problem() {
        return this._problem;
    }

    /**
     * Apply a `homeAssistant` config block: stop the old client, start a new one when the block is configured and
     * enabled. Returns the hub.
     * @param {object|undefined|null} block
     */
    configure(block) {
        const configured = isConfigured(block);
        const { url, tokenSecret } = configured && block && typeof block === 'object' ? block : {};
        let client = null;
        this._problem = null;
        if (configured) {
            const token = this._secrets.get(tokenSecret);
            const secretField = this._secrets.list().some((group) => group.fields.some((field) => `${group.name}/${field.name}` === tokenSecret && field.secret));
            if (typeof token === 'string' && token && secretField) {
                client = this._create({ store: this._store, url, token, log: this._log });
            } else {
                this._problem = 'token';
                this._log?.warn('Home Assistant: invalid configuration or unavailable token secret');
            }
        }
        const old = this._client;
        this._client = client;
        this._configured = configured;
        old?.stop();
        // the cached entities belong to the instance: they go when HA is switched off or another one is configured
        if (!configured || url !== this._url) this._clearCache();
        this._url = url;
        for (const f of this._follows) {
            f.inner = client ? client[f.method](f.key, f.callback) : null;
        }
        this._observerInner?.cancel();
        this._observerInner = client ? client.observe((msg) => this._emit(msg)) : null;
        client?.start();
        this._emit({ type: 'ha:status', ...this.metadata() });
        this._emit({ type: 'ha:snapshot', ...this.snapshot() });
        return this;
    }

    stop() {
        this._client?.stop();
        this._client = null;
    }

    _clearCache() {
        for (const key of this._store.keys(PREFIX)) this._store.delete(key);
    }

    _emit(message) {
        for (const cb of Array.from(this._observers)) {
            try {
                cb(message);
            } catch {
                /* an observer's failure is its own */
            }
        }
    }

    status() {
        return this._client?.status() ?? (this._configured ? 'stale' : 'disabled');
    }

    metadata() {
        return this._client?.metadata() ?? { status: this.status(), eventStatus: this.status(), eventError: null };
    }

    snapshot() {
        return this._client?.snapshot() ?? { ...this.metadata(), revision: 0, entities: [] };
    }

    /** messages of the current client and of every later one (status, changes, a new snapshot on a switch) */
    observe(callback) {
        const entry = (m) => callback(m);
        this._observers.add(entry);
        return { cancel: () => this._observers.delete(entry) };
    }

    getState(entityId) {
        return this._client?.getState(entityId);
    }

    callService(domain, service, options, signal) {
        return this._client?.callService(domain, service, options, signal);
    }

    sub(entityId, callback) {
        if (typeof entityId !== 'string' || typeof callback !== 'function') {
            throw new TypeError('HaClient.sub requires an entity ID and callback');
        }
        return this._follow('sub', entityId, callback);
    }

    subEvent(eventType, callback) {
        if (eventType !== 'automation_triggered' || typeof callback !== 'function') {
            throw new TypeError('HaClient.subEvent requires automation_triggered and a callback');
        }
        return this._follow('subEvent', eventType, callback);
    }

    _follow(method, key, callback) {
        const f = { method, key, callback, inner: this._client ? this._client[method](key, callback) : null };
        this._follows.add(f);
        return {
            cancel: () => {
                this._follows.delete(f);
                f.inner?.cancel();
                f.inner = null;
            },
        };
    }
}

/** a non-empty `homeAssistant` object that is not switched off (an invalid value counts as configured: it is shown) */
function isConfigured(block) {
    if (block === undefined) return false;
    if (block === null || typeof block !== 'object' || Array.isArray(block)) return true;
    if (block.enabled === false) return false;
    return Object.keys(block).filter((k) => k !== 'enabled').length > 0;
}

module.exports = { HaHub, isConfigured };
