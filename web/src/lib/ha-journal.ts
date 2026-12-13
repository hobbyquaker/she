import type { HaAutomationEvent, HaLiveMessage, HaState } from './api.js';

export const HA_JOURNAL_MAX = 1000;
export const HA_JOURNAL_FILTER_MAX = 200;
export type HaJournalType = 'entity_changed' | 'automation_triggered';
interface JournalBase {
    id: number;
    ts: number;
    entityId: string;
    name: string;
}
export type HaJournalEntry =
    | (JournalBase & { type: 'entity_changed'; previous: HaState | null; current: HaState | null })
    | (JournalBase & { type: 'automation_triggered'; event: HaAutomationEvent });

export function haReceivedTime(ts: number): string {
    return new Date(ts).toLocaleTimeString(undefined, {
        hour: '2-digit',
        minute: '2-digit',
        second: '2-digit',
        hour12: false,
        fractionalSecondDigits: 3,
    });
}

/** Newest received first, including each entity of a batch. No snapshots enter this function. */
export function appendHaJournal(feed: HaJournalEntry[], message: HaLiveMessage): HaJournalEntry[] {
    let id = feed[0]?.id ?? 0;
    const rows: HaJournalEntry[] = [];
    if (message.type === 'ha:event') {
        rows.push({
            id: ++id,
            ts: message.ts,
            type: 'automation_triggered',
            entityId: message.event.data.entity_id,
            name: message.event.data.name,
            event: message.event,
        });
    } else {
        for (const change of message.changes) {
            const name = change.current?.attributes.friendly_name ?? change.previous?.attributes.friendly_name;
            rows.push({
                id: ++id,
                ts: message.ts,
                type: 'entity_changed',
                entityId: change.entity_id,
                name: typeof name === 'string' ? name : '',
                previous: change.previous,
                current: change.current,
            });
        }
    }

    return [...rows.reverse(), ...feed].slice(0, HA_JOURNAL_MAX);
}

export function filterHaJournal(feed: HaJournalEntry[], query: string, type: HaJournalType | ''): HaJournalEntry[] {
    const tokens = query.toLowerCase().trim().split(/\s+/).filter(Boolean);

    return feed
        .filter((entry) => {
            const text = `${entry.entityId} ${entry.name}`.toLowerCase();

            return (!type || entry.type === type) && tokens.every((token) => text.includes(token));
        })
        .slice(0, HA_JOURNAL_FILTER_MAX);
}

function sameValue(a: unknown, b: unknown): boolean {
    if (a === b) {
        return true;
    }
    if (a === null || b === null || typeof a !== 'object' || typeof b !== 'object' || Array.isArray(a) !== Array.isArray(b)) {
        return false;
    }
    const left = a as Record<string, unknown>;
    const right = b as Record<string, unknown>;
    const keys = Object.keys(left);

    return keys.length === Object.keys(right).length && keys.every((key) => Object.hasOwn(right, key) && sameValue(left[key], right[key]));
}

/** Top-level attribute changes; nested values are displayed whole and compared structurally. */
export function haAttributeChanges(previous: HaState | null, current: HaState | null) {
    const before = previous?.attributes ?? {};
    const after = current?.attributes ?? {};
    const names = [...new Set([...Object.keys(before), ...Object.keys(after)])].sort();

    return names
        .filter((name) => Object.hasOwn(before, name) !== Object.hasOwn(after, name) || !sameValue(before[name], after[name]))
        .map((name) => ({
            name,
            kind: !Object.hasOwn(before, name) ? 'added' : !Object.hasOwn(after, name) ? 'removed' : 'changed',
            before: Object.hasOwn(before, name) ? before[name] : undefined,
            after: Object.hasOwn(after, name) ? after[name] : undefined,
        }));
}
