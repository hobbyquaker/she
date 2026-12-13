<script lang="ts">
    import { fetchHaState, type HaMessage } from '../lib/api.js';
    import { subscribeConnection, subscribeHa } from '../lib/ws.js';
    import { filterHaEntities, haFriendlyName, initialHaState, watchHaState } from '../lib/ha-state.js';
    import { appendHaJournal, filterHaJournal, haAttributeChanges, haReceivedTime, type HaJournalEntry, type HaJournalType } from '../lib/ha-journal.js';
    import { haRowOffsets, haVisibleRows } from '../lib/ha-virtual.js';

    let { active = true }: { active?: boolean } = $props();
    let view = $state(initialHaState());
    let query = $state('');
    let refresh = $state<(() => Promise<void>) | null>(null);
    let journal = $state<HaJournalEntry[]>([]);
    let journalQuery = $state('');
    let journalType = $state<HaJournalType | ''>('');
    let journalOpen = $state(true);
    let journalHeight = $state(240);
    let stopResize = () => {};
    const journalRows = $derived(filterHaJournal(journal, journalQuery, journalType));
    const filtered = $derived(filterHaEntities(view.entities, query));
    let entityList: HTMLDivElement;
    let scrollTop = $state(0);
    let containerHeight = $state(300);
    let containerWidth = $state(0);
    let rowHeights = $state(new Map<string, number>());
    let expanded = $state(new Set<string>());
    const offsets = $derived(haRowOffsets(filtered.map((entity) => entity.entity_id), rowHeights));
    const visible = $derived(haVisibleRows(offsets, scrollTop, containerHeight));

    $effect(() => {
        void query;
        scrollTop = 0;
        if (entityList) {
            entityList.scrollTop = 0;
        }
    });

    $effect(() => {
        // Wrapping and expanded details can change height when the viewport width changes.
        void containerWidth;
        rowHeights = new Map();
    });

    function measureEntity(node: HTMLDetailsElement, id: string) {
        const measure = () => {
            const height = node.getBoundingClientRect().height;
            if (height > 0 && Math.abs((rowHeights.get(id) ?? 0) - height) > 0.5) {
                const next = new Map(rowHeights);
                next.set(id, height);
                rowHeights = next;
            }
        };
        const observer = new ResizeObserver(measure);
        observer.observe(node);

        return { destroy: () => observer.disconnect() };
    }

    function toggleEntity(id: string, open: boolean) {
        if (expanded.has(id) === open) {
            return;
        }

        const next = new Set(expanded);
        if (open) {
            next.add(id);
        } else {
            next.delete(id);
        }
        expanded = next;
    }

    const current = $derived(view.connected && view.synchronized && view.metadata?.status === 'ready');
    const eventsCurrent = $derived(view.connected && view.metadata?.eventStatus === 'ready');
    const eventErrors = {
        subscription_rejected: 'Home Assistant rejected the automation event subscription. Check token permissions.',
        timeout: 'Home Assistant did not acknowledge the automation event subscription.',
    };

    $effect(() => {
        if (!active) {
            return;
        }

        const browser = watchHaState({
            load: fetchHaState,
            messages: (handler) => subscribeHa((message) => handler(message as HaMessage)),
            connection: subscribeConnection,
        }, (state) => { view = state; }, (message) => { journal = appendHaJournal(journal, message); });
        refresh = browser.refresh;

        return () => {
            browser.destroy();
            stopResize();
            refresh = null;
        };
    });

    function resizeJournal(height: number) {
        journalHeight = Math.max(80, Math.min(800, height));
    }

    function startResize(event: PointerEvent) {
        if (event.button !== 0) {
            return;
        }
        event.preventDefault();
        stopResize();
        const startY = event.clientY;
        const startHeight = journalHeight;
        const move = (next: PointerEvent) => resizeJournal(startHeight + startY - next.clientY);
        stopResize = () => {
            document.removeEventListener('pointermove', move);
            document.removeEventListener('pointerup', stopResize);
            document.removeEventListener('pointercancel', stopResize);
        };
        document.addEventListener('pointermove', move);
        document.addEventListener('pointerup', stopResize);
        document.addEventListener('pointercancel', stopResize);
    }

    function resizeKey(event: KeyboardEvent) {
        if (!['ArrowUp', 'ArrowDown', 'Home', 'End'].includes(event.key)) {
            return;
        }
        event.preventDefault();
        if (event.key === 'Home') {
            resizeJournal(80);
        } else if (event.key === 'End') {
            resizeJournal(800);
        } else {
            resizeJournal(journalHeight + (event.key === 'ArrowUp' ? 20 : -20));
        }
    }

</script>

<section class="ha-page" aria-label="Home Assistant">
    <header class="toolbar">
        <h1>Home Assistant</h1>
        <span class="count">{filtered.length} / {view.entities.length} entities</span>
        <span class="spacer"></span>
        <button onclick={() => refresh?.()} disabled={view.loading}>Refresh</button>
    </header>

    <div class="statuses" role="status">
        <span class="badge" class:ok={view.connected}>Browser: {view.connected ? 'connected' : 'offline / reconnecting'}</span>
        <span class="badge" class:ok={current}>
            HA states: {view.metadata?.status ?? 'loading'}{#if !current && view.metadata?.status === 'ready'} (not live){/if}
        </span>
        <span class="badge" class:ok={eventsCurrent}>
            Automation events: {view.metadata?.eventStatus ?? 'loading'}{#if !view.connected && view.metadata?.eventStatus === 'ready'} (not live){/if}
        </span>
    </div>

    {#if view.error}
        <p class="notice error" role="alert">{view.error}</p>
    {/if}
    {#if view.metadata?.configured === false}
        <p class="notice">Home Assistant is not configured. Add <code>homeAssistant</code> to the daemon configuration and restart she.</p>
    {:else if !current}
        <p class="notice">
            {#if view.entities.length}
                <strong>Stale cache — these states are not confirmed current.</strong>
            {:else if view.loading || view.metadata?.status === 'loading'}
                Waiting for a complete Home Assistant snapshot.
            {:else}
                No synchronized Home Assistant states are available.
            {/if}
            {#if !view.connected}
                The browser is not receiving live daemon updates.
            {:else if view.loading || !view.synchronized}
                Synchronizing with the daemon.
            {:else if view.metadata?.status === 'stale'}
                Check the HA connection, configuration and token secret; configuration changes require a daemon restart.
            {/if}
        </p>
    {/if}
    {#if view.metadata?.eventError}
        <p class="notice error">
            {eventErrors[view.metadata.eventError]}
            States and actions are independent. Events will be retried on the next HA reconnect.
        </p>
    {/if}

    <div class="search">
        <label for="ha-entity-search">Search entities</label>
        <input id="ha-entity-search" type="search" placeholder="Entity ID or friendly name…" bind:value={query} />
    </div>

    <div class="entity-list" aria-label="Home Assistant entities" aria-busy={view.loading}
        bind:this={entityList} bind:clientHeight={containerHeight} bind:clientWidth={containerWidth}
        onscroll={(event) => { scrollTop = event.currentTarget.scrollTop; }}>
        {#if !filtered.length}
            <p class="empty">
                {#if view.entities.length}No entities match your search.
                {:else if current}Home Assistant has no entities.
                {:else if view.loading}Loading entities…
                {:else}No cached entities.{/if}
            </p>
        {/if}
        <div class="entity-space" style:height={`${visible.total}px`}>
            <div class="entity-rows" style:top={`${visible.top}px`}>
                {#each filtered.slice(visible.start, visible.end) as entity (entity.entity_id)}
                    <details class="entity" use:measureEntity={entity.entity_id} open={expanded.has(entity.entity_id)}
                        ontoggle={(event) => toggleEntity(entity.entity_id, event.currentTarget.open)}>
                        <summary>
                            <span class="identity">
                                <code>{entity.entity_id}</code>
                                {#if haFriendlyName(entity)}<span class="name">{haFriendlyName(entity)}</span>{/if}
                            </span>
                            <span class="state" class:unavailable={entity.state === 'unavailable' || entity.state === 'unknown'}>{entity.state}</span>
                        </summary>
                        {#if expanded.has(entity.entity_id)}
                            <div class="entity-detail">
                                <dl>
                                    <dt>Last changed (HA)</dt><dd><time datetime={entity.last_changed}>{entity.last_changed}</time></dd>
                                    <dt>Last updated (HA)</dt><dd><time datetime={entity.last_updated}>{entity.last_updated}</time></dd>
                                </dl>
                                <h2>Attributes</h2>
                                <pre>{JSON.stringify(entity.attributes, null, 2)}</pre>
                                <h2>Context</h2>
                                <pre>{JSON.stringify(entity.context, null, 2)}</pre>
                            </div>
                        {/if}
                    </details>
                {/each}
            </div>
        </div>
    </div>

    <section class="journal-panel" style={journalOpen ? `height: ${journalHeight}px` : undefined} aria-label="HA live journal">
        {#if journalOpen}
            <div class="journal-resize" role="slider" tabindex="0" aria-label="Resize live journal (arrow keys, Home or End)"
                aria-orientation="vertical" aria-controls="ha-journal-body" aria-valuemin={80} aria-valuemax={800}
                aria-valuenow={journalHeight} onpointerdown={startResize} onkeydown={resizeKey}></div>
        {/if}
        <div class="journal-toolbar">
            <button class="journal-toggle" aria-expanded={journalOpen} aria-controls="ha-journal-body"
                onclick={() => { stopResize(); journalOpen = !journalOpen; }}>
                {journalOpen ? '▾' : '▸'} Live journal
            </button>
            <label class="sr-only" for="ha-journal-search">Filter journal by entity or automation ID/name</label>
            <input id="ha-journal-search" type="search" placeholder="Entity or automation ID/name…" bind:value={journalQuery} />
            <label class="sr-only" for="ha-journal-type">Journal event type</label>
            <select id="ha-journal-type" bind:value={journalType}>
                <option value="">All event types</option>
                <option value="entity_changed">Entity changes</option>
                <option value="automation_triggered">Automation triggers</option>
            </select>
            <span class="count">{journalRows.length} / {journal.length}</span>
            <button onclick={() => { journal = []; }} disabled={!journal.length}>Clear</button>
        </div>
        {#if journalOpen}
            <div id="ha-journal-body" class="journal-body">
                <p class="journal-hint">Newest first · daemon receipt time (local) · live events only</p>
                {#if !journalRows.length}
                    <p class="empty">{journal.length ? 'No events match these filters.' : 'Waiting for live entity changes or automation triggers…'}</p>
                {/if}
                {#each journalRows as row (row.id)}
                    <details class="journal-entry">
                        <summary>
                            <time class="journal-time" datetime={new Date(row.ts).toISOString()} title={`Received by daemon: ${new Date(row.ts).toISOString()}`}>{haReceivedTime(row.ts)}</time>
                            <span class="journal-kind">{row.type === 'automation_triggered' ? 'automation_triggered' : 'entity change'}</span>
                            <span class="identity"><code>{row.entityId}</code>{#if row.name}<span class="name">{row.name}</span>{/if}</span>
                            {#if row.type === 'entity_changed'}
                                <span class="journal-change">
                                    {row.previous?.state ?? '∅'} → {row.current?.state ?? '∅'}
                                    {#if row.previous === null}<span class="name"> (added)</span>
                                    {:else if row.current === null}<span class="name"> (removed)</span>
                                    {:else if row.previous.state === row.current.state}<span class="name"> (attributes / metadata)</span>{/if}
                                </span>
                            {/if}
                        </summary>
                        <div class="entity-detail">
                            <p>Received by daemon: <time datetime={new Date(row.ts).toISOString()}>{new Date(row.ts).toISOString()}</time></p>
                            {#if row.type === 'automation_triggered'}
                                <p>Triggered in HA: <time datetime={row.event.time_fired}>{row.event.time_fired}</time></p>
                                <pre>{JSON.stringify(row.event, null, 2)}</pre>
                            {:else}
                                {@const attributes = haAttributeChanges(row.previous, row.current)}
                                <h2>Attribute changes</h2>
                                {#if attributes.length}
                                    <dl class="attribute-changes">
                                        {#each attributes as attribute (attribute.name)}
                                            <dt>{attribute.name} ({attribute.kind})</dt>
                                            <dd>{JSON.stringify(attribute.before) ?? '∅'} → {JSON.stringify(attribute.after) ?? '∅'}</dd>
                                        {/each}
                                    </dl>
                                {:else}
                                    <p class="name">No attribute changes; inspect the state, context and HA timestamps below.</p>
                                {/if}
                                <h2>Previous / current HA records</h2>
                                <pre>{JSON.stringify({ previous: row.previous, current: row.current }, null, 2)}</pre>
                            {/if}
                        </div>
                    </details>
                {/each}
            </div>
        {/if}
    </section>
</section>

<style>
    .ha-page { display: flex; flex-direction: column; height: 100%; min-height: 0; color: var(--fg); font-size: 12px; }
    .toolbar { display: flex; align-items: center; gap: 12px; padding: 8px 12px; border-bottom: 1px solid var(--border-sub); flex-shrink: 0; }
    h1 { margin: 0; font-size: 14px; color: var(--fg-text); }
    .count, .name, dt { color: var(--fg-muted); }
    .spacer { flex: 1; }
    button { background: none; border: 1px solid var(--border); color: var(--fg); border-radius: 3px; padding: 3px 10px; cursor: pointer; font: inherit; }
    button:disabled { opacity: 0.5; cursor: default; }
    .statuses { display: flex; flex-wrap: wrap; gap: 8px; padding: 10px 12px 4px; }
    .badge { border: 1px solid var(--border); border-radius: 10px; padding: 2px 8px; color: var(--fg-warn, #d19a66); }
    .badge.ok { color: var(--fg-ok, #7c7); }
    .notice { margin: 6px 12px; padding: 8px 10px; border: 1px solid var(--border); border-radius: 3px; line-height: 1.5; color: var(--fg-warn, #d19a66); }
    .notice.error { color: var(--fg-err, #e74c3c); }
    .search { display: flex; align-items: center; gap: 10px; padding: 10px 12px; }
    input { flex: 1; max-width: 560px; min-width: 160px; background: var(--bg-input, var(--bg-app)); color: var(--fg-text); border: 1px solid var(--border); border-radius: 3px; padding: 5px 8px; font: inherit; }
    .entity-list { flex: 1; min-height: 0; overflow: auto; padding: 0 12px 12px; }
    .entity-space { position: relative; }
    .entity-rows { position: absolute; left: 0; right: 0; }
    .entity { border-bottom: 1px solid var(--border-sub); }
    summary { display: flex; align-items: center; gap: 12px; padding: 8px 6px; cursor: pointer; list-style: none; }
    summary::before { content: '▸'; color: var(--fg-muted); }
    details[open] > summary::before { content: '▾'; }
    summary:hover { background: var(--bg-hover, rgba(128,128,128,0.08)); }
    summary:focus-visible, button:focus-visible, input:focus-visible, select:focus-visible, .journal-resize:focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; }
    .identity { flex: 1; min-width: 0; display: flex; flex-direction: column; gap: 3px; overflow-wrap: anywhere; }
    .state { max-width: 40%; overflow-wrap: anywhere; color: var(--fg-text); font-family: var(--font-mono, monospace); }
    .state.unavailable { color: var(--fg-warn, #d19a66); }
    code { font-family: var(--font-mono, monospace); color: var(--accent); }
    .entity-detail { padding: 0 24px 12px; }
    dl { display: grid; grid-template-columns: max-content minmax(0, 1fr); gap: 5px 12px; }
    dd { margin: 0; overflow-wrap: anywhere; font-family: var(--font-mono, monospace); }
    h2 { font-size: 12px; margin: 12px 0 6px; }
    pre { white-space: pre-wrap; overflow-wrap: anywhere; margin: 0; padding: 8px; background: var(--bg-input, var(--bg-app)); border: 1px solid var(--border-sub); border-radius: 3px; font-size: 11px; }
    .empty { color: var(--fg-muted); padding: 8px 0; }
    .journal-panel { flex-shrink: 0; display: flex; flex-direction: column; min-height: 38px; max-height: 60%; border-top: 1px solid var(--border); background: var(--bg-panel, var(--bg-app)); }
    .journal-resize { height: 5px; flex-shrink: 0; cursor: ns-resize; touch-action: none; }
    .journal-resize:hover { background: var(--accent); opacity: 0.4; }
    .journal-toolbar { display: flex; align-items: center; gap: 8px; padding: 5px 12px; flex-shrink: 0; border-bottom: 1px solid var(--border-sub); }
    .journal-toolbar input { min-width: 100px; }
    .journal-toggle { white-space: nowrap; border: 0; padding: 2px 0; }
    select { background: var(--bg-input, var(--bg-app)); color: var(--fg); border: 1px solid var(--border); border-radius: 3px; padding: 4px; font: inherit; }
    .journal-body { overflow: auto; min-height: 0; flex: 1; padding: 0 12px 8px; }
    .journal-hint { color: var(--fg-muted); font-size: 11px; margin: 6px 0; }
    .journal-entry { border-bottom: 1px solid var(--border-sub); font-size: 11px; }
    .journal-entry summary { gap: 10px; padding: 4px 2px; }
    .journal-time { font-family: var(--font-mono, monospace); color: var(--fg-muted); white-space: nowrap; }
    .journal-kind { flex: 0 0 125px; color: var(--fg-muted); }
    .journal-change { max-width: 35%; overflow-wrap: anywhere; font-family: var(--font-mono, monospace); }
    .attribute-changes dd { white-space: pre-wrap; }
    .sr-only { position: absolute; width: 1px; height: 1px; padding: 0; overflow: hidden; clip: rect(0, 0, 0, 0); white-space: nowrap; }
</style>
