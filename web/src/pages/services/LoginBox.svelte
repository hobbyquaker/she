<script lang="ts">
    /**
     * The vendor login of an adapter (<name>/status/bridge/auth): link, code, expiry, a new link.
     * Shows nothing for an adapter without a login. The parent keeps `auth` current.
     */
    import { onMount } from 'svelte';
    import { requestServiceLogin, type ServiceAuth } from '../../lib/api.js';

    let { instance, auth, showOk = false }: {
        instance: string;
        auth: ServiceAuth | null | undefined;
        /** also say that the login is done (right after an installation) */
        showOk?: boolean;
    } = $props();

    let now = $state(Date.now());
    let asking = $state(false);
    let error = $state('');
    onMount(() => {
        const t = setInterval(() => { now = Date.now(); }, 1000);
        return () => clearInterval(t);
    });

    let left = $derived(auth?.expires ? Math.max(0, Math.round((auth.expires - now) / 1000)) : null);
    let usable = $derived(auth?.state === 'required' && !!auth.url && left !== 0);

    async function newLink() {
        asking = true; error = '';
        try {
            await requestServiceLogin(instance);
        } catch (e: unknown) {
            error = e instanceof Error ? e.message : String(e);
        } finally {
            asking = false;
        }
    }
</script>

{#if auth && auth.state !== 'ok'}
    <div class="login" role="status">
        <strong>Login required</strong>
        {#if usable}
            <div>
                {instance} needs your permission. Open the page, sign in with your account there and confirm{#if auth.code}{' '}the code
                <span class="code">{auth.code}</span>{/if}.
            </div>
            <div class="row">
                <a class="btn" href={auth.url} target="_blank" rel="noopener noreferrer">Open login page</a>
                <button class="ghost" onclick={newLink} disabled={asking}>New link</button>
                {#if left !== null}<span class="muted">valid for {Math.floor(left / 60)}:{String(left % 60).padStart(2, '0')}</span>{/if}
            </div>
            <div class="muted">This box notices by itself when you are done. If the last page in the other tab does not load, just close it.</div>
        {:else if auth.state === 'pending'}
            <div class="muted">Asking for a login link…</div>
        {:else if auth.url || auth.error}
            <div>{auth.error ?? 'The link has expired.'}</div>
            <div class="row"><button onclick={newLink} disabled={asking}>New link</button></div>
        {:else}
            <div class="muted">The adapter offers no link. See its documentation for how to log in.</div>
        {/if}
        {#if error}<div class="err">{error}</div>{/if}
    </div>
{:else if auth && showOk}
    <div class="login ok" role="status"><strong>Logged in</strong></div>
{/if}

<style>
    .login { display: flex; flex-direction: column; gap: 6px; font-size: 12px; line-height: 1.45; border: 1px solid rgba(241,196,15,0.45); background: rgba(241,196,15,0.09); border-radius: 4px; padding: 8px 10px; }
    .login.ok { border-color: rgba(39,174,96,0.35); background: rgba(39,174,96,0.12); }
    .row { display: flex; align-items: center; gap: 8px; }
    .code { font-family: var(--font-mono, monospace); font-size: 14px; font-weight: 600; letter-spacing: 0.06em; white-space: nowrap; user-select: all; }
    .btn, button { background: var(--accent); border: 1px solid var(--accent); color: #fff; padding: 3px 10px; font-size: 12px; border-radius: 3px; cursor: pointer; text-decoration: none; }
    button:disabled { opacity: 0.5; cursor: default; }
    button.ghost { background: none; border-color: var(--border); color: var(--fg-muted); }
    button.ghost:hover:not(:disabled) { color: var(--fg); border-color: var(--fg-muted); }
    .muted { color: var(--fg-muted); font-size: 11px; }
    .err { color: #e74c3c; }
</style>
