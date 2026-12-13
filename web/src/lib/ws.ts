export interface LogEntry {
    level: 'debug' | 'info' | 'warn' | 'error';
    msg: string;
    ts: number;
}

export interface BrokerLogEntry {
    level: string; // D | I | N | W | E
    msg: string;
    ts: number;
}

type LogHandler = (entry: LogEntry) => void;
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type WsHandler = (msg: Record<string, any>) => void;

const LOG_BUFFER_MAX = 2000;
const _logBuffer: LogEntry[] = [];

const BROKER_LOG_BUFFER_MAX = 500;
const _brokerLogBuffer: BrokerLogEntry[] = [];

/** All log entries received since the page was opened (capped at LOG_BUFFER_MAX). */
export function getLogBuffer(): LogEntry[] {
    return _logBuffer.slice();
}

/** Broker log entries received since the page was opened (capped at BROKER_LOG_BUFFER_MAX). */
export function getBrokerLogBuffer(): BrokerLogEntry[] {
    return _brokerLogBuffer.slice();
}

let _ws: WebSocket | null = null;
const _handlers = new Set<LogHandler>();
const _wsHandlers = new Map<string, Set<WsHandler>>();
const _connectionHandlers = new Set<(connected: boolean) => void>();
let _reconnectTimer: ReturnType<typeof setTimeout> | null = null;

let _historyPromise: Promise<LogEntry[]> | null = null;

/**
 * Fetch daemon log history (she.jsonl) once per WS lifecycle.
 * The promise is cached so multiple callers share a single request.
 * It is reset on WS close so a daemon restart causes a fresh re-fetch.
 */
export function getHistoryEntries(): Promise<LogEntry[]> {
    if (!_historyPromise) {
        _historyPromise = fetch('/she/logs/history')
            .then((r) => (r.ok ? (r.json() as Promise<LogEntry[]>) : []))
            .catch((): LogEntry[] => []);
    }
    return _historyPromise;
}

function totalSubscribers() {
    let n = _handlers.size + _connectionHandlers.size;
    for (const s of _wsHandlers.values()) n += s.size;
    return n;
}

function wsUrl() {
    const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
    return `${proto}//${location.host}/she/ws`;
}

// ── Runtime snapshot subscription ──────────────────────────────────────────────
// The daemon pushes its runtime model (handlers, timers, statistics) about once a second to the
// clients that asked for it — one subscription per socket, for everything or for one script. Several
// pages may be interested at once (the Runtime page, an editor panel): the socket asks for the one
// script when every subscriber wants the same one, else for everything; handlers filter themselves.
type RuntimeHandlerFn = (snapshot: Record<string, any>) => void; // eslint-disable-line @typescript-eslint/no-explicit-any
const _runtimeSubs = new Map<RuntimeHandlerFn, string | null>();
let _runtimeSent: string | null | undefined; // what the daemon was last asked for; undefined = nothing

function runtimeWanted(): string | null | undefined {
    if (_runtimeSubs.size === 0) return undefined;
    let script: string | null | undefined;
    for (const s of _runtimeSubs.values()) {
        if (s === null) return null;
        if (script === undefined) script = s;
        else if (script !== s) return null;
    }
    return script;
}

function syncRuntimeSubscription(force = false) {
    if (!_ws || _ws.readyState !== WebSocket.OPEN) return;
    const wanted = runtimeWanted();
    if (!force && wanted === _runtimeSent) return;
    if (wanted === undefined) _ws.send(JSON.stringify({ type: 'runtime:unsubscribe' }));
    else _ws.send(JSON.stringify({ type: 'runtime:subscribe', ...(wanted ? { script: wanted } : {}) }));
    _runtimeSent = wanted;
}

/**
 * Receive the runtime snapshot while subscribed; `script` narrows it to one script's label (null:
 * everything). Returns the unsubscribe function.
 */
export function subscribeRuntime(script: string | null, handler: RuntimeHandlerFn) {
    _runtimeSubs.set(handler, script);
    const unsub = subscribeWs('runtime', handler);
    syncRuntimeSubscription();
    return () => {
        _runtimeSubs.delete(handler);
        syncRuntimeSubscription();
        unsub();
    };
}

const _haSubscribers = new Set<WsHandler>();

function syncHaSubscription() {
    if (_ws?.readyState === WebSocket.OPEN) {
        _ws.send(JSON.stringify({ type: _haSubscribers.size ? 'ha:subscribe' : 'ha:unsubscribe' }));
    }
}

/** Receive HA snapshots and live updates only while a page requests them. */
export function subscribeHa(handler: WsHandler) {
    const first = _haSubscribers.size === 0;
    _haSubscribers.add(handler);

    const unsubs = ['ha:snapshot', 'ha:status', 'ha:entities', 'ha:event'].map((type) => subscribeWs(type, handler));
    if (first) {
        syncHaSubscription();
    }

    return () => {
        if (!_haSubscribers.delete(handler)) {
            return;
        }

        if (_haSubscribers.size === 0) {
            syncHaSubscription();
        }

        unsubs.forEach((unsubscribe) => unsubscribe());
    };
}

function connect() {
    if (_ws) return;
    getHistoryEntries(); // start fetch in parallel with WS handshake
    const url = wsUrl();
    const ws = new WebSocket(url);
    _ws = ws;
    _runtimeSent = undefined;
    ws.onopen = () => {
        if (_ws !== ws) {
            return;
        }

        syncRuntimeSubscription(true);
        syncHaSubscription();

        _connectionHandlers.forEach((handler) => handler(true));
    };

    ws.onmessage = (ev) => {
        try {
            const msg = JSON.parse(ev.data);
            if (msg.type === 'log') {
                const entry: LogEntry = { level: msg.level, msg: msg.msg, ts: msg.ts };
                if (_logBuffer.length >= LOG_BUFFER_MAX) _logBuffer.shift();
                _logBuffer.push(entry);
                _handlers.forEach((h) => h(entry));
            }
            if (msg.type === 'brokerLog') {
                const entry: BrokerLogEntry = { level: msg.level, msg: msg.msg, ts: msg.ts };
                if (_brokerLogBuffer.length >= BROKER_LOG_BUFFER_MAX) _brokerLogBuffer.shift();
                _brokerLogBuffer.push(entry);
            }
            const bucket = _wsHandlers.get(msg.type);
            if (bucket) bucket.forEach((h) => h(msg));
        } catch {
            // ignore malformed frames
        }
    };

    ws.onclose = () => {
        // Only clear _ws if it still points to this socket.
        // A newer socket may have been created already (e.g. a re-subscribe
        // happened before this stale close event fired).
        if (_ws === ws) {
            _ws = null;
            _historyPromise = null; // invalidate so reconnect re-fetches fresh history
            _connectionHandlers.forEach((handler) => handler(false));
        }
        if (totalSubscribers() > 0) {
            _reconnectTimer = setTimeout(connect, 3000);
        }
    };

    ws.onerror = () => {
        ws.close();
    };
}

/**
 * Reconnect right away when the socket is gone — a hidden tab gets its timers throttled and its
 * socket closed, so on visibilitychange we do not wait for the 3 s retry.
 */
export function ensureConnected() {
    if (_ws || totalSubscribers() === 0) return;
    if (_reconnectTimer) {
        clearTimeout(_reconnectTimer);
        _reconnectTimer = null;
    }
    connect();
}

function disconnect() {
    if (_reconnectTimer) clearTimeout(_reconnectTimer);
    _ws?.close();
    _ws = null;
    _connectionHandlers.forEach((handler) => handler(false));
}

/** Observe browser/daemon transport availability, immediately and after each open/close. */
export function subscribeConnection(handler: (connected: boolean) => void) {
    _connectionHandlers.add(handler);
    handler(_ws?.readyState === WebSocket.OPEN);

    if (totalSubscribers() === 1) {
        connect();
    }

    return () => {
        _connectionHandlers.delete(handler);
        if (totalSubscribers() === 0) {
            disconnect();
        }
    };
}

export function subscribeLog(handler: LogHandler) {
    _handlers.add(handler);
    if (totalSubscribers() === 1) connect();
    return () => {
        _handlers.delete(handler);
        if (totalSubscribers() === 0) disconnect();
    };
}

/**
 * Subscribe to arbitrary WebSocket message types (e.g. 'db:ids', 'db:change').
 * Returns an unsubscribe function.
 */
export function subscribeWs(type: string, handler: WsHandler) {
    if (!_wsHandlers.has(type)) _wsHandlers.set(type, new Set());
    _wsHandlers.get(type)!.add(handler);
    if (totalSubscribers() === 1) connect();
    return () => {
        _wsHandlers.get(type)?.delete(handler);
        if (totalSubscribers() === 0) disconnect();
    };
}
