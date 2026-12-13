<script lang="ts">
    import { onMount, tick, untrack } from 'svelte';
    import Scripts from './pages/Scripts.svelte';
    import Config from './pages/Config.svelte';
    import Logs from './pages/Logs.svelte';
    import DB from './pages/DB.svelte';
    import Matter from './pages/Matter.svelte';
    import MQTT from './pages/MQTT.svelte';
    import HA from './pages/HA.svelte';
    import Packages from './pages/Packages.svelte';
    import Security from './pages/Security.svelte';
    import Services from './pages/Services.svelte';
    import Secrets from './pages/Secrets.svelte';
    import Runtime from './pages/Runtime.svelte';
    import Home from './pages/Home.svelte';
    import { getAuthMode, login, logout, onUnauthorized, getDaemonStatus, restartDaemon, updateDaemon, checkForUpdate, getConfig, getOutdatedDeps, type AuthMode, type AuthModeResponse, type DaemonStatus } from './lib/api.js';
    import ConfirmDialog from './lib/ConfirmDialog.svelte';
    import { subscribeWs, subscribeLog, getLogBuffer, ensureConnected } from './lib/ws.js';

    type Page = 'scripts' | 'home' | 'mqtt' | 'ha' | 'matter' | 'broker' | 'adapters' | 'secrets' | 'db' | 'logs' | 'config' | 'packages' | 'runtime';
    const validPages: Page[] = ['scripts', 'home', 'mqtt', 'ha', 'matter', 'broker', 'adapters', 'secrets', 'db', 'logs', 'config', 'packages', 'runtime'];
    /** pages that were once called something else — old bookmarks keep working */
    const RENAMED: Record<string, Page> = { services: 'adapters', security: 'broker' };

    /**
     * The hash is `#/<page>[/<sub>]` — the leading slash is cosmetic, the sub is whatever the
     * page reports: the tab its sub-navigation is showing, or, on Scripts, the path of the file
     * in the editor (`#/scripts/network/speedtest.js`), which is why everything after the page
     * belongs to it. `#page` from an old bookmark (and `#services` / `#security`, the pages'
     * old names) still resolves.
     */
    function routeFromHash(): { page: Page; sub: string | null } {
        const raw = location.hash.replace(/^#\/?/, '');
        const [rawPage, ...rest] = raw.split('/');
        const p = (RENAMED[rawPage] ?? rawPage) as Page;
        // an unknown page falls back to Scripts, and its sub goes with it — it named something
        // on a page that does not exist
        if (!validPages.includes(p)) return { page: 'scripts', sub: null };
        const sub = rest.map((seg) => { try { return decodeURIComponent(seg); } catch { return seg; } }).join('/');
        return { page: p, sub: sub || null };
    }

    let page = $state<Page>(routeFromHash().page);
    let haVisited = $state(false);
    $effect(() => {
        if (page === 'ha') {
            haVisited = true;
        }
    });
    let sub = $state<string | null>(routeFromHash().sub);
    let stats = $state<DaemonStatus | null>(null);
    let versionOpen = $state(false);
    let checkingUpdate = $state(false);
    // GitHub did not answer and the versions come from npm: updateError is then only the reason, not a failure
    let updateFromNpm = $derived(stats?.updateSource === 'npm' && !stats?.updateFailed);
    let updating = $state(false);

    // ── Auth ────────────────────────────────────────────────────────────────
    let authMode = $state<AuthMode>('none');    let proxyLogoutUrl = $state('');    let showLogin = $state(false);
    let loginPassword = $state('');
    let loginError = $state('');
    let loginLoading = $state(false);
    let authReady = $state(false); // true once initial auth probe is done

    onUnauthorized(() => { showLogin = true; });

    async function handleLogin() {
        loginError = '';
        loginLoading = true;
        try {
            await login(loginPassword);
            loginPassword = '';
            showLogin = false;
        } catch (e: any) {
            loginError = e.message ?? 'Login failed';
        } finally {
            loginLoading = false;
        }
    }

    async function handleLogout() {
        if (authMode === 'proxy' && proxyLogoutUrl) {
            window.location.href = proxyLogoutUrl;
            return;
        }
        await logout();
        showLogin = true;
    }

    let dialog: { show(msg: string, opts?: { confirm?: string; danger?: boolean; alert?: boolean }): Promise<boolean> } = $state(null as any);

    let restarting = $state(false);
    let mqttConnecting = $state(false); // true while waiting for retained-state sentinel
    let mqttConnected  = $state(false); // true once broker is fully ready
    let mqttError      = $state(false); // true when broker configured but not connected
    let brokersDown    = $state<string[]>([]); // additional brokers (M2) that are not connected — a yellow note, never red

    // packages dot
    let pinnedPackages = $state<string[]>([]);
    let outdatedDepsCount = $state(0);
    let brokerEnabled = $state(false);
    let servicesEnabled = $state(false);

    // services dot — worst case over all adapter instances (updated by the Adapters page)
    let servicesStatus = $state<'none' | 'ok' | 'warn' | 'err'>('none');
    let servicesTitle = $state('');

    // matter dot
    let matterDevices = $state<{ nodeId: string; online?: boolean }[]>([]);
    const matterOnlineCount = $derived(matterDevices.filter(d => d.online).length);
    const matterStatus = $derived<'none' | 'all' | 'some' | 'offline'>(
        matterDevices.length === 0 ? 'none' :
        matterOnlineCount === matterDevices.length ? 'all' :
        matterOnlineCount > 0 ? 'some' : 'offline'
    );

    // logs dot
    let logHasError = $state(false);
    let logHasWarn  = $state(false);

    async function restart() {
        if (!(await dialog.show('Restart the she daemon? The page will reload after a moment.', { confirm: 'Restart' }))) return;
        restarting = true;
        let prevStartedAt: number | undefined;
        try {
            const s = await getDaemonStatus();
            prevStartedAt = s.startedAt;
        } catch { /* best-effort */ }
        try { await restartDaemon(); } catch { /* ignore — daemon is restarting */ }
        const deadline = Date.now() + 60_000;
        while (Date.now() < deadline) {
            await new Promise(resolve => setTimeout(resolve, 250));
            try {
                const s = await getDaemonStatus();
                // Reload as soon as we see a new startedAt (or any response if we had no baseline)
                if (prevStartedAt === undefined || s.startedAt !== prevStartedAt) {
                    location.reload();
                    return;
                }
            } catch { /* daemon is down — keep polling */ }
        }
        location.reload();
    }

    async function handleCheckUpdate() {
        checkingUpdate = true;
        try {
            const res = await checkForUpdate();
            if (stats) stats = { ...stats, latestVersion: res.latestVersion ?? undefined, updateChannel: res.updateChannel, latestPrerelease: res.latestPrerelease, latestStable: res.latestStable, latestBeta: res.latestBeta, updateError: res.updateError, updateSource: res.updateSource, updateFailed: res.updateFailed };
        } catch { /* best-effort */ } finally {
            checkingUpdate = false;
        }
    }

    async function update() {
        if (!(await dialog.show(`Update to v${stats?.latestVersion}${stats?.latestPrerelease ? ' (pre-release)' : ''}? The daemon will restart after the update completes.`, { confirm: 'Update' }))) return;
        versionOpen = false;
        updating = true;
        const prevStartedAt: number | undefined = stats?.startedAt;
        try {
            await updateDaemon();
        } catch (e) {
            // 409: the daemon started nothing — no version known, Docker, or the host's helper is too old for an exact-version install
            updating = false;
            const msg = e instanceof Error ? e.message : String(e);
            if (stats) stats = { ...stats, updateError: msg, updateFailed: true };
            versionOpen = true;
            await dialog.show(`Update not started: ${msg}`, { alert: true });
            return;
        }
        // Poll until startedAt changes (new daemon instance) — mirrors restart() logic.
        // When the daemon goes down, switch the overlay to 'Restarting…'.
        const deadline = Date.now() + 180_000;
        while (Date.now() < deadline) {
            await new Promise(resolve => setTimeout(resolve, 1000));
            try {
                const s = await getDaemonStatus();
                if (prevStartedAt === undefined || s.startedAt !== prevStartedAt) {
                    location.reload(); return;
                }
                // npm finished and the daemon did not restart: the install failed and the status says why
                if (!s.updating && s.updateFailed && s.updateError) {
                    updating = false;
                    stats = { ...stats, ...s };
                    versionOpen = true;
                    await dialog.show(`Update failed: ${s.updateError}`, { alert: true });
                    return;
                }
            } catch {
                // Daemon is down — npm has finished and systemd is restarting the service.
                updating = false;
                restarting = true;
            }
        }
        location.reload(); // deadline hit — reload anyway
    }

    /**
     * The window must never be narrower than the top bar, or its entries are pushed out of
     * reach. Which entries exist depends on what is enabled (Broker, Adapters, Matter, DB) and
     * on the update dots, so the minimum is measured from the bar itself rather than guessed:
     * the sum of its children, which do not shrink, ignoring the spacer that eats the slack.
     */
    let navEl = $state<HTMLElement>();
    let navMin = $state(0);

    function measureNav() {
        if (!navEl) return;
        const style = getComputedStyle(navEl);
        const gap = parseFloat(style.columnGap) || 0;
        const kids = [...navEl.children] as HTMLElement[];
        let width = parseFloat(style.paddingLeft) + parseFloat(style.paddingRight) + gap * Math.max(0, kids.length - 1);
        for (const el of kids) {
            if (el.classList.contains('nav-spacer')) continue; // absorbs the slack, needs none
            width += el.getBoundingClientRect().width;
        }
        const next = Math.ceil(width) + 8;
        if (next > 0 && next !== navMin) navMin = next;
    }

    // Watch the bar itself and every entry in it: fonts arriving, a zoom change or an update
    // dot appearing all change what the bar needs. Re-observed whenever entries come and go.
    let navObserver: ResizeObserver | null = null;
    function watchNav() {
        if (!navEl || !navObserver) return;
        navObserver.disconnect();
        navObserver.observe(navEl);
        for (const el of navEl.children) navObserver.observe(el);
        measureNav();
    }

    onMount(() => {
        navObserver = new ResizeObserver(() => measureNav());
        watchNav();
        return () => {
            navObserver?.disconnect();
            navObserver = null;
        };
    });

    // entries appear and disappear with what is enabled — re-measure once the bar is redrawn
    $effect(() => {
        void [brokerEnabled, servicesEnabled, stats?.matterEnabled, stats?.dbEnabled, stats?.homeAssistantConfigured, stats?.latestVersion, stats?.docker];
        tick().then(() => untrack(watchNav));
    });

    function navigate(p: Page) {
        page = p;
        sub = null; // the page reports the tab it is on, and that fills the hash back in
        location.hash = hashFor(p, null);
    }

    function hashFor(p: Page, s: string | null) {
        const sub = s ? s.split('/').map(encodeURIComponent).join('/') : '';
        return `#/${p}${sub ? '/' + sub : ''}`;
    }

    /**
     * A page telling us which of its tabs is showing. It replaces the history entry instead
     * of adding one: switching a sub-tab is not a separate step to go back through.
     */
    function setSub(p: Page, s: string) {
        const next = s || null; // Scripts reports '' when no file is open
        if (page !== p || sub === next) return;
        sub = next;
        history.replaceState(null, '', hashFor(p, next));
    }

    onMount(async () => {
        // Normalise what is in the address bar (missing, or an old #page bookmark) without
        // adding a history entry for it
        const canonical = hashFor(page, sub);
        if (location.hash !== canonical) history.replaceState(null, '', canonical);
        const onHashChange = () => {
            const r = routeFromHash();
            page = r.page;
            sub = r.sub;
        };
        window.addEventListener('hashchange', onHashChange);
        // Back from a background tab: Chrome (macOS) may not repaint until an input event, timers were
        // throttled and the WebSocket closed — reconnect, refresh the status and force a paint.
        const onVisible = () => {
            if (document.visibilityState !== 'visible') return;
            ensureConnected();
            getDaemonStatus().then((s) => { stats = s; }).catch(() => {});
            requestAnimationFrame(() => {
                document.body.style.display = 'none';
                void document.body.offsetHeight;
                document.body.style.display = '';
                window.dispatchEvent(new Event('she:visible'));
            });
        };
        document.addEventListener('visibilitychange', onVisible);

        // Detect auth mode — show login overlay immediately if in password mode
        try {
            const authResult = await getAuthMode();
            authMode = authResult.mode;
            proxyLogoutUrl = authResult.proxyLogoutUrl ?? '';
            if (authMode === 'password') {
                // Probe a protected endpoint to check if we already have a valid session
                const probe = await fetch('/she/scripts');
                if (probe.status === 401) showLogin = true;
            }
        } catch {
            // best-effort
        }
        authReady = true;

        // Poll daemon status every 5s and fetch cached outdated deps count
        async function pollStatus() {
            try { stats = await getDaemonStatus(); } catch { /* daemon may be restarting */ }
            try {
                const [o, cfg] = await Promise.all([getOutdatedDeps(), getConfig()]);
                pinnedPackages = Array.isArray(cfg.pinnedPackages) ? (cfg.pinnedPackages as string[]) : [];
                outdatedDepsCount = Object.keys(o).filter(n => !pinnedPackages.includes(n)).length;
                const wasBrokerEnabled = brokerEnabled;
                brokerEnabled = (cfg.broker as any)?.enabled === true;
                if (wasBrokerEnabled && !brokerEnabled && page === 'broker') navigate('scripts');
                const wasServicesEnabled = servicesEnabled;
                servicesEnabled = (cfg.services as any)?.enabled === true;
                if (wasServicesEnabled && !servicesEnabled && page === 'adapters') navigate('scripts');
            } catch { /* best effort */ }
            // Redirect away from Matter page if Matter is not enabled at runtime
            if (!stats?.matterEnabled && page === 'matter') navigate('scripts');
            // Redirect away from DB page if sheDB is not enabled at runtime
            if (!stats?.dbEnabled && page === 'db') navigate('scripts');
            // the home model lives in sheDB
            if (!stats?.dbEnabled && page === 'home') navigate('scripts');
        }
        pollStatus();
        const statusInterval = setInterval(pollStatus, 5000);

        // Subscribe to mqtt:status events — drives the MQTT tab dots
        const unsubMqttStatus = subscribeWs('mqtt:status', (msg) => {
            if (msg.connected === false) {
                mqttError = true; mqttConnecting = false; mqttConnected = false;
            } else {
                mqttError      = false;
                mqttConnecting = msg.ready === false;
                mqttConnected  = msg.ready === true;
            }
        });

        // Additional brokers (M2): a disconnected one is a warning on the MQTT tab, the primary alone turns it red
        const unsubBrokers = subscribeWs('mqtt:brokers', (msg) => {
            const list = (msg as { brokers?: { name: string; connected: boolean }[] }).brokers;
            if (Array.isArray(list)) brokersDown = list.filter((b) => !b.connected).map((b) => b.name);
        });

        // Matter device list and status — drives the Matter tab dot
        const unsubMatterList = subscribeWs('matter:deviceList', (msg) => {
            if (!Array.isArray(msg.devices)) return;
            matterDevices = (msg.devices as any[]).map(d => ({ nodeId: String(d.nodeId), online: Boolean(d.online) }));
        });
        const unsubMatterStatus = subscribeWs('matter:deviceStatus', (msg) => {
            if (msg.nodeId === undefined) return;
            const nodeId = String(msg.nodeId);
            const online = Boolean(msg.online);
            matterDevices = matterDevices.map(d => d.nodeId === nodeId ? { ...d, online } : d);
        });

        // Log level indicator — drives the Logs tab dot
        const buf = getLogBuffer();
        logHasError = buf.some(e => e.level === 'error');
        logHasWarn  = !logHasError && buf.some(e => e.level === 'warn');
        const unsubLog = subscribeLog((entry) => {
            if (entry.level === 'error') { logHasError = true; logHasWarn = false; }
            else if (entry.level === 'warn' && !logHasError) logHasWarn = true;
        });

        return () => {
            window.removeEventListener('hashchange', onHashChange);
            document.removeEventListener('visibilitychange', onVisible);
            clearInterval(statusInterval);
            unsubMqttStatus();
            unsubBrokers();
            unsubMatterList();
            unsubMatterStatus();
            unsubLog();
        };
    });
</script>

<svelte:document onclick={() => { if (versionOpen) versionOpen = false; }} />

{#if authReady && !showLogin}
<div class="shell" style={navMin ? `min-width: ${navMin}px` : undefined}>
    {#if stats?.safeMode}
        <div class="safe-banner">
            <strong>⚠ SAFE MODE</strong> — no user script is running and the script directory is not watched. {stats.safeModeReason === '--safe-mode' ? 'Started with --safe-mode.' : `${stats.safeModeReason ?? 'She was killed shortly after start repeatedly'} — the daemon died shortly after start several times in a row, which usually means a script blocks the event loop or crashes it at load.`} Edit or delete it, then restart.
            <button class="safe-restart" onclick={restart}>Restart daemon</button>
        </div>
    {/if}
    <nav bind:this={navEl}>
        <span class="brand">she</span>
        <button class:active={page === 'scripts'} onclick={() => navigate('scripts')}>
            <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round">
                <polyline points="5,3 1,8 5,13"/>
                <polyline points="11,3 15,8 11,13"/>
            </svg>
            Scripts
        </button>
        <button class:active={page === 'packages'} onclick={() => navigate('packages')}>
            <!-- npm logo reproduced in line-art: outer box + n, p, m letter strokes -->
            <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="square" stroke-linejoin="miter">
                <rect x="0.75" y="0.75" width="14.5" height="14.5" rx="1"/>
                <!-- n -->
                <path d="M2,11 V5 H5 V11"/>
                <!-- p (with descender) -->
                <path d="M6,12 V5 H9 V8 H6"/>
                <!-- m (wide, two arches via center divider) -->
                <path d="M10,11 V5 H15 V11"/>
                <line x1="12.5" y1="5" x2="12.5" y2="11"/>
            </svg>
            Packages
            {#if outdatedDepsCount > 0}<span class="nav-dot nav-dot--warn" title="{outdatedDepsCount} package update{outdatedDepsCount === 1 ? '' : 's'} available"></span>{/if}
        </button>
        <button class:active={page === 'mqtt'} onclick={() => navigate('mqtt')}>
            <!-- MQTT logo: square badge with three arc-band cutouts from bottom-left corner (mqtt.org geometry).
                 A filled square reads heavier than the line-art icons around it, so it is drawn a touch smaller. -->
            <svg width="12" height="12" viewBox="0 0 16 16" fill="currentColor" stroke="none" style="vertical-align: middle">
                <path fill-rule="evenodd" d="M2,0 H14 A2,2 0 0,1 16,2 V14 A2,2 0 0,1 14,16 H0 V2 A2,2 0 0,1 2,0 Z M0,16 L0,12 A4,4 0 0,1 4,16 Z M0,10.5 A5.5,5.5 0 0,1 5.5,16 L9,16 A9,9 0 0,0 0,7 Z M0,5.5 A10.5,10.5 0 0,1 10.5,16 L13.5,16 A13.5,13.5 0 0,0 0,2.5 Z"/>
            </svg>
            MQTT
            {#if mqttError}<span class="nav-dot nav-dot--err" title="MQTT broker not connected"></span>
            {:else if mqttConnecting}<span class="nav-dot nav-dot--warn nav-dot--blink" title="Waiting for retained MQTT state"></span>
            {:else if brokersDown.length > 0}<span class="nav-dot nav-dot--warn" title="Additional broker{brokersDown.length === 1 ? '' : 's'} not connected: {brokersDown.join(', ')}"></span>
            {:else if mqttConnected}<span class="nav-dot nav-dot--ok" title="MQTT connected"></span>
            {/if}
        </button>
        {#if stats?.homeAssistantConfigured}
        <button class:active={page === 'ha'} onclick={() => navigate('ha')} title="Home Assistant">
            <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                <path d="M1 7L8 1L15 7V15H1Z"/><path d="M6 15V10H10V15"/>
            </svg>
            HA
        </button>
        {/if}
        {#if brokerEnabled}
        <button class:active={page === 'broker'} onclick={() => navigate('broker')}>
            <!-- Broker icon: mosquitto mark — three arc pairs radiating from the body, proboscis pointing down -->
            <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round">
                <path d="M8.36,5.73 A2.6,2.6 0 0,1 9.38,10.50"/>
                <path d="M7.64,5.73 A2.6,2.6 0 0,0 6.62,10.50"/>
                <path d="M9.16,3.95 A4.5,4.5 0 0,1 10.38,12.12"/>
                <path d="M6.84,3.95 A4.5,4.5 0 0,0 5.62,12.12"/>
                <path d="M10.40,2.37 A6.4,6.4 0 0,1 11.39,13.73"/>
                <path d="M5.60,2.37 A6.4,6.4 0 0,0 4.61,13.73"/>
                <path d="M7.15,8.3 L8,15.4 L8.85,8.3 Z" fill="currentColor" stroke="none"/>
                <circle cx="8" cy="8.3" r="1.45" fill="currentColor" stroke="none"/>
            </svg>
            Broker
        </button>
        {/if}
        {#if servicesEnabled}
        <button class:active={page === 'adapters'} onclick={() => navigate('adapters')}>
            <!-- Services icon: stacked boxes -->
            <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round">
                <rect x="2" y="2" width="12" height="4" rx="1"/>
                <rect x="2" y="10" width="12" height="4" rx="1"/>
                <circle cx="4.5" cy="4" r="0.6" fill="currentColor"/>
                <circle cx="4.5" cy="12" r="0.6" fill="currentColor"/>
            </svg>
            Adapters
            <!-- yellow while an adapter or helper update waits, or an instance needs attention; the box stays so the button keeps its width -->
            {#if servicesStatus === 'warn'}<span class="nav-dot nav-dot--warn" title={servicesTitle}></span>
            {:else}<span class="nav-dot nav-dot--none"></span>
            {/if}
        </button>
        {/if}
        {#if stats?.matterEnabled}
        <button class:active={page === 'matter'} onclick={() => navigate('matter')}>
            <!-- Matter logo: three arrows converging to a central point -->
            <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round">
                <path d="M8,2 L8,7"/>
                <path d="M6,5 L8,7.5 L10,5"/>
                <path d="M2.5,14 L6,10"/>
                <path d="M6.2,12.8 L6,10 L3.2,10.2"/>
                <path d="M13.5,14 L10,10"/>
                <path d="M9.8,12.8 L10,10 L12.8,10.2"/>
            </svg>
            Matter
            {#if matterStatus === 'all'}<span class="nav-dot nav-dot--ok" title="All Matter devices online"></span>
            {:else if matterStatus === 'some'}<span class="nav-dot nav-dot--warn" title="Some Matter devices offline"></span>
            {:else if matterStatus === 'offline'}<span class="nav-dot nav-dot--err" title="No Matter devices online"></span>
            {/if}
        </button>
        {/if}
        {#if stats?.dbEnabled}
        <button class:active={page === 'home'} onclick={() => navigate('home')}>
            <!-- Meta icon: a note sheet with a pencil across it -->
            <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round">
                <path d="M10.5,1.5 H3 A1,1 0 0,0 2,2.5 V13.5 A1,1 0 0,0 3,14.5 H11 A1,1 0 0,0 12,13.5 V10"/>
                <line x1="4.5" y1="5" x2="8.5" y2="5"/>
                <line x1="4.5" y1="8" x2="7" y2="8"/>
                <path d="M13.5,2.5 L15,4 L9.5,9.5 L7.5,10 L8,8 Z"/>
            </svg>
            Meta
        </button>
        {/if}
        {#if stats?.dbEnabled}
        <button class:active={page === 'db'} onclick={() => navigate('db')}>
            <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round">
                <ellipse cx="8" cy="4.5" rx="5" ry="1.8"/>
                <path d="M3,4.5 v7 a5,1.8 0,0,0 10,0 v-7"/>
                <path d="M3,8 a5,1.8 0,0,0 10,0"/>
            </svg>
            DB
        </button>
        {/if}
        <button class:active={page === 'secrets'} onclick={() => navigate('secrets')}>
            <!-- Secrets icon: a closed padlock, same shape as the lock on the Secrets page -->
            <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round">
                <rect x="3" y="7" width="10" height="7" rx="1.5"/>
                <path d="M5.5 7V5a2.5 2.5 0 0 1 5 0v2"/>
                <circle cx="8" cy="9.9" r="1.15" stroke-width="1.1"/>
                <path d="M8 11v1.2" stroke-width="1.1"/>
            </svg>
            Secrets
        </button>
        <button class:active={page === 'logs'} onclick={() => { navigate('logs'); logHasError = false; logHasWarn = false; }}>
            <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round">
                <line x1="2" y1="5" x2="14" y2="5"/>
                <line x1="2" y1="8" x2="14" y2="8"/>
                <line x1="2" y1="11" x2="9" y2="11"/>
            </svg>
            Logs
            {#if logHasError}<span class="nav-dot nav-dot--err" title="Errors in recent logs"></span>
            {:else if logHasWarn}<span class="nav-dot nav-dot--warn" title="Warnings in recent logs"></span>
            {/if}
        </button>

        <!-- right side: github · version · stats · config -->
        <div class="nav-spacer"></div>

        <div class="nav-right">
            <a class="nav-icon" href="https://github.com/hobbyquaker/she" target="_blank" rel="noopener" title="GitHub">
                <svg width="16" height="16" viewBox="0 0 16 16" fill="currentColor">
                    <path d="M8 0C3.58 0 0 3.58 0 8c0 3.54 2.29 6.53 5.47 7.59.4.07.55-.17.55-.38 0-.19-.01-.82-.01-1.49-2.01.37-2.53-.49-2.69-.94-.09-.23-.48-.94-.82-1.13-.28-.15-.68-.52-.01-.53.63-.01 1.08.58 1.23.82.72 1.21 1.87.87 2.33.66.07-.52.28-.87.51-1.07-1.78-.2-3.64-.89-3.64-3.95 0-.87.31-1.59.82-2.15-.08-.2-.36-1.02.08-2.12 0 0 .67-.21 2.2.82.64-.18 1.32-.27 2-.27.68 0 1.36.09 2 .27 1.53-1.04 2.2-.82 2.2-.82.44 1.1.16 1.92.08 2.12.51.56.82 1.27.82 2.15 0 3.07-1.87 3.75-3.65 3.95.29.25.54.73.54 1.48 0 1.07-.01 1.93-.01 2.2 0 .21.15.46.55.38A8.013 8.013 0 0016 8c0-4.42-3.58-8-8-8z"/>
                </svg>
            </a>

            <!-- Version button + popup -->
            <div class="version-wrap">
                <button class="version" onclick={(e) => { e.stopPropagation(); versionOpen = !versionOpen; }}>
                    v{__APP_VERSION__}
                    {#if stats?.latestVersion && !stats?.docker}<span class="update-dot" title="Update available"></span>{/if}
                </button>
                {#if versionOpen}
                <!-- svelte-ignore a11y_click_events_have_key_events a11y_no_static_element_interactions -->
                <div class="version-popup" onclick={(e) => e.stopPropagation()}>
                    <dl>
                        <dt>Installed</dt><dd>v{__APP_VERSION__}</dd>
                        <dt>Channel</dt><dd title="Config → Updates">{stats?.updateChannel === 'beta' ? 'beta (pre-releases too)' : 'stable'}</dd>
                        {#if stats?.latestVersion}
                        <dt>Latest</dt><dd style="color: #f90">v{stats.latestVersion}{#if stats.latestPrerelease} <span class="version-pre">pre-release</span>{/if}</dd>
                        {:else if stats?.updateError && !updateFromNpm}
                        <dt>Latest</dt><dd title={stats.updateError}>unknown</dd>
                        {:else}
                        <dt>Latest</dt><dd>up to date</dd>
                        {/if}
                        {#if stats?.updateChannel === 'beta' && stats?.latestStable}
                        <dt>Stable</dt><dd>v{stats.latestStable}</dd>
                        {/if}
                        {#if updateFromNpm}
                        <dt>Source</dt><dd title={stats?.updateError}>npm (GitHub did not answer)</dd>
                        {:else if stats?.latestVersion && stats?.updateError}
                        <dt class="version-error">Update</dt><dd class="version-error">{stats.updateError}</dd>
                        {/if}
                        {#if stats?.docker}
                        <dt>Docker</dt><dd>pull a new image to update</dd>
                        {/if}
                    </dl>
                    <div class="version-actions">
                        {#if stats?.latestVersion && !stats?.docker}
                        <button onclick={update}>
                            <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="4 4 4 10 10 10"/><path d="M4 10A9 9 0 1 0 6.5 5"/></svg>
                            Update to v{stats.latestVersion}
                        </button>
                        {/if}
                        <button class="check-btn" onclick={handleCheckUpdate} disabled={checkingUpdate} title="Check for updates now">
                            <svg class:spinning={checkingUpdate} width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><polyline points="4 4 4 10 10 10"/><path d="M4 10A9 9 0 1 0 6.5 5"/></svg>
                            {checkingUpdate ? 'Checking…' : 'Check for updates'}
                        </button>
                    </div>
                </div>
                {/if}
            </div>

            <!-- Runtime page: the daemon's gauges, live timers and handler statistics (replaced the stats popup) -->
            <button class="nav-icon" class:active={page === 'runtime'} onclick={() => navigate('runtime')} title="Runtime — daemon status, timers, handler statistics">
                <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
                    <line x1="18" y1="20" x2="18" y2="10"/>
                    <line x1="12" y1="20" x2="12" y2="4"/>
                    <line x1="6" y1="20" x2="6" y2="14"/>
                </svg>
            </button>

            <button class="nav-settings" class:active={page === 'config'} onclick={() => navigate('config')} title="Settings">
                <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
                    <path d="M12.22 2h-.44a2 2 0 0 0-2 2v.18a2 2 0 0 1-1 1.73l-.43.25a2 2 0 0 1-2 0l-.15-.08a2 2 0 0 0-2.73.73l-.22.38a2 2 0 0 0 .73 2.73l.15.1a2 2 0 0 1 1 1.72v.51a2 2 0 0 1-1 1.74l-.15.09a2 2 0 0 0-.73 2.73l.22.38a2 2 0 0 0 2.73.73l.15-.08a2 2 0 0 1 2 0l.43.25a2 2 0 0 1 1 1.73V20a2 2 0 0 0 2 2h.44a2 2 0 0 0 2-2v-.18a2 2 0 0 1 1-1.73l.43-.25a2 2 0 0 1 2 0l.15.08a2 2 0 0 0 2.73-.73l.22-.39a2 2 0 0 0-.73-2.73l-.15-.08a2 2 0 0 1-1-1.74v-.5a2 2 0 0 1 1-1.74l.15-.09a2 2 0 0 0 .73-2.73l-.22-.38a2 2 0 0 0-2.73-.73l-.15.08a2 2 0 0 1-2 0l-.43-.25a2 2 0 0 1-1-1.73V4a2 2 0 0 0-2-2z"/>
                    <circle cx="12" cy="12" r="3"/>
                </svg>
            </button>
            {#if authMode === 'password'}
            <button class="nav-logout" onclick={handleLogout} title="Logout">
                <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
                    <path d="M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4"/>
                    <polyline points="16 17 21 12 16 7"/>
                    <line x1="21" y1="12" x2="9" y2="12"/>
                </svg>
            </button>
            {/if}
        </div>
    </nav>

    <main>
        <ConfirmDialog bind:this={dialog} />
        <div class="page-wrap" class:hidden={page !== 'scripts'}><Scripts active={page === 'scripts'} sub={page === 'scripts' ? sub : null} onsub={(s) => setSub('scripts', s)} /></div>
        <div class="page-wrap" class:hidden={page !== 'packages'}><Packages /></div>
        {#if stats?.dbEnabled}<div class="page-wrap" class:hidden={page !== 'home'}><Home active={page === 'home'} sub={page === 'home' ? sub : null} onsub={(s) => setSub('home', s)} /></div>{/if}
        <div class="page-wrap" class:hidden={page !== 'mqtt'}><MQTT active={page === 'mqtt'} sub={page === 'mqtt' ? sub : null} onsub={(s) => setSub('mqtt', s)} /></div>
        {#if haVisited}<div class="page-wrap" class:hidden={page !== 'ha'}><HA active={page === 'ha'} /></div>{/if}
        <div class="page-wrap" class:hidden={page !== 'matter'}><Matter active={page === 'matter'} sub={page === 'matter' ? sub : null} onsub={(s) => setSub('matter', s)} /></div>
        <div class="page-wrap" class:hidden={page !== 'broker'}><Security active={page === 'broker'} sub={page === 'broker' ? sub : null} onsub={(s) => setSub('broker', s)} /></div>
        {#if servicesEnabled}<div class="page-wrap" class:hidden={page !== 'adapters'}><Services onstatus={(s, t) => { servicesStatus = s; servicesTitle = t; }} active={page === 'adapters'} sub={page === 'adapters' ? sub : null} onsub={(s) => setSub('adapters', s)} /></div>{/if}
        <div class="page-wrap" class:hidden={page !== 'secrets'}><Secrets active={page === 'secrets'} sub={page === 'secrets' ? sub : null} onsub={(s) => setSub('secrets', s)} /></div>
        <div class="page-wrap" class:hidden={page !== 'db'}><DB active={page === 'db'} sub={page === 'db' ? sub : null} onsub={(s) => setSub('db', s)} /></div>
        <div class="page-wrap" class:hidden={page !== 'config'}><Config /></div>
        <div class="page-wrap" class:hidden={page !== 'logs'}><Logs /></div>
        <div class="page-wrap" class:hidden={page !== 'runtime'}><Runtime active={page === 'runtime'} {stats} onrestart={restart} /></div>
    </main>
</div>
{/if}

{#if showLogin}
<div class="login-overlay">
    <form class="login-box" onsubmit={(e) => { e.preventDefault(); handleLogin(); }}>
        <div class="login-brand">she</div>
        <h2>Sign in</h2>
        <div class="login-field">
            <label for="she-password">Password</label>
            <input
                id="she-password"
                type="password"
                bind:value={loginPassword}
                placeholder="Enter password"
                autocomplete="current-password"
                disabled={loginLoading}
            />
        </div>
        {#if loginError}
        <div class="login-error">{loginError}</div>
        {/if}
        <button type="submit" class="login-btn" disabled={loginLoading || !loginPassword}>
            {loginLoading ? 'Signing in…' : 'Sign in'}
        </button>
    </form>
</div>
{/if}

{#if restarting}
<div class="updating-overlay">
    <div class="updating-box">
        <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="4 4 4 10 10 10"/><path d="M4 10A9 9 0 1 0 6.5 5"/></svg>
        Restarting smart-home-engine…
    </div>
</div>
{/if}

{#if updating}
<div class="updating-overlay">
    <div class="updating-box">
        <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="4 4 4 10 10 10"/><path d="M4 10A9 9 0 1 0 6.5 5"/></svg>
        Updating smart-home-engine…
    </div>
</div>
{/if}

<style>
    .shell {
        display: flex;
        flex-direction: column;
        height: 100vh;
        /* the real minimum is measured from the top bar and set inline; this is the floor
           until that first measurement lands */
        min-width: 560px;
    }
    /* Safe mode (S4): full width above the nav bar — impossible to miss, and it stays
       out of the way of the page below (the Scripts tab must remain fully usable). */
    .safe-banner {
        display: flex;
        align-items: center;
        gap: 10px;
        padding: 6px 12px;
        background: rgba(231, 76, 60, 0.15);
        border-bottom: 1px solid rgba(231, 76, 60, 0.45);
        color: #e74c3c;
        font-size: 12px;
        line-height: 1.4;
        flex-shrink: 0;
    }
    .safe-banner strong { letter-spacing: 0.5px; }
    .safe-restart {
        margin-left: auto;
        flex-shrink: 0;
        border: 1px solid rgba(231, 76, 60, 0.5);
        border-radius: 3px;
        color: #e74c3c;
        padding: 2px 10px;
        font-size: 11px;
        cursor: pointer;
    }
    .safe-restart:hover { background: rgba(231, 76, 60, 0.15); }
    nav {
        display: flex;
        align-items: center;
        gap: 4px;
        padding: 0 12px;
        height: 40px;
        background: var(--bg-panel);
        border-bottom: 1px solid var(--border-sub);
        flex-shrink: 0;
    }
    .brand {
        font-weight: 700;
        font-size: 14px;
        letter-spacing: 2px;
        margin-right: 12px;
        color: var(--fg-brand);
    }
    button {
        background: none;
        border: none;
        color: var(--fg);
        cursor: pointer;
        padding: 6px 12px;
        border-radius: 3px;
        font-size: 13px;
        display: flex;
        align-items: center;
        gap: 5px;
    }
    button:hover { background: var(--bg-hover); }
    button.active { background: var(--bg-active); color: var(--fg-text); }

    .nav-spacer { flex: 1 1 0; min-width: 0; }
    /* nothing in the bar shrinks — it is the bar's width that sets the window minimum */
    nav > * { flex-shrink: 0; }
    nav button { white-space: nowrap; }

    .nav-right {
        display: flex;
        align-items: center;
        gap: 2px;
    }

    .version-wrap {
        position: relative;
    }

    .version {
        display: flex;
        align-items: center;
        gap: 4px;
        font-size: 11px;
        color: var(--fg-dim);
        padding: 4px 8px;
        background: none;
        border: none;
        cursor: pointer;
        border-radius: 3px;
        white-space: nowrap;
    }
    .version:hover { background: var(--bg-hover); color: var(--fg); }

    .update-dot {
        width: 6px;
        height: 6px;
        border-radius: 50%;
        background: #f90;
        display: inline-block;
        flex-shrink: 0;
    }

    /* Unified nav status dot — used on MQTT, Packages, Matter, Logs tab buttons */
    .nav-dot {
        width: 6px;
        height: 6px;
        border-radius: 50%;
        display: inline-block;
        flex-shrink: 0;
    }
    .nav-dot--ok   { background: var(--fg-ok); }
    .nav-dot--none { visibility: hidden; }
    .nav-dot--warn { background: #f90; }
    .nav-dot--err  { background: var(--fg-err); }
    .nav-dot--blink { animation: navDotBlink 0.9s ease-in-out infinite; }
    @keyframes navDotBlink {
        0%, 100% { opacity: 1; }
        50%       { opacity: 0.1; }
    }

    .version-popup {
        position: absolute;
        right: 0;
        top: calc(100% + 4px);
        background: var(--bg-panel);
        border: 1px solid var(--border);
        border-radius: 5px;
        padding: 10px 14px 6px;
        /* as wide as its rows: right-anchored to the narrow version button, it would shrink to that and wrap */
        width: max-content;
        min-width: 180px;
        max-width: calc(100vw - 32px);
        box-shadow: 0 4px 14px rgba(0,0,0,0.35);
        z-index: 200;
    }
    .version-popup dl {
        margin: 0 0 6px;
        display: grid;
        grid-template-columns: 1fr auto;
        gap: 3px 12px;
        font-size: 12px;
    }
    .version-popup dt { color: var(--fg-dim); font-weight: normal; white-space: nowrap; }
    .version-popup dd { margin: 0; text-align: right; white-space: nowrap; }
    .version-pre { white-space: nowrap; font-size: 0.75em; color: var(--fg-dim); border: 1px solid var(--fg-dim); border-radius: 3px; padding: 0 3px; margin-left: 2px; }
    /* the last update attempt failed: what npm or the daemon said, in full */
    .version-popup .version-error { color: #e55; }
    .version-popup dd.version-error { text-align: left; white-space: normal; max-width: 280px; line-height: 1.35; overflow-wrap: anywhere; }
    .version-actions {
        border-top: 1px solid var(--border-sub);
        padding-top: 6px;
        display: flex;
        flex-direction: column;
        gap: 2px;
    }
    .version-actions button {
        width: 100%;
        justify-content: center;
        gap: 6px;
        font-size: 12px;
        color: #f90;
        padding: 4px 8px;
    }
    .version-actions button:hover { color: var(--fg); }
    .version-actions .check-btn { color: var(--fg-dim); }
    .version-actions .check-btn:hover { color: var(--fg); }
    .version-actions .check-btn:disabled { opacity: 0.5; cursor: default; }
    @keyframes spin { to { transform: rotate(360deg); } }
    .spinning { animation: spin 0.8s linear infinite; display: inline-block; }

    .nav-icon {
        display: flex;
        align-items: center;
        padding: 6px 8px;
        color: var(--fg-muted);
        border-radius: 3px;
        text-decoration: none;
        line-height: 0;
    }
    .nav-icon:hover { background: var(--bg-hover); color: var(--fg); }
    .nav-icon.active { background: var(--bg-active); color: var(--fg-text); }

    .nav-settings {
        background: none;
        border: none;
        color: var(--fg);
        cursor: pointer;
        padding: 6px 8px;
        border-radius: 3px;
        display: flex;
        align-items: center;
    }
    .nav-settings:hover { background: var(--bg-hover); }
    .nav-settings.active { background: var(--bg-active); color: var(--fg-text); }

    .nav-logout {
        background: none;
        border: none;
        color: var(--fg-muted);
        cursor: pointer;
        padding: 6px 8px;
        border-radius: 3px;
        display: flex;
        align-items: center;
    }
    .nav-logout:hover { background: var(--bg-hover); color: var(--fg); }

    main { flex: 1; min-height: 0; position: relative; }

    .page-wrap { position: absolute; inset: 0; overflow: hidden; }
    .page-wrap.hidden { display: none; }

    /* ── Login overlay ─────────────────────────────────────────────── */
    .login-overlay {
        position: fixed;
        inset: 0;
        background: var(--bg);
        display: flex;
        align-items: center;
        justify-content: center;
        z-index: 1000;
    }
    .login-box {
        background: var(--bg-panel);
        border: 1px solid var(--border);
        border-radius: 6px;
        padding: 32px 36px;
        display: flex;
        flex-direction: column;
        gap: 14px;
        min-width: 280px;
    }
    .login-brand {
        font-weight: 700;
        font-size: 22px;
        letter-spacing: 3px;
        color: var(--fg-brand);
        text-align: center;
    }
    .login-box h2 {
        margin: 0;
        font-size: 15px;
        font-weight: 500;
        text-align: center;
        color: var(--fg);
    }
    .login-field {
        display: flex;
        flex-direction: column;
        gap: 5px;
    }
    .login-field label {
        font-size: 12px;
        color: var(--fg-dim);
    }
    .login-field input {
        padding: 7px 10px;
        background: var(--bg);
        border: 1px solid var(--border);
        border-radius: 4px;
        color: var(--fg);
        font-size: 13px;
    }
    .login-field input:focus { outline: 1px solid var(--accent); border-color: var(--accent); }
    .login-error {
        font-size: 12px;
        color: var(--fg-error, #e06c75);
        text-align: center;
    }
    .login-btn {
        padding: 8px;
        background: var(--accent);
        color: #fff;
        border: none;
        border-radius: 4px;
        font-size: 13px;
        cursor: pointer;
        justify-content: center;
    }
    .login-btn:hover:not(:disabled) { background: var(--accent-hov); }
    .login-btn:disabled { opacity: 0.5; cursor: default; }

    /* ── Updating overlay ──────────────────────────────────────────── */
    .updating-overlay {
        position: fixed;
        inset: 0;
        background: rgba(0,0,0,0.6);
        display: flex;
        align-items: center;
        justify-content: center;
        z-index: 2000;
    }
    .updating-box {
        display: flex;
        align-items: center;
        gap: 12px;
        background: var(--bg-panel);
        border: 1px solid var(--border);
        border-radius: 6px;
        padding: 20px 28px;
        font-size: 14px;
        color: var(--fg);
    }
    .updating-box svg { animation: spin 1s linear infinite; color: #f90; }
    @keyframes spin { to { transform: rotate(360deg); } }
</style>
