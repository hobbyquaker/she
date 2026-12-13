'use strict';

const fs = require('fs');
const path = require('path');
const vm = require('vm');

const WEB = path.resolve(__dirname, '../../web');
let ts;
try {
    ts = require(require.resolve('typescript', { paths: [WEB] }));
} catch {
    // Like the Svelte routing tests, frontend model tests require web's optional development deps.
}

(ts ? describe : describe.skip)('Home Assistant browser state — actual frontend TypeScript', () => {
    let watchHaState, initialHaState, filterHaEntities, haFriendlyName;
    let appendHaJournal, filterHaJournal, haAttributeChanges, haReceivedTime;
    let haRowOffsets, haVisibleRows;
    let source, emit, connection, view, browser, pending, journal, live;
    const entity = (id = 'light.desk', state = 'on', name = 'Desk') => ({
        entity_id: id,
        state,
        attributes: { friendly_name: name },
        last_changed: '2026-12-12T12:00:00Z',
        last_updated: '2026-12-12T12:00:00Z',
        context: { id: 'ctx', parent_id: null, user_id: null },
    });
    const metadata = (overrides = {}) => ({ configured: true, status: 'ready', eventStatus: 'ready', eventError: null, ...overrides });
    const snapshot = (revision = 1, entities = [entity()], overrides = {}) => ({ ...metadata(), revision, entities, ...overrides });
    const batch = (revision, current, id = current?.entity_id ?? 'light.desk') => ({
        type: 'ha:entities',
        configured: true,
        revision,
        ts: Date.now(),
        changes: [{ entity_id: id, current, previous: null }],
    });
    const settle = async () => {
        await Promise.resolve();
        await Promise.resolve();
    };
    const automation = (id = 'automation.evening', name = 'Evening') => ({
        type: 'ha:event',
        configured: true,
        ts: Date.parse('2026-12-12T12:00:01.123Z'),
        event: {
            event_type: 'automation_triggered',
            data: { entity_id: id, name },
            origin: 'LOCAL',
            time_fired: '2026-12-12T12:00:00Z',
            context: { id: 'trigger', parent_id: null, user_id: null },
        },
    });

    beforeAll(() => {
        const code = ts.transpileModule(fs.readFileSync(path.join(WEB, 'src/lib/ha-state.ts'), 'utf8'), {
            compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
        }).outputText;
        const exports = {};
        vm.runInNewContext(code, { exports });
        ({ watchHaState, initialHaState, filterHaEntities, haFriendlyName } = exports);
        const journalCode = ts.transpileModule(fs.readFileSync(path.join(WEB, 'src/lib/ha-journal.ts'), 'utf8'), {
            compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
        }).outputText;
        const journalExports = {};
        vm.runInNewContext(journalCode, { exports: journalExports });
        ({ appendHaJournal, filterHaJournal, haAttributeChanges, haReceivedTime } = journalExports);
        const virtualCode = ts.transpileModule(fs.readFileSync(path.join(WEB, 'src/lib/ha-virtual.ts'), 'utf8'), {
            compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
        }).outputText;
        const virtualExports = {};
        vm.runInNewContext(virtualCode, { exports: virtualExports });
        ({ haRowOffsets, haVisibleRows } = virtualExports);
    });

    beforeEach(() => {
        pending = [];
        journal = [];
        live = [];
        view = initialHaState();
        source = {
            load: jest.fn(() => new Promise((resolve, reject) => pending.push({ resolve, reject }))),
            messages: jest.fn((handler) => {
                emit = handler;

                return jest.fn();
            }),
            connection: jest.fn((handler) => {
                connection = handler;
                handler(true);

                return jest.fn();
            }),
        };
        browser = watchHaState(
            source,
            (next) => {
                view = next;
            },
            (message) => {
                live.push(message);
                journal = appendHaJournal(journal, message);
            },
        );
    });

    afterEach(() => browser.destroy());

    it('lets WS welcome and later metadata supersede in-flight REST without regressing entities or status', async () => {
        emit({ type: 'ha:snapshot', ...snapshot(4) });
        emit(batch(5, entity('light.desk', 'off')));
        emit({ type: 'ha:status', ...metadata({ status: 'stale', eventStatus: 'error', eventError: 'subscription_rejected' }) });
        pending[0].resolve(snapshot(1));
        await settle();
        expect(view.entities[0].state).toBe('off');
        expect(view.metadata).toMatchObject({ status: 'stale', eventStatus: 'error' });
        expect(view.loading).toBe(false);
    });

    it('reconciles live changes during REST-only hydration and keeps the last WS metadata', async () => {
        emit(batch(2, entity('light.desk', 'off')));
        emit(batch(3, entity('sensor.new', '12', 'Kitchen temperature')));
        emit(batch(4, null));
        emit({ type: 'ha:status', ...metadata({ eventStatus: 'error', eventError: 'timeout' }) });
        pending[0].resolve(snapshot(1));
        await settle();
        expect(view.entities).toEqual([entity('sensor.new', '12', 'Kitchen temperature')]);
        expect(view.metadata.eventStatus).toBe('error');
        expect(view.synchronized).toBe(true);
        // Duplicate/old frames must not resurrect the deleted entity.
        emit(batch(3, entity()));
        expect(view.entities).toHaveLength(1);
        emit(batch(5, entity('sensor.new', '13', 'Kitchen temperature')));
        expect(view.entities[0].state).toBe('13');
    });

    it('does not reapply changes already included in a newer REST snapshot', async () => {
        emit(batch(2, entity('light.desk', 'off')));
        pending[0].resolve(snapshot(3, [entity('light.desk', 'newer')]));
        await settle();
        expect(view.entities[0].state).toBe('newer');
    });

    it('keeps only the latest pending state per entity during a slow refresh', async () => {
        emit({ type: 'ha:snapshot', ...snapshot(1) });
        void browser.refresh();
        emit(batch(2, entity('light.desk', 'off')));
        emit(batch(3, entity('light.desk', 'on')));
        emit(batch(4, entity('light.desk', 'final')));
        pending[1].resolve(snapshot(1));
        await settle();
        expect(view.entities).toEqual([entity('light.desk', 'final')]);
        expect(view.synchronized).toBe(true);
    });

    it('marks revision gaps unsynchronized, resnapshots, and refuses an insufficient baseline', async () => {
        emit({ type: 'ha:snapshot', ...snapshot(1) });
        emit(batch(4, entity('light.desk', 'off')));
        expect(view.synchronized).toBe(false);
        expect(source.load).toHaveBeenCalledTimes(2);
        pending[1].resolve(snapshot(1));
        await settle();
        expect(view.entities[0].state).toBe('on');
        expect(view.error).toContain('synchronization interrupted');
        expect(view.synchronized).toBe(false);
        void browser.refresh();
        pending[2].resolve(snapshot(3));
        await settle();
        expect(view.entities[0].state).toBe('off');
        expect(view.synchronized).toBe(true);
        expect(view.error).toBe('');
    });

    it('replaces all entities on authoritative reconciliation, including missing/deleted entities', () => {
        emit({ type: 'ha:snapshot', ...snapshot(1, [entity(), entity('sensor.gone')]) });
        emit({ type: 'ha:snapshot', ...snapshot(2, [entity('sensor.new')]) });
        expect(view.entities.map((value) => value.entity_id)).toEqual(['sensor.new']);
        emit({ type: 'ha:snapshot', ...snapshot(1, [entity()]) });
        expect(view.entities.map((value) => value.entity_id)).toEqual(['sensor.new']);
        emit({ type: 'ha:snapshot', ...snapshot(3, []) });
        expect(view.entities).toEqual([]);
    });

    it('retains but marks offline cache stale, ignores old requests, and accepts reset revisions after restart', async () => {
        emit({ type: 'ha:snapshot', ...snapshot(50) });
        void browser.refresh();
        connection(false);
        expect(view.connected).toBe(false);
        expect(view.synchronized).toBe(false);
        expect(view.entities).toHaveLength(1);
        pending[1].resolve(snapshot(51, []));
        await settle();
        expect(view.entities).toHaveLength(1);
        connection(true);
        emit({ type: 'ha:snapshot', ...snapshot(1, [entity('sensor.restarted')]) });
        pending[2].resolve(snapshot(50));
        await settle();
        expect(view.entities.map((value) => value.entity_id)).toEqual(['sensor.restarted']);
        expect(view.connected && view.synchronized).toBe(true);
    });

    it('allows a REST-only offline view without claiming it is live; errors remain recoverable', async () => {
        connection(false);
        pending.at(-1).resolve(snapshot());
        await settle();
        expect(view.entities).toHaveLength(1);
        expect(view.connected).toBe(false);
        expect(view.synchronized).toBe(false);
        void browser.refresh();
        pending.at(-1).reject(new Error('private transport diagnostic'));
        await settle();
        expect(view.error).toBe('Could not load Home Assistant state.');
        expect(view.entities).toHaveLength(1);
        connection(true);
        emit({ type: 'ha:snapshot', ...snapshot() });
        expect(view.error).toBe('');
    });

    it('shows configured but invalid/offline metadata independently of MQTT and sheDB', async () => {
        pending[0].resolve(snapshot(0, [], { status: 'stale', eventStatus: 'stale' }));
        await settle();
        expect(view.metadata).toMatchObject({ configured: true, status: 'stale' });
        emit({ type: 'ha:snapshot', ...snapshot(0, [], { configured: false, status: 'disabled', eventStatus: 'disabled' }) });
        expect(view.metadata.configured).toBe(false);
    });

    it('cancels subscriptions and ignores late replies/frames after page teardown', async () => {
        browser.destroy();
        pending[0].resolve(snapshot());
        emit({ type: 'ha:snapshot', ...snapshot() });
        connection(true);
        await browser.refresh();
        await settle();
        expect(view.entities).toEqual([]);
        expect(source.messages.mock.results[0].value).toHaveBeenCalledTimes(1);
        expect(source.connection.mock.results[0].value).toHaveBeenCalledTimes(1);
        expect(source.load).toHaveBeenCalledTimes(1);
    });

    it('searches entity IDs and friendly names case-insensitively with multiple tokens', () => {
        const entities = [entity(), entity('sensor.room', '12', 'Kitchen temperature'), entity('sensor.no_name', '0', 42)];
        expect(filterHaEntities(entities, 'KITCHEN sensor')).toEqual([entities[1]]);
        expect(filterHaEntities(entities, 'light.desk')).toEqual([entities[0]]);
        expect(filterHaEntities(entities, '   ')).toEqual(entities);
        expect(filterHaEntities(entities, 'missing')).toEqual([]);
        expect(haFriendlyName(entities[2])).toBe('');
    });

    it('never journals REST, welcome or reconnect hydration, including authoritative deletions', async () => {
        pending[0].resolve(snapshot(1));
        await settle();
        emit({ type: 'ha:snapshot', ...snapshot(2, [entity('sensor.new')]) });
        emit({ type: 'ha:status', ...metadata({ status: 'stale' }) });
        connection(false);
        connection(true);
        emit({ type: 'ha:snapshot', ...snapshot(1, []) });
        expect(journal).toEqual([]);
        expect(live).toEqual([]);
    });

    it('journals each real entity change and native automation payload with correct receipt and HA times', () => {
        emit({ type: 'ha:snapshot', ...snapshot(1) });
        const changed = batch(2, entity('light.desk', 'off'));
        changed.changes[0].previous = entity();
        emit(changed);
        emit(automation());
        expect(journal.map((row) => row.type)).toEqual(['automation_triggered', 'entity_changed']);
        expect(journal[0]).toMatchObject({
            entityId: 'automation.evening',
            name: 'Evening',
            ts: Date.parse('2026-12-12T12:00:01.123Z'),
            event: { time_fired: '2026-12-12T12:00:00Z' },
        });
        expect(journal[1]).toMatchObject({ entityId: 'light.desk', name: 'Desk', previous: { state: 'on' }, current: { state: 'off' } });
        const removed = batch(3, null);
        removed.changes[0].previous = entity('light.desk', 'off');
        emit(removed);
        expect(journal[0]).toMatchObject({ current: null, previous: { state: 'off' }, name: 'Desk' });
        emit(batch(4, entity('sensor.added', '12', 'New sensor')));
        expect(journal[0]).toMatchObject({ current: { state: '12' }, previous: null, name: 'New sensor' });
    });

    it('rejects duplicate/out-of-order live batches while retaining events during REST hydration and refresh', async () => {
        emit(batch(2, entity('light.desk', 'off')));
        emit(batch(2, entity()));
        emit(batch(1, entity()));
        expect(journal).toHaveLength(1);
        pending[0].resolve(snapshot(4));
        await settle();
        // REST is ahead of the ordered stream: these are still genuine events, not synthetic state diffs.
        emit(batch(3, entity('light.desk', 'newer')));
        emit(batch(4, null));
        expect(journal).toHaveLength(3);
        expect(view.entities[0].state).toBe('on'); // the newer REST snapshot stays authoritative
        void browser.refresh();
        emit(batch(5, entity('light.desk', 'final')));
        emit(batch(5, entity()));
        pending[1].resolve(snapshot(4));
        await settle();
        expect(journal).toHaveLength(4);
        expect(view.entities[0].state).toBe('final');
        emit({ type: 'ha:snapshot', ...snapshot(6) });
        emit(batch(5, null));
        expect(journal).toHaveLength(4);
    });

    it('preserves the journal across reconnect but resets revision tracking, and stops collecting on teardown', () => {
        emit({ type: 'ha:snapshot', ...snapshot(50) });
        emit(batch(51, entity('light.desk', 'off')));
        connection(false);
        emit(automation()); // frames outside a connected session are ignored
        expect(journal).toHaveLength(1);
        connection(true);
        emit({ type: 'ha:snapshot', ...snapshot(1) });
        emit(batch(2, entity()));
        emit(automation());
        expect(journal).toHaveLength(3);
        browser.destroy();
        emit(automation());
        emit(batch(3, null));
        expect(journal).toHaveLength(3);
        expect(source.messages).toHaveBeenCalledTimes(1);
        expect(source.messages.mock.results[0].value).toHaveBeenCalledTimes(1);
    });

    it('caps raw history at 1000, filtered results at 200, and rebuilds ID/name/type filters from raw history', () => {
        let feed = [];
        for (let i = 0; i < 1250; i++) {
            const message = i % 2 === 0 ? automation('automation.evening', 'Evening lights') : batch(i, entity('light.desk', String(i)));
            feed = appendHaJournal(feed, message);
        }
        expect(feed).toHaveLength(1000);
        expect(feed[0].id).toBe(1250);
        expect(feed.at(-1).id).toBe(251);
        const all = filterHaJournal(feed, '', '');
        expect(all).toHaveLength(200);
        expect(all.map((row) => row.id)).toEqual(feed.slice(0, 200).map((row) => row.id));
        expect(filterHaJournal(feed, 'EVENING automation', 'automation_triggered')).toHaveLength(200);
        expect(filterHaJournal(feed, 'Desk', 'entity_changed')).toHaveLength(200);
        expect(filterHaJournal(feed, 'Desk', 'automation_triggered')).toEqual([]);
        expect(filterHaJournal(feed, 'missing', '')).toEqual([]);
        expect(filterHaJournal(feed, '', 'automation_triggered').every((row) => row.type === 'automation_triggered')).toBe(true);
        expect(filterHaJournal([], '', '')).toEqual([]);
    });

    it('caps a single large entity batch and assigns stable unique newest-first row IDs', () => {
        const message = batch(1, entity());
        message.changes = Array.from({ length: 1200 }, (_unused, i) => ({ entity_id: `sensor.${i}`, current: entity(`sensor.${i}`), previous: null }));
        const feed = appendHaJournal([], message);
        expect(feed).toHaveLength(1000);
        expect(new Set(feed.map((row) => row.id)).size).toBe(1000);
        expect(feed[0].entityId).toBe('sensor.1199');
        expect(feed.at(-1).entityId).toBe('sensor.200');
    });

    it('shows added, removed and nested attribute changes without confusing key order or null with absence', () => {
        const previous = { ...entity(), attributes: { gone: true, stable: { a: 1, b: [2, 3] }, changed: { value: 1 }, nil: null } };
        const current = { ...entity(), attributes: { added: null, stable: { b: [2, 3], a: 1 }, changed: { value: 2 } } };
        expect(haAttributeChanges(previous, current)).toEqual([
            { name: 'added', kind: 'added', before: undefined, after: null },
            { name: 'changed', kind: 'changed', before: { value: 1 }, after: { value: 2 } },
            { name: 'gone', kind: 'removed', before: true, after: undefined },
            { name: 'nil', kind: 'removed', before: null, after: undefined },
        ]);
        expect(haAttributeChanges(entity(), entity())).toEqual([]);
        expect(haAttributeChanges(null, entity())[0].kind).toBe('added');
        expect(haAttributeChanges(entity(), null)[0].kind).toBe('removed');
    });

    it('formats complete local receipt times, not just fractional seconds', () => {
        const ts = Date.parse('2026-12-12T12:34:56.123Z');
        expect(haReceivedTime(ts)).toBe(
            new Date(ts).toLocaleTimeString(undefined, {
                hour: '2-digit',
                minute: '2-digit',
                second: '2-digit',
                hour12: false,
                fractionalSecondDigits: 3,
            }),
        );
        expect(haReceivedTime(ts).length).toBeGreaterThan(3);
    });

    it('virtualizes a large entity list with bounded visible rows at the start, middle and end', () => {
        const ids = Array.from({ length: 10000 }, (_, index) => `sensor.${index}`);
        const offsets = haRowOffsets(ids, new Map());
        expect(offsets).toHaveLength(10001);
        expect(haVisibleRows(offsets, 0, 540)).toEqual({ start: 0, end: 16, top: 0, total: 540000 });
        expect(haVisibleRows(offsets, 270000, 540)).toEqual({ start: 4995, end: 5016, top: 269730, total: 540000 });
        expect(haVisibleRows(offsets, 540000, 540)).toEqual({ start: 9985, end: 10000, top: 539190, total: 540000 });
    });

    it('keeps a tall expanded entity rendered while scrolling within its measured details', () => {
        const offsets = haRowOffsets(['light.first', 'light.expanded', 'light.last'], new Map([['light.expanded', 2000]]));
        expect(offsets).toEqual([0, 54, 2054, 2108]);
        expect(haVisibleRows(offsets, 1000, 300, 0)).toEqual({ start: 1, end: 2, top: 54, total: 2108 });
        const collapsed = haRowOffsets(['light.first', 'light.expanded', 'light.last'], new Map([['light.expanded', 54]]));
        expect(haVisibleRows(collapsed, 1000, 100, 0)).toEqual({ start: 1, end: 3, top: 54, total: 162 });
    });

    it('handles empty, filtered, resized and reordered virtual lists without stale index-based heights', () => {
        expect(haVisibleRows([0], 500, 300)).toEqual({ start: 0, end: 0, top: 0, total: 0 });
        const heights = new Map([['sensor.large', 300]]);
        expect(haRowOffsets(['sensor.large', 'sensor.small'], heights)).toEqual([0, 300, 354]);
        expect(haRowOffsets(['sensor.small', 'sensor.large'], heights)).toEqual([0, 54, 354]);
        expect(haRowOffsets(['sensor.small'], heights)).toEqual([0, 54]);
        expect(haRowOffsets(['sensor.large'], new Map())).toEqual([0, 54]);
    });

    it('does not display inherited object properties as previous values of added attributes', () => {
        const current = { ...entity(), attributes: JSON.parse('{"__proto__":{"value":1},"constructor":"attribute"}') };
        expect(haAttributeChanges({ ...entity(), attributes: {} }, current)).toEqual([
            { name: '__proto__', kind: 'added', before: undefined, after: { value: 1 } },
            { name: 'constructor', kind: 'added', before: undefined, after: 'attribute' },
        ]);
    });
});

(ts ? describe : describe.skip)('browser WebSocket connection lifecycle', () => {
    it('opts into HA on demand, restores it after reconnect and unsubscribes when the last consumer leaves', () => {
        jest.useFakeTimers();
        try {
            const sockets = [];
            class FakeSocket {
                static OPEN = 1;
                constructor() {
                    this.readyState = 0;
                    this.messages = [];
                    sockets.push(this);
                }
                send(message) {
                    this.messages.push(JSON.parse(message));
                }
                open() {
                    this.readyState = 1;
                    this.onopen();
                }
                close() {
                    this.readyState = 3;
                    this.onclose();
                }
            }
            const code = ts.transpileModule(fs.readFileSync(path.join(WEB, 'src/lib/ws.ts'), 'utf8'), {
                compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
            }).outputText;
            const exports = {};
            vm.runInNewContext(code, {
                exports,
                WebSocket: FakeSocket,
                location: { protocol: 'http:', host: 'localhost' },
                fetch: () => Promise.resolve({ ok: true, json: () => Promise.resolve([]) }),
                setTimeout,
                clearTimeout,
            });
            const stopConnection = exports.subscribeConnection(() => {});
            sockets[0].open();
            expect(sockets[0].messages).not.toContainEqual({ type: 'ha:subscribe' });
            const first = jest.fn();
            const stopFirst = exports.subscribeHa(first);
            const second = jest.fn();
            const stopSecond = exports.subscribeHa(second);
            expect(sockets[0].messages.filter((message) => message.type === 'ha:subscribe')).toHaveLength(1);
            sockets[0].onmessage({ data: JSON.stringify({ type: 'ha:snapshot', entities: [] }) });
            expect(first).toHaveBeenCalledTimes(1);
            expect(second).toHaveBeenCalledTimes(1);
            stopFirst();
            sockets[0].close();
            jest.advanceTimersByTime(3000);
            sockets[1].open();
            expect(sockets[1].messages).toContainEqual({ type: 'ha:subscribe' });
            stopSecond();
            expect(sockets[1].messages.at(-1)).toEqual({ type: 'ha:unsubscribe' });
            sockets[1].onmessage({ data: JSON.stringify({ type: 'ha:event' }) });
            expect(second).toHaveBeenCalledTimes(1);
            stopConnection();
            jest.advanceTimersByTime(6000);
            expect(sockets).toHaveLength(2);
        } finally {
            jest.useRealTimers();
        }
    });

    it('reports immediate availability, disconnect and reconnect, and releases lifecycle-only subscriptions', () => {
        jest.useFakeTimers();
        try {
            const sockets = [];
            class FakeSocket {
                static OPEN = 1;
                constructor() {
                    this.readyState = 0;
                    sockets.push(this);
                }
                send() {}
                open() {
                    this.readyState = 1;
                    this.onopen();
                }
                close() {
                    this.readyState = 3;
                    this.onclose();
                }
            }
            const code = ts.transpileModule(fs.readFileSync(path.join(WEB, 'src/lib/ws.ts'), 'utf8'), {
                compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
            }).outputText;
            const exports = {};
            vm.runInNewContext(code, {
                exports,
                WebSocket: FakeSocket,
                location: { protocol: 'http:', host: 'localhost' },
                fetch: () => Promise.resolve({ ok: true, json: () => Promise.resolve([]) }),
                setTimeout,
                clearTimeout,
            });
            const states = [];
            const unsubscribe = exports.subscribeConnection((connected) => states.push(connected));
            expect(states).toEqual([false]);
            expect(sockets).toHaveLength(1);
            sockets[0].open();
            expect(states).toEqual([false, true]);
            const lateStates = [];
            const removeLate = exports.subscribeConnection((connected) => lateStates.push(connected));
            expect(lateStates).toEqual([true]);
            sockets[0].close();
            expect(states).toEqual([false, true, false]);
            jest.advanceTimersByTime(3000);
            expect(sockets).toHaveLength(2);
            sockets[1].open();
            expect(states).toEqual([false, true, false, true]);
            removeLate();
            unsubscribe();
            jest.advanceTimersByTime(6000);
            expect(sockets[1].readyState).toBe(3);
            expect(sockets).toHaveLength(2);
            expect(states).toEqual([false, true, false, true]);
        } finally {
            jest.useRealTimers();
        }
    });
});
