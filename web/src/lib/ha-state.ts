import type { HaLiveMessage, HaMessage, HaMetadata, HaSnapshot, HaState } from './api.js';

export interface HaBrowserState {
    metadata: HaMetadata | null;
    entities: HaState[];
    connected: boolean;
    synchronized: boolean;
    loading: boolean;
    error: string;
}

export function initialHaState(): HaBrowserState {
    return { metadata: null, entities: [], connected: false, synchronized: false, loading: true, error: '' };
}

/** Reconcile REST with one ordered WS session. Pending entries hold latest state, never event history. */
export function watchHaState(
    source: {
        load: () => Promise<HaSnapshot>;
        messages: (handler: (message: HaMessage) => void) => () => void;
        connection: (handler: (connected: boolean) => void) => () => void;
    },
    changed: (state: HaBrowserState) => void,
    live?: (message: HaLiveMessage) => void,
) {
    let state = initialHaState();
    let entities = new Map<string, HaState>();
    let revision: number | null = null;
    // REST may be ahead of the ordered WS stream. Do not lose real journal events
    // merely because their entity state is already included in a REST response.
    let streamRevision: number | null = null;
    let epoch = 0;
    let request = 0;
    let stopped = false;
    let liveMetadata: HaMetadata | null = null;
    let pendingFirst: number | null = null;
    let pendingLast: number | null = null;
    // At most one entry per entity, even if REST is slow or unavailable.
    const pending = new Map<string, { revision: number; current: HaState | null }>();

    function publish() {
        state = { ...state, entities: [...entities.values()].sort((a, b) => a.entity_id.localeCompare(b.entity_id)) };
        changed(state);
    }

    function clearPending() {
        pending.clear();
        pendingFirst = pendingLast = null;
    }

    async function refresh() {
        if (stopped) {
            return;
        }

        const id = ++request;
        const session = epoch;

        state = { ...state, synchronized: false, loading: true, error: '' };

        publish();

        try {
            const snapshot = await source.load();
            if (stopped || id !== request || session !== epoch) {
                return;
            }
            // A gap before the buffered suffix cannot be reconstructed from this response.
            if ((revision !== null && snapshot.revision < revision) || (pendingFirst !== null && snapshot.revision < pendingFirst - 1)) {
                state = { ...state, loading: false, error: 'State synchronization interrupted. Refresh to try again.' };
                publish();

                return;
            }

            entities = new Map(snapshot.entities.map((entity) => [entity.entity_id, entity]));
            for (const [entityId, entry] of pending) {
                if (entry.revision <= snapshot.revision) {
                    continue;
                }
                if (entry.current === null) {
                    entities.delete(entityId);
                } else {
                    entities.set(entityId, entry.current);
                }
            }

            revision = Math.max(snapshot.revision, pendingLast ?? 0);

            clearPending();

            state = { ...state, metadata: liveMetadata ?? snapshot, synchronized: state.connected, loading: false };

            publish();
        } catch {
            if (!stopped && id === request && session === epoch) {
                state = { ...state, loading: false, error: 'Could not load Home Assistant state.' };
                publish();
            }
        }
    }

    const unsubscribeMessages = source.messages((message) => {
        if (stopped || !state.connected) {
            return;
        }

        if (message.type === 'ha:event') {
            live?.(message);

            return;
        }

        if (message.type === 'ha:status') {
            liveMetadata = message;
            state = { ...state, metadata: message };
        } else if (message.type === 'ha:snapshot') {
            if (message.revision < Math.max(revision ?? 0, streamRevision ?? 0)) {
                return;
            }

            request++; // A welcome/reconciliation snapshot supersedes in-flight REST, including its metadata.
            revision = message.revision;
            streamRevision = Math.max(streamRevision ?? 0, message.revision);

            clearPending();

            entities = new Map(message.entities.map((entity) => [entity.entity_id, entity]));
            liveMetadata = message;
            state = { ...state, metadata: message, synchronized: true, loading: false, error: '' };
        } else {
            if (streamRevision !== null && message.revision <= streamRevision) {
                return;
            }

            streamRevision = message.revision;
            live?.(message);

            if (revision !== null && message.revision <= revision) {
                return;
            }

            if (revision !== null && message.revision === revision + 1 && state.synchronized) {
                for (const change of message.changes) {
                    if (change.current === null) {
                        entities.delete(change.entity_id);
                    } else {
                        entities.set(change.entity_id, change.current);
                    }
                }
                revision = message.revision;
            } else {
                if (pendingLast !== null && message.revision <= pendingLast) {
                    return;
                }

                if (pendingLast !== null && message.revision !== pendingLast + 1) {
                    clearPending();
                }

                pendingFirst ??= message.revision;
                pendingLast = message.revision;

                for (const change of message.changes) {
                    pending.set(change.entity_id, { revision: message.revision, current: change.current });
                }

                state = { ...state, synchronized: false };
                if (!state.loading) {
                    void refresh();
                }
            }
        }

        publish();
    });

    const unsubscribeConnection = source.connection((connected) => {
        if (stopped) {
            return;
        }

        epoch++;
        request++;
        revision = null;
        streamRevision = null;
        liveMetadata = null;

        clearPending();

        state = { ...state, connected, synchronized: false, loading: false, error: '' };

        publish();

        // Also allow an initial REST-only view when the browser WebSocket is unavailable.
        if (connected || state.metadata === null) {
            void refresh();
        }
    });

    return {
        refresh,
        destroy() {
            if (stopped) {
                return;
            }

            stopped = true;
            request++;

            unsubscribeMessages();
            unsubscribeConnection();
            clearPending();
        },
    };
}

export function haFriendlyName(entity: HaState): string {
    const name = entity.attributes.friendly_name;

    return typeof name === 'string' ? name : '';
}

export function filterHaEntities(entities: HaState[], query: string): HaState[] {
    const tokens = query.toLowerCase().trim().split(/\s+/).filter(Boolean);

    return entities.filter((entity) => {
        const text = `${entity.entity_id} ${haFriendlyName(entity)}`.toLowerCase();

        return tokens.every((token) => text.includes(token));
    });
}
