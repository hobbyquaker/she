'use strict';

/**
 * WARNING: This intentionally uses ws instead of home-assistant-js-websocket.
 * The published official client (9.9.0) was evaluated with a real WebSocket server:
 * its public API could not cancel stalled authentication, closing left retry and
 * collection teardown timers pending, and some remote payloads escaped through
 * console.warn or unhandled subscription rejections. Those behaviors conflict
 * with this daemon's shutdown and credential-safe diagnostics requirements.
 * Reconsider the official client when its lifecycle and error handling meet
 * these requirements.
 */

const WebSocket = require('ws');
const { isDeepStrictEqual } = require('util');

const PREFIX = 'ha::';
const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const copy = (value) => (value === undefined ? undefined : structuredClone(value));
// Remote messages can contain credentials or arbitrary integration diagnostics.
// Only known protocol codes may leave the client; never forward their message.
const SERVICE_ERROR_CODES = new Set([
    'invalid_format',
    'not_found',
    'not_allowed',
    'not_supported',
    'unauthorized',
    'unknown_command',
    'id_reuse',
    'home_assistant_error',
    'service_validation_error',
    'template_error',
    'timeout',
    'unknown_error',
]);

function serviceError(code, reason) {
    const error = new Error(`Home Assistant action: ${reason}`);
    error.name = 'HaServiceError';
    error.code = code;

    return error;
}

function requireObject(value) {
    if (!isObject(value)) {
        throw new Error('Invalid compact state');
    }
}

function timestamp(seconds) {
    if (typeof seconds !== 'number' || !Number.isFinite(seconds)) {
        throw new Error('Invalid timestamp');
    }

    return new Date(seconds * 1000).toISOString();
}

function context(value, previous = { id: null, parent_id: null, user_id: null }) {
    if (typeof value === 'string') {
        return { ...previous, id: value };
    }

    requireObject(value);

    for (const key of ['id', 'parent_id', 'user_id']) {
        if (Object.hasOwn(value, key) && value[key] !== null && typeof value[key] !== 'string') {
            throw new Error('Invalid context');
        }
    }

    return { ...previous, ...value };
}

function expand(entityId, compact) {
    requireObject(compact);
    requireObject(compact.a);

    if (typeof compact.s !== 'string') {
        throw new Error('Invalid state');
    }

    const lastChanged = timestamp(compact.lc);

    return {
        entity_id: entityId,
        state: compact.s,
        attributes: compact.a,
        last_changed: lastChanged,
        last_updated: compact.lu === undefined ? lastChanged : timestamp(compact.lu),
        context: context(compact.c),
    };
}

/**
 * Apply HA's compact entity diff. These short keys come from the wire protocol:
 *   "+" = fields/attributes to add or replace; "-" = attributes to remove.
 *   s = state string (e.g. "on"); c = context (id, parent_id, user_id).
 *   a = attributes (e.g. brightness); under "-", a is a list of attribute names.
 *   lc = last_changed; lu = last_updated (Unix timestamps in seconds).
 *
 * Missing fields keep their previous values. Attribute updates are shallow merges,
 * not replacements of the full attributes object.
 */
function applyDiff(previous, diff) {
    requireObject(diff);

    const next = { ...previous };
    const added = diff['+'];
    const removed = diff['-'];

    if (added !== undefined) {
        requireObject(added);

        if (Object.hasOwn(added, 's')) {
            if (typeof added.s !== 'string') {
                throw new Error('Invalid state');
            }

            next.state = added.s;
        }

        if (Object.hasOwn(added, 'c')) {
            next.context = context(added.c, previous.context);
        }

        // HA's lc implies lu too; an attribute-only change supplies lu without lc.
        if (Object.hasOwn(added, 'lc')) {
            next.last_updated = next.last_changed = timestamp(added.lc);
        } else if (Object.hasOwn(added, 'lu')) {
            next.last_updated = timestamp(added.lu);
        }

        if (Object.hasOwn(added, 'a')) {
            requireObject(added.a);

            next.attributes = { ...previous.attributes, ...added.a };
        }
    }

    if (removed !== undefined) {
        requireObject(removed);

        if (!Array.isArray(removed.a) || removed.a.some((key) => typeof key !== 'string')) {
            throw new Error('Invalid attribute removals');
        }

        next.attributes = { ...next.attributes };

        for (const key of removed.a) {
            delete next.attributes[key];
        }
    }

    return next;
}

/**
 * HA cache and action client. Construct with { store, url, token, log? }, then start()/stop().
 * No daemon/config/secrets/sandbox wiring lives here. No configuration means disabled;
 * invalid configuration is stale and does not throw from start(). stop() is terminal.
 *
 * getState(id) and sub(id, (current, previous) => {}) provide independent deep copies.
 * sub returns an idempotent { cancel() }; the future sandbox must register it with onUnload.
 * Only these HA subscriptions promise silent first hydration and post-reconciliation delivery.
 * StateStore's normal synchronous change/delete events are deliberately left untouched: they
 * still fire per write, including hydration, and must NOT be used for HA script subscriptions.
 *
 * Records keep HA's entity_id/state/attributes/context and UTC ISO timestamps (millisecond
 * precision, as in the official JS client). StateStore holds val=record, ts=last_updated and
 * lc=last_changed as epoch milliseconds, never local receipt time. The supplied store is the
 * only persistent cache; temporary Maps only stage/validate one incoming event.
 *
 * Compact protocol reference:
 * home-assistant/core: homeassistant/components/websocket_api/{commands,messages}.py
 * home-assistant/home-assistant-js-websocket: lib/states.ts (applyUpdates).
 */
class HaClient {
    constructor({ store, url, token, log, retryMinMs = 1000, retryMaxMs = 30000, timeoutMs = 10000, heartbeatMs = 30000 } = {}) {
        if (!store) {
            throw new TypeError('HaClient requires a StateStore');
        }

        this._store = store;
        this._url = url;
        this._token = token;
        this._log = log;
        this._retryMinMs = retryMinMs;
        this._retryMaxMs = Math.max(retryMinMs, retryMaxMs);
        this._timeoutMs = timeoutMs;
        this._heartbeatMs = heartbeatMs;
        this._nextRetryMs = retryMinMs;
        this._status = url === undefined && token === undefined ? 'disabled' : 'loading';
        this._started = false;
        this._stopped = false;
        this._hydrated = false;
        this._socket = null;
        this._retryTimer = null;
        this._deadlineTimer = null;
        this._heartbeatTimer = null;
        this._subs = new Map();
        this._pendingCalls = new Map();
        this._eventSubs = new Set();
        this._observers = new Set();
        this._eventStatus = this._status === 'disabled' ? 'disabled' : 'loading';
        this._eventError = null;
        this._eventId = null;
        this._eventTimer = null;
        this._revision = 0;
        // Subscription 1 is connection-local. Event subscriptions, calls and heartbeats never reuse IDs,
        // even after reconnect; old socket frames are also discarded by identity.
        this._nextId = 2;
    }

    status() {
        return this._status;
    }

    metadata() {
        return { status: this._status, eventStatus: this._eventStatus, eventError: this._eventError };
    }

    snapshot() {
        const entities = this._store
            .keys(PREFIX)
            .sort()
            .map((key) => copy(this._store.get(key)));

        return { ...this.metadata(), revision: this._revision, entities };
    }

    observe(callback) {
        return this._listen(this._observers, callback);
    }

    subEvent(eventType, callback) {
        if (eventType !== 'automation_triggered' || typeof callback !== 'function') {
            throw new TypeError('HaClient.subEvent requires automation_triggered and a callback');
        }

        return this._listen(this._eventSubs, callback);
    }

    _listen(listeners, callback) {
        if (typeof callback !== 'function') {
            throw new TypeError('Expected a callback');
        }

        const subscription = { callback };
        if (!this._stopped && this._status !== 'disabled') {
            listeners.add(subscription);
        }

        return { cancel: () => listeners.delete(subscription) };
    }

    _deliver(listeners, payload) {
        for (const subscription of Array.from(listeners)) {
            if (this._stopped) {
                return;
            }
            if (!listeners.has(subscription)) {
                continue;
            }

            try {
                subscription.callback(copy(payload));
            } catch {
                this._warn('subscriber callback failed');
            }
        }
    }

    _setStatus(status, eventStatus = this._eventStatus, eventError = this._eventError) {
        if (status === this._status && eventStatus === this._eventStatus && eventError === this._eventError) {
            return;
        }

        this._status = status;
        this._eventStatus = eventStatus;
        this._eventError = eventError;
        this._deliver(this._observers, { type: 'ha:status', ...this.metadata() });
    }

    getState(entityId) {
        if (this._status === 'disabled') {
            return undefined;
        }

        return copy(this._store.get(PREFIX + entityId));
    }

    sub(entityId, callback) {
        if (typeof entityId !== 'string' || typeof callback !== 'function') {
            throw new TypeError('HaClient.sub requires an entity ID and callback');
        }

        const listeners = this._subs.get(entityId) || new Set();
        const sub = { callback };

        if (!this._stopped && this._status !== 'disabled') {
            listeners.add(sub);
            this._subs.set(entityId, listeners);
        }

        return {
            cancel: () => {
                listeners.delete(sub);
                if (!listeners.size && this._subs.get(entityId) === listeners) {
                    this._subs.delete(entityId);
                }
            },
        };
    }

    /**
     * Resolve with HA's result (normally { context }), not device state confirmation.
     * signal cancels only local waiting: a sent action cannot be undone or retried safely.
     * An internal fourth argument lets the sandbox own cancellation without rewriting options.
     * The connection timeout also bounds each call, independently of heartbeat activity.
     */
    callService(domain, service, options = {}, signal) {
        const promise = new Promise((resolve, reject) => {
            if (this._stopped || this._status !== 'ready' || this._socket?.readyState !== WebSocket.OPEN) {
                reject(serviceError('not_ready', 'client is not ready; action was not sent'));

                return;
            }

            let message;
            try {
                if (typeof domain !== 'string' || !/^[a-z0-9_]+$/.test(domain) || typeof service !== 'string' || !/^[a-z0-9_]+$/.test(service) || !isObject(options)) {
                    throw new Error();
                }

                const { target, data } = options;
                signal ??= options.signal;
                if ((target !== undefined && !isObject(target)) || (data !== undefined && !isObject(data)) || (signal !== undefined && !(signal instanceof AbortSignal))) {
                    throw new Error();
                }

                // Snapshot before allocating an ID: getters/toJSON may run user code.
                // HA calls action parameters "service_data"; target is a separate field.
                message = JSON.parse(
                    JSON.stringify({ type: 'call_service', domain, service, target, service_data: data }, (_key, value) => {
                        if (typeof value === 'function' || typeof value === 'symbol' || (typeof value === 'number' && !Number.isFinite(value))) {
                            throw new Error();
                        }

                        return value;
                    }),
                );
                if ((target !== undefined && !isObject(message.target)) || (data !== undefined && !isObject(message.service_data))) {
                    throw new Error();
                }
            } catch {
                reject(serviceError('invalid_arguments', 'expected domain/service names, object target/data and JSON-serializable values'));

                return;
            }

            // Serialization can stop the client or abort the caller.
            if (this._stopped || this._status !== 'ready' || this._socket?.readyState !== WebSocket.OPEN) {
                reject(serviceError('not_ready', 'client is not ready; action was not sent'));

                return;
            }

            if (signal?.aborted) {
                reject(serviceError('cancelled', 'waiting cancelled; action was not sent'));

                return;
            }

            const socket = this._socket;
            const id = this._nextId++;
            message.id = id;

            const finish = (error, result) => {
                if (!this._pendingCalls.delete(id)) {
                    return;
                }

                clearTimeout(timer);
                signal?.removeEventListener('abort', abort);
                if (error) {
                    reject(error);

                    return;
                }

                resolve(result);
            };

            const abort = () => {
                finish(serviceError('cancelled', 'waiting cancelled; action may already have executed; cancellation does not undo it'));
            };

            const timer = setTimeout(
                () => finish(serviceError('timeout', 'response timeout; outcome unknown, action may already have executed; check state before retrying')),
                this._timeoutMs,
            );

            this._pendingCalls.set(id, finish);
            signal?.addEventListener('abort', abort, { once: true });
            this._send(socket, message);
        });

        // As with mqtt.command, ignored calls must not add an unhandled rejection.
        // Return the original promise so await/try-catch still receives the failure.
        promise.catch(() => {});

        return promise;
    }

    start() {
        if (this._started || this._stopped || this._status === 'disabled') {
            return this;
        }

        this._started = true;

        try {
            const url = new URL(this._url);
            if (!['http:', 'https:', 'ws:', 'wss:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) {
                throw new Error('Invalid URL');
            }

            if (typeof this._token !== 'string' || !this._token) {
                throw new Error('Missing token');
            }

            url.protocol = ['https:', 'wss:'].includes(url.protocol) ? 'wss:' : 'ws:';

            const path = url.pathname.replace(/\/$/, '');
            url.pathname = path.endsWith('/api/websocket') ? path : path + '/api/websocket';

            this._endpoint = url.href;
        } catch {
            this._setStatus('stale', 'stale', null);
            this._warn('invalid configuration');

            return this;
        }

        this._connect();

        return this;
    }

    stop() {
        if (this._stopped) {
            return;
        }

        this._stopped = true;

        clearTimeout(this._retryTimer);

        this._retryTimer = null;
        this._clearConnectionTimers();
        this._subs.clear();
        this._eventSubs.clear();
        this._observers.clear();
        this._rejectCalls('stopped', 'client stopped; outcome unknown, action may already have executed');

        if (this._status !== 'disabled') {
            this._status = 'stale';
            this._eventStatus = 'stale';
            this._eventError = null;
        }

        if (this._socket) {
            this._socket.terminate();
        }
    }

    _warn(reason) {
        // Only locally chosen constant reasons reach the logger. Never log URLs, tokens,
        // frames, close reasons, remote errors, or exceptions (including callback errors).
        this._log?.warn(`Home Assistant: ${reason}`);
    }

    _clearConnectionTimers() {
        clearTimeout(this._deadlineTimer);
        clearTimeout(this._heartbeatTimer);
        clearTimeout(this._eventTimer);

        this._deadlineTimer = null;
        this._heartbeatTimer = null;
        this._eventTimer = null;
        this._eventId = null;
    }

    _rejectCalls(code, reason) {
        for (const finish of this._pendingCalls.values()) {
            finish(serviceError(code, reason));
        }
    }

    _deadline(socket) {
        clearTimeout(this._deadlineTimer);
        this._deadlineTimer = setTimeout(() => this._fail(socket, 'response timeout'), this._timeoutMs);
    }

    _connect() {
        if (this._stopped || this._socket) {
            return;
        }

        let socket;
        try {
            socket = new WebSocket(this._endpoint, { handshakeTimeout: this._timeoutMs });
        } catch {
            this._setStatus('stale', 'stale', null);
            this._warn('connection failed');
            this._retry();

            return;
        }

        this._socket = socket;
        this._phase = 'auth_required';
        this._pingId = null;

        socket.on('error', () => this._fail(socket, 'connection failed'));

        socket.on('close', () => {
            if (this._socket !== socket) {
                return;
            }

            this._clearConnectionTimers();
            this._socket = null;
            this._rejectCalls('disconnected', 'connection closed; outcome unknown, action may already have executed; check state before retrying');

            if (this._stopped) {
                return;
            }

            if (this._phase !== 'failed') {
                this._warn('connection closed');
            }

            this._setStatus('stale', 'stale', null);
            this._retry();
        });

        socket.on('message', (data, binary) => {
            if (this._stopped || this._socket !== socket || this._phase === 'failed') {
                return;
            }

            let message;
            try {
                if (binary) {
                    throw new Error('Binary frame');
                }

                message = JSON.parse(data.toString());
                requireObject(message);

                if (typeof message.type !== 'string') {
                    throw new Error('Missing message type');
                }
            } catch {
                this._fail(socket, 'invalid message');

                return;
            }

            this._receive(socket, message);
        });

        this._deadline(socket);
    }

    _retry() {
        if (this._stopped || this._retryTimer) {
            return;
        }

        const delay = this._nextRetryMs;
        this._nextRetryMs = Math.min(delay * 2, this._retryMaxMs);

        this._retryTimer = setTimeout(() => {
            this._retryTimer = null;
            this._connect();
        }, delay);
    }

    _fail(socket, reason) {
        if (this._stopped || this._socket !== socket || this._phase === 'failed') {
            return;
        }

        this._phase = 'failed';
        this._setStatus('stale', 'stale', null);
        this._clearConnectionTimers();
        this._rejectCalls('disconnected', 'connection failed; outcome unknown, action may already have executed; check state before retrying');
        this._warn(reason);

        // Wait for close before retrying: never overlap two sockets, even on failure.
        socket.terminate();
    }

    _send(socket, message) {
        try {
            socket.send(JSON.stringify(message), (error) => {
                if (error) {
                    this._fail(socket, 'send failed');
                }
            });
        } catch {
            this._fail(socket, 'send failed');
        }
    }

    _heartbeat(socket) {
        this._heartbeatTimer = setTimeout(() => {
            this._heartbeatTimer = null;
            this._pingId = this._nextId++;
            this._send(socket, { id: this._pingId, type: 'ping' });
            this._deadline(socket);
        }, this._heartbeatMs);
    }

    _receive(socket, message) {
        if (message.id === this._eventId && message.type === 'result' && this._eventStatus === 'loading') {
            clearTimeout(this._eventTimer);
            this._eventTimer = null;
            this._setStatus(this._status, message.success === true ? 'ready' : 'error', message.success === true ? null : 'subscription_rejected');

            return;
        }

        if (message.id === this._eventId && message.type === 'event' && this._eventStatus === 'ready') {
            let payload;
            try {
                const incoming = message.event;
                requireObject(incoming);
                requireObject(incoming.data);
                requireObject(incoming.context);
                if (
                    incoming.event_type !== 'automation_triggered' ||
                    typeof incoming.origin !== 'string' ||
                    typeof incoming.time_fired !== 'string' ||
                    !Number.isFinite(Date.parse(incoming.time_fired))
                ) {
                    throw new Error('Invalid event');
                }

                payload = {
                    event_type: 'automation_triggered',
                    data: incoming.data,
                    origin: incoming.origin,
                    time_fired: incoming.time_fired,
                    context: context(incoming.context),
                };
            } catch {
                this._warn('invalid automation event');

                return;
            }

            this._deliver(this._observers, { type: 'ha:event', event: payload, ts: Date.now() });
            this._deliver(this._eventSubs, payload);

            return;
        }

        if (message.type === 'result' && this._pendingCalls.has(message.id)) {
            const finish = this._pendingCalls.get(message.id);
            if (message.success === true) {
                finish(null, message.result);

                return;
            }

            const code = SERVICE_ERROR_CODES.has(message.error?.code) ? message.error.code : 'unknown_error';
            const reason =
                code === 'timeout'
                    ? 'HA reported a timeout; outcome unknown, action may already have executed; check state before retrying'
                    : `HA rejected the action (${code}); check permissions and action parameters`;
            finish(serviceError(code, reason));

            return;
        }

        if (message.type === 'auth_invalid') {
            this._fail(socket, 'authentication rejected');

            return;
        }

        if (message.type === 'auth_required' && this._phase === 'auth_required') {
            this._phase = 'auth_ok';
            this._send(socket, { type: 'auth', access_token: this._token });
            this._deadline(socket);

            return;
        }

        if (message.type === 'auth_ok' && this._phase === 'auth_ok') {
            this._phase = 'subscribing';
            this._send(socket, { id: 1, type: 'subscribe_entities' });
            if (this._stopped || this._phase === 'failed') {
                return;
            }

            this._deadline(socket);
            this._setStatus(this._status, 'loading', null);
            if (this._stopped || this._phase === 'failed') {
                return;
            }

            this._eventId = this._nextId++;
            this._eventTimer = setTimeout(() => {
                this._eventTimer = null;
                this._setStatus(this._status, 'error', 'timeout');
            }, this._timeoutMs);
            this._send(socket, { id: this._eventId, type: 'subscribe_events', event_type: 'automation_triggered' });

            return;
        }

        if (message.type === 'result' && message.id === 1) {
            if (message.success !== true) {
                this._fail(socket, 'subscription rejected');

                return;
            }

            if (this._phase !== 'subscribing') {
                return;
            }

            this._phase = 'snapshot';
            this._deadline(socket);

            return;
        }

        if (message.type === 'event' && message.id === 1 && ['snapshot', 'ready'].includes(this._phase)) {
            const snapshot = this._phase === 'snapshot';

            let changes;
            try {
                changes = this._decode(message.event, snapshot);
            } catch {
                this._fail(socket, 'invalid entity update');

                return;
            }

            const notify = this._hydrated;

            // All writes precede all HA callbacks, including deletes on reconnect.
            for (const [entityId, current] of changes) {
                if (current === undefined) {
                    this._store.delete(PREFIX + entityId);
                } else {
                    this._store.setObject(PREFIX + entityId, {
                        val: current,
                        ts: Date.parse(current.last_updated),
                        lc: Date.parse(current.last_changed),
                    });
                }
            }

            if (this._stopped) {
                return;
            }

            if (snapshot) {
                this._phase = 'ready';
                this._status = 'ready';
                this._hydrated = true;
                this._nextRetryMs = this._retryMinMs;
                clearTimeout(this._deadlineTimer);
                this._deadlineTimer = null;
                this._heartbeat(socket);
            }

            if (snapshot) {
                this._revision++;
                this._deliver(this._observers, { type: 'ha:snapshot', ...this.snapshot() });
            } else if (changes.length) {
                this._revision++;
                this._deliver(this._observers, {
                    type: 'ha:entities',
                    revision: this._revision,
                    ts: Date.now(),
                    changes: changes.map(([entityId, current, previous]) => ({ entity_id: entityId, current: current ?? null, previous: previous ?? null })),
                });
            }

            if (notify) {
                this._notify(changes);
            }

            return;
        }

        if (message.type === 'pong' && this._phase === 'ready' && this._pingId !== null && message.id === this._pingId) {
            this._pingId = null;
            clearTimeout(this._deadlineTimer);
            this._deadlineTimer = null;
            this._heartbeat(socket);
        }
    }

    _decode(event, snapshot) {
        requireObject(event);

        // A subscription snapshot contains only "a" (all entities), never
        // "c" (partial changes) or "r" (removed entity IDs).
        if (snapshot && (!isObject(event.a) || event.c !== undefined || event.r !== undefined)) {
            throw new Error('Expected snapshot');
        }

        const next = new Map();

        // "a" = added entities: entity ID -> full compact state.
        // In the first subscription event, this is the complete HA snapshot.
        if (event.a !== undefined) {
            requireObject(event.a);

            for (const [id, compact] of Object.entries(event.a)) {
                next.set(id, expand(id, compact));
            }
        }

        // "r" = removed entities: a list of entity IDs to delete from the cache.
        if (event.r !== undefined) {
            if (!Array.isArray(event.r) || event.r.some((id) => typeof id !== 'string')) {
                throw new Error('Invalid entity removals');
            }

            for (const id of event.r) {
                next.set(id, undefined);
            }
        }

        // "c" = changed entities: entity ID -> partial diff, not a full state.
        // applyDiff handles "+" updates and "-" attribute removals.
        if (event.c !== undefined) {
            requireObject(event.c);

            for (const [id, diff] of Object.entries(event.c)) {
                const previous = next.has(id) ? next.get(id) : this._store.get(PREFIX + id);

                if (!previous) {
                    throw new Error('Unknown entity');
                }

                next.set(id, applyDiff(previous, diff));
            }
        }

        // A fresh snapshot is authoritative: cached entities absent from "a"
        // were removed while disconnected and must also be deleted locally.
        if (snapshot) {
            for (const key of this._store.keys(PREFIX)) {
                const id = key.slice(PREFIX.length);

                if (!next.has(id)) {
                    next.set(id, undefined);
                }
            }
        }

        const changes = [];
        for (const [id, current] of next) {
            const previous = this._store.get(PREFIX + id);

            // Compare the entire record so attribute-only changes are included,
            // while identical entities on reconnect produce no notification.
            if (!isDeepStrictEqual(current, previous)) {
                changes.push([id, current, previous]);
            }
        }

        return changes;
    }

    _notify(changes) {
        for (const [entityId, current, previous] of changes) {
            const subscribers = this._subs.get(entityId);
            if (!subscribers) {
                continue;
            }

            const subscribersToNotify = Array.from(subscribers);
            for (const subscription of subscribersToNotify) {
                if (this._stopped) {
                    return;
                }

                const activeSubscribers = this._subs.get(entityId);
                if (!activeSubscribers?.has(subscription)) {
                    continue;
                }

                try {
                    subscription.callback(copy(current), copy(previous));
                } catch {
                    this._warn('subscriber callback failed');
                }
            }
        }
    }
}

module.exports = HaClient;
