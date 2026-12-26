<script lang="ts">
    /** What has to be done at the vendor's before an adapter can be configured: `mqttInterfaces.setup` of its package. */
    import type { ServiceSchema } from '../../lib/api.js';

    let { schema }: { schema: ServiceSchema | null } = $props();

    let setup = $derived.by(() => {
        const s = schema?.['x-adapter']?.mqttInterfaces?.setup as { title?: unknown; url?: unknown; steps?: unknown } | undefined;
        if (!s || typeof s !== 'object') return null;
        const steps = Array.isArray(s.steps) ? s.steps.filter((x): x is string => typeof x === 'string') : [];
        const url = typeof s.url === 'string' && /^https?:\/\//i.test(s.url) ? s.url : null;
        if (!steps.length && !url) return null;
        return { title: typeof s.title === 'string' ? s.title : 'Before you start', url, steps };
    });
</script>

{#if setup}
    <section class="setup">
        <strong>{setup.title}</strong>
        {#if setup.steps.length}
            <ol>{#each setup.steps as step, i (i)}<li>{step}</li>{/each}</ol>
        {/if}
        {#if setup.url}<a href={setup.url} target="_blank" rel="noopener noreferrer">{setup.url}</a>{/if}
    </section>
{/if}

<style>
    .setup { border: 1px solid rgba(86,156,214,0.45); background: rgba(86,156,214,0.07); border-radius: 5px; padding: 10px 12px; font-size: 12px; line-height: 1.5; }
    .setup strong { font-size: 13px; }
    ol { margin: 6px 0; padding-left: 20px; }
    a { color: var(--fg-brand); overflow-wrap: anywhere; }
</style>
