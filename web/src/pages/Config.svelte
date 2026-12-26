<script lang="ts">
    import { onMount } from 'svelte';
    import { getConfig, putConfig, setupAuth, getDaemonStatus, getBrokerStatus, listMatterDevices, getHomeStatus, setHomeEnabled, getHaSettings, discoverHa, startHaPairing, testHa, saveHaSettings, setHaEnabled, disconnectHa, type AuthMode, type BrokerStatus, type HomeStatus, type HaSettings, type HaFoundInstance } from '../lib/api.js';
    import ConfirmDialog from '../lib/ConfirmDialog.svelte';
    import InputDialog from '../lib/InputDialog.svelte';
    import { resolveCommitMode, type CommitMode } from '../lib/git-commit.js';
    import { subscribeWs } from '../lib/ws.js';
    import { getTheme, setTheme, type Theme } from '../lib/theme.js';
    import L from 'leaflet';
    import 'leaflet/dist/leaflet.css';
    import markerIconUrl from 'leaflet/dist/images/marker-icon.png?url';
    import markerRetinaUrl from 'leaflet/dist/images/marker-icon-2x.png?url';
    import markerShadowUrl from 'leaflet/dist/images/marker-shadow.png?url';

    // Fix Leaflet default icon paths when bundled with Vite
    delete (L.Icon.Default.prototype as any)._getIconUrl;
    L.Icon.Default.mergeOptions({ iconUrl: markerIconUrl, iconRetinaUrl: markerRetinaUrl, shadowUrl: markerShadowUrl });

    let theme = $state<Theme>(getTheme());
    let dataDir = $state('~/.she');

    // ── field state ───────────────────────────────────────────────────────
    // MQTT
    let mqttProtocol   = $state('mqtt');
    let mqttHost       = $state('');
    let mqttUsername   = $state('');
    let mqttPassword   = $state('');
    let mqttCa         = $state('');
    let mqttCert       = $state('');
    let mqttKey        = $state('');
    let mqttName       = $state('logic');
    let varPrefix      = $state('var');
    let mqttVersion    = $state('');
    let disableVars    = $state(false);

    // Additional brokers: config "brokers": { <name>: { url, username, …, mirror: [] } }
    interface MirrorRule { dir: 'in' | 'out'; from: string; to: string }
    interface ExtraBroker {
        id: number; name: string; protocol: string; host: string;
        username: string; password: string; ca: string; cert: string; key: string; mqttVersion: string;
        mirror: MirrorRule[];
    }
    let extraBrokers = $state<ExtraBroker[]>([]);
    let brokerStatus = $state<Record<string, BrokerStatus>>({});
    let _brokerSeq = 0;
    const BROKER_NAME_RE = /^[A-Za-z0-9_-]+$/;
    function newBroker(): ExtraBroker {
        return { id: ++_brokerSeq, name: '', protocol: 'mqtt', host: '', username: '', password: '', ca: '', cert: '', key: '', mqttVersion: '', mirror: [] };
    }
    function brokerFromConfig(name: string, def: Record<string, unknown>): ExtraBroker {
        const b = newBroker();
        b.name = name;
        const url = typeof def.url === 'string' ? def.url : '';
        try {
            const u = new URL(url);
            b.protocol = u.protocol.replace(':', '');
            b.host = u.host;
        } catch {
            b.host = url;
        }
        for (const k of ['username', 'password', 'ca', 'cert', 'key'] as const) if (typeof def[k] === 'string') b[k] = def[k] as string;
        if (def.mqttVersion !== undefined && def.mqttVersion !== null) b.mqttVersion = String(def.mqttVersion);
        if (Array.isArray(def.mirror)) {
            b.mirror = (def.mirror as Record<string, unknown>[])
                .filter((r) => r && typeof r === 'object')
                .map((r) => ({ dir: r.dir === 'out' ? 'out' : 'in', from: typeof r.from === 'string' ? r.from : '', to: typeof r.to === 'string' ? r.to : '' }));
        }
        return b;
    }
    function brokerToConfig(b: ExtraBroker): Record<string, unknown> {
        const def: Record<string, unknown> = { url: `${b.protocol}://${b.host}` };
        if (b.username) def.username = b.username;
        if (b.password) def.password = b.password;
        if (b.ca) def.ca = b.ca;
        if (b.cert) def.cert = b.cert;
        if (b.key) def.key = b.key;
        if (b.mqttVersion) def.mqttVersion = b.mqttVersion;
        const rules = b.mirror.filter((r) => r.from.trim()).map((r) => (r.to.trim() && r.to.trim() !== r.from.trim() ? { dir: r.dir, from: r.from.trim(), to: r.to.trim() } : { dir: r.dir, from: r.from.trim() }));
        if (rules.length) def.mirror = rules;
        return def;
    }
    /** a problem in a card that stops the save, or null */
    function brokerProblem(b: ExtraBroker): string | null {
        if (!b.name.trim()) return 'A broker needs a name — it is what scripts call: she.mqtt(\'name\').';
        if (!BROKER_NAME_RE.test(b.name)) return `Broker name "${b.name}": letters, digits, - and _ only.`;
        if (extraBrokers.filter((o) => o.name === b.name).length > 1) return `Two additional brokers are named "${b.name}".`;
        if (!b.host.trim()) return `Broker "${b.name}": the host is missing.`;
        for (const r of b.mirror) if (!r.from.trim()) return `Broker "${b.name}": a mirror rule has no source filter.`;
        return null;
    }
    function addBroker() { extraBrokers = [...extraBrokers, newBroker()]; }
    async function removeBroker(b: ExtraBroker) {
        const ok = await dialog.show(
            `Remove the additional broker "${b.name || '(unnamed)'}"? Scripts calling she.mqtt('${b.name}') will fail to load after the restart${b.mirror.length ? `, and its ${b.mirror.length} mirror rule${b.mirror.length === 1 ? '' : 's'} stop` : ''}.`,
            { confirm: 'Remove', danger: true },
        );
        if (ok) extraBrokers = extraBrokers.filter((o) => o.id !== b.id);
    }
    function addRule(b: ExtraBroker, rule?: MirrorRule) { b.mirror = [...b.mirror, rule ?? { dir: 'in', from: '', to: '' }]; }
    function removeRule(b: ExtraBroker, i: number) { b.mirror = b.mirror.filter((_, k) => k !== i); }
    /** the preset "everything in under <name>/" */
    function presetEverything(b: ExtraBroker) {
        const name = b.name.trim() || 'broker';
        addRule(b, { dir: 'in', from: '#', to: `${name}/#` });
    }
    /** the preset "mqtt-smarthome adapter": its status and connected topics in, its set topics out */
    async function presetAdapter(b: ExtraBroker) {
        const inst = await inputDialog.show('The adapter instance name on the additional broker (the first topic segment, e.g. "hm" or "zigbee"):', { placeholder: 'instance', confirm: 'Add rules' });
        if (!inst) return;
        const i = inst.trim().replace(/\/.*$/, '');
        addRule(b, { dir: 'in', from: `${i}/status/#`, to: '' });
        addRule(b, { dir: 'in', from: `${i}/connected`, to: '' });
        addRule(b, { dir: 'out', from: `${i}/set/#`, to: '' });
    }
    function applyBrokerStatus(list: BrokerStatus[] | undefined) {
        if (!Array.isArray(list)) return;
        const next: Record<string, BrokerStatus> = {};
        for (const st of list) next[st.name] = st;
        brokerStatus = next;
    }
    let inputDialog: { show(msg: string, opts?: { placeholder?: string; confirm?: string; initial?: string }): Promise<string | null> };
    onMount(() => subscribeWs('mqtt:brokers', (msg) => applyBrokerStatus((msg as { brokers?: BrokerStatus[] }).brokers)));

    // Home model: switched at once through its own API, not saved with the config file
    let home        = $state<HomeStatus | null>(null);
    let homeBusy    = $state(false);
    let homeErr     = $state('');
    // the language the default functions are named in: asked once, at the first switch-on
    let homeLang    = $state<'en' | 'de'>('en');
    onMount(async () => {
        try { home = await getHomeStatus(); } catch { /* an older daemon: the section stays empty */ }
    });
    async function onHomeEnabledChange(val: boolean) {
        homeBusy = true;
        homeErr = '';
        try {
            home = await setHomeEnabled(val, val && !home?.language ? homeLang : undefined);
        } catch (e: any) {
            homeErr = e.message;
        } finally {
            homeBusy = false;
        }
    }

    // Home Assistant: discovery, pairing through HA's login, a pasted token; applied without a restart
    let ha          = $state<HaSettings | null>(null);
    let haFound     = $state<HaFoundInstance[] | null>(null);
    let haSearching = $state(false);
    let haUrl       = $state('');
    let haToken     = $state('');
    let haShowToken = $state(false);
    let haBusy      = $state(false);
    let haMsg       = $state('');
    let haErr       = $state('');
    let haRemoveToken = $state(true);
    const HA_STATUS: Record<string, string> = { ready: 'Connected', loading: 'Connecting…', stale: 'Not reachable — retrying', disabled: 'Off' };

    async function loadHa() {
        try {
            ha = await getHaSettings();
            if (!haUrl && ha.url) haUrl = ha.url;
        } catch { /* an older daemon: the section stays empty */ }
    }
    async function searchHa() {
        haSearching = true;
        try {
            const r = await discoverHa();
            haFound = r.instances;
            if (!haUrl && r.instances[0]) haUrl = r.instances[0].url;
        } catch {
            haFound = [];
        } finally {
            haSearching = false;
        }
    }
    onMount(() => {
        void loadHa().then(() => { if (!ha?.url) void searchHa(); });
        const onMessage = (e: MessageEvent) => {
            if (e.origin !== location.origin || e.data?.type !== 'she-ha-paired') return;
            haBusy = false;
            if (e.data.ok) { haMsg = e.data.text; haErr = ''; } else { haErr = e.data.text; haMsg = ''; }
            void loadHa();
        };
        window.addEventListener('message', onMessage);
        return () => window.removeEventListener('message', onMessage);
    });
    async function haRun(fn: () => Promise<string | void>) {
        haBusy = true; haErr = ''; haMsg = '';
        try {
            const m = await fn();
            if (m) haMsg = m;
        } catch (e: any) {
            haErr = e.message;
        } finally {
            haBusy = false;
            void loadHa();
        }
    }
    async function pairHa() {
        haErr = ''; haMsg = '';
        // opened in the click, before the await: a window opened later is blocked as a popup
        const popup = window.open('', 'she-ha-pair', 'width=520,height=760');
        try {
            const { authorizeUrl } = await startHaPairing(haUrl, location.origin);
            if (popup) { popup.location.href = authorizeUrl; haMsg = 'Log in to Home Assistant in the window that opened…'; }
            else location.href = authorizeUrl;
        } catch (e: any) {
            popup?.close();
            haErr = e.message;
        }
    }
    const testHaNow = () => haRun(async () => {
        const r = await testHa(haUrl, haToken || undefined);
        if (!r.ok) throw new Error(r.error || 'not reachable');
        return `Reached ${r.locationName ?? 'Home Assistant'} ${r.version ?? ''} as ${r.user ?? 'unknown user'}.`;
    });
    const saveHaToken = () => haRun(async () => {
        const r = await saveHaSettings(haUrl, haToken || undefined);
        haToken = '';
        window.dispatchEvent(new CustomEvent('she:config-changed'));
        return `Connected to ${r.info?.locationName ?? 'Home Assistant'}.`;
    });
    const toggleHa = (on: boolean) => haRun(async () => { await setHaEnabled(on); window.dispatchEvent(new CustomEvent('she:config-changed')); });
    async function disconnectHaNow() {
        const ok = await dialog.show(haRemoveToken
            ? 'Disconnect from Home Assistant and delete the token (in Secrets, and in Home Assistant if she created it)?'
            : 'Disconnect from Home Assistant? The token stays in Secrets.', { confirm: 'Disconnect' });
        if (!ok) return;
        await haRun(async () => {
            const r = await disconnectHa(haRemoveToken);
            haUrl = '';
            window.dispatchEvent(new CustomEvent('she:config-changed'));
            return haRemoveToken && !r.revoked && ha?.tokenName ? 'Disconnected. The token could not be deleted in Home Assistant; remove it in your HA profile.' : 'Disconnected.';
        });
    }

    // Mosquitto management
    let brokerEnabled  = $state(false);
    let brokerChecking = $state(false);

    // Adapters management (xyz2mqtt adapter instances)
    let servicesEnabled = $state(false);
    let loadedPublishers = 'hobbyquaker';   // as read: a list nobody edited here is not written back (the catalog adds to it, too)
    let servicesPublishers = $state('hobbyquaker');   // comma-separated npm user names whose packages the catalog lists
    // the catalog trusts an author with one click; show it here unless the field is being edited
    onMount(() => {
        const changed = (e: Event) => {
            if (servicesPublishers !== loadedPublishers) return;
            servicesPublishers = loadedPublishers = (e as CustomEvent<string[]>).detail.join(', ');
        };
        window.addEventListener('she:publishers-changed', changed);
        return () => window.removeEventListener('she:publishers-changed', changed);
    });
    // Matter controller
    let matterEnabled  = $state(false);
    let matterStorage  = $state('');   // path; empty = use daemon default (<data-dir>/matter)
    let matterChecking = $state(false);

    // Web server
    let port           = $state<number | ''>(8080);
    let bindAddress    = $state('');

    // Authentication
    let authMode       = $state<AuthMode>('none');
    let authPassword   = $state('');
    let authProxyHeader = $state('X-Remote-User');
    let authProxyLogoutUrl = $state('');
    let authSaving     = $state(false);
    let authMsg        = $state('');
    let authErr        = $state('');

    // Scripts
    let dir            = $state('');
    let disableWatch   = $state(false);
    /** commits of script changes: off, a dialog, or automatic — gitCommitMode (the old gitAutoCommit: true reads as auto) */
    let gitCommitMode  = $state<CommitMode>('off');
    /** auto mode: the AI writes the message, the default when it fails or is not configured — gitCommitAi */
    let gitCommitAi    = $state(false);
    /** the AI for commit messages: a provider entry id ('' = the assistant's default) — gitCommitAiProvider */
    let gitCommitAiProvider = $state('');
    /** a model for commit messages ('' = the entry's model) — gitCommitAiModel */
    let gitCommitAiModel    = $state('');
    let gitAutoPush    = $state(false);
    let timezone       = $state('');
    let locale         = $state('');
    let holidays       = $state('');
    let holidaysExtra  = $state('');   // one per line: MM-DD or YYYY-MM-DD, optionally followed by a name
    let updateChannel  = $state<'stable' | 'beta'>('stable');

    // Holiday regions of the daemon's table (src/lib/holidays.js) — a unit test keeps the two in step
    const HOLIDAY_REGIONS: [string, string][] = [
        ['DE', 'Deutschland (bundesweite Feiertage)'],
        ['DE-BW', 'Baden-Württemberg'], ['DE-BY', 'Bayern'], ['DE-BE', 'Berlin'], ['DE-BB', 'Brandenburg'],
        ['DE-HB', 'Bremen'], ['DE-HH', 'Hamburg'], ['DE-HE', 'Hessen'], ['DE-MV', 'Mecklenburg-Vorpommern'],
        ['DE-NI', 'Niedersachsen'], ['DE-NW', 'Nordrhein-Westfalen'], ['DE-RP', 'Rheinland-Pfalz'], ['DE-SL', 'Saarland'],
        ['DE-SN', 'Sachsen'], ['DE-ST', 'Sachsen-Anhalt'], ['DE-SH', 'Schleswig-Holstein'], ['DE-TH', 'Thüringen'],
        ['AT', 'Österreich'],
    ];

    // Solar events
    let latitude       = $state<number | ''>(48.7408);
    let longitude      = $state<number | ''>(9.1778);

    // Solar map / geolocation
    let showMap        = $state(false);
    let mapEl          = $state<HTMLDivElement | undefined>(undefined);
    let geoLoading     = $state(false);
    let leafletMarker  = $state<L.Marker | null>(null);

    // Logging
    let verbosity      = $state('info');

    // Script engine
    let heartbeatEnabled   = $state(false);
    let heartbeatInterval  = $state<number | ''>(50);
    let heartbeatThreshold = $state<number | ''>(300);
    let safeModeAutoDetect = $state(true);
    let scriptTimeout      = $state<number | ''>(5000);

    // sheDB
    let dbEnabled      = $state(true);  // default enabled
    let dbPath         = $state('');
    let dbPrefix       = $state('');
    let dbPublish      = $state(false);
    let dbRetain       = $state(false);


    // InfluxDB
    let influxVersion  = $state<'1' | '2'>('2');
    let influxUrl      = $state('');
    let influxToken    = $state('');
    let influxOrg      = $state('');
    let influxBucket   = $state('');
    let influxDatabase = $state('');
    let influxUsername = $state('');
    let influxPassword = $state('');
    // Elasticsearch: the connection she.elastic and the AI's message tools use; other keys of the block are kept
    let elasticNode     = $state('');
    let elasticAuth     = $state<'none' | 'apiKey' | 'basic'>('none');
    let elasticApiKey   = $state('');
    let elasticUsername = $state('');
    let elasticPassword = $state('');
    let elasticRest: Record<string, unknown> = {};

    // AI Assistant
    interface AiPreset {
        id: string; label: string; provider: string;
        baseUrl: string; defaultModel: string;
        freeNote: string; apiKeyUrl: string;
        keyOptional?: boolean; // a local or self-hosted server: a key only if the server asks for one
    }
    const AI_PRESETS: AiPreset[] = [
        { id: 'custom',    label: 'OpenAI-compatible (self-hosted, custom URL)', provider: 'openai', baseUrl: '',                                                  defaultModel: '',                           freeNote: '',                                              apiKeyUrl: '', keyOptional: true },
        { id: 'ollama',    label: 'Ollama (native API)',                  provider: 'ollama',    baseUrl: '',                                                         defaultModel: '',                           freeNote: '',                                              apiKeyUrl: '', keyOptional: true },
        { id: 'lmstudio',  label: 'LM Studio (local)',                    provider: 'openai',    baseUrl: 'http://localhost:1234',                                     defaultModel: '',                           freeNote: '',                                              apiKeyUrl: '', keyOptional: true },
        { id: 'groq',      label: 'Groq — gpt-oss-120b (free)',           provider: 'openai',    baseUrl: 'https://api.groq.com/openai/v1',                           defaultModel: 'openai/gpt-oss-120b',        freeNote: '1 000 req/day · 30 RPM · no credit card needed', apiKeyUrl: 'https://console.groq.com/keys' },
        { id: 'gemini',    label: 'Google Gemini 3.5 Flash-Lite (free)',   provider: 'openai',    baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai',  defaultModel: 'gemini-3.5-flash-lite',      freeNote: 'about 500 req/day · no credit card; limits in AI Studio', apiKeyUrl: 'https://aistudio.google.com/apikey' },
        { id: 'openai',    label: 'OpenAI (paid)',                         provider: 'openai',    baseUrl: 'https://api.openai.com/v1',                                                         defaultModel: 'gpt-4o-mini',                freeNote: '',                                              apiKeyUrl: 'https://platform.openai.com/api-keys' },
        { id: 'anthropic', label: 'Anthropic (paid)',                      provider: 'anthropic', baseUrl: '',                                                         defaultModel: 'claude-haiku-4-5-20251001',    freeNote: '',                                              apiKeyUrl: 'https://console.anthropic.com/settings/keys' },
    ];

    // Several provider entries (roadmap I14): each one a preset with its own URL, model and key; one is the default
    interface AiEntry { id: string; label: string; preset: string; provider: string; baseUrl: string; model: string; apiKey: string }
    let aiEntries = $state<AiEntry[]>([]);
    let aiDefault = $state('');
    let aiSettings: Record<string, unknown> = {}; // toolResultChars, fetchAllow, elasticIndex, … — kept as loaded

    function newEntry(presetId = 'custom'): AiEntry {
        const p = AI_PRESETS.find(x => x.id === presetId) ?? AI_PRESETS[0];
        let id = p.id;
        for (let n = 2; aiEntries.some(e => e.id === id); n++) id = p.id + '-' + n;
        return { id, label: p.label.replace(/ \(.*\)$/, '').replace(/ —.*$/, ''), preset: p.id, provider: p.provider, baseUrl: p.baseUrl, model: p.defaultModel, apiKey: '' };
    }
    function addEntry() {
        aiEntries = [...aiEntries, newEntry()];
        if (!aiDefault) aiDefault = aiEntries[0].id;
    }
    function removeEntry(id: string) {
        aiEntries = aiEntries.filter(e => e.id !== id);
        if (aiDefault === id) aiDefault = aiEntries[0]?.id ?? '';
    }

    function detectAiPreset(provider: string, baseUrl: string): string {
        if (provider === 'anthropic') return 'anthropic';
        if (provider === 'ollama')    return 'ollama';
        if (!baseUrl || baseUrl.includes('api.openai.com')) return 'openai';
        if (baseUrl.includes('localhost:1234'))  return 'lmstudio';
        if (baseUrl.includes('groq.com'))        return 'groq';
        if (baseUrl.includes('googleapis.com'))  return 'gemini';
        return 'custom';
    }

    function onPresetChange(entry: AiEntry) {
        const p = AI_PRESETS.find(x => x.id === entry.preset);
        if (!p) return;
        entry.provider = p.provider;
        entry.baseUrl = p.baseUrl;
        entry.model = p.defaultModel;
        // the key stays: a self-hosted server may need one whatever the preset
    }

    const presetOf = (entry: AiEntry) => AI_PRESETS.find(p => p.id === entry.preset);

    // Unknown keys from config.json — preserved on save
    let extra          = $state<Record<string, unknown>>({});

    const KNOWN = new Set([
        'url', 'name', 'variablePrefix', 'disableVariables',
        'mqttUsername', 'mqttPassword', 'mqttCa', 'mqttCert', 'mqttKey', 'mqttVersion',
        'brokers',
        'port', 'bindAddress', 'auth', 'password', 'proxyHeader', 'proxyLogoutUrl',
        'dir', 'disableWatch', 'gitAutoCommit', 'gitAutoPush', 'gitCommitMode', 'gitCommitAi', 'gitCommitAiProvider', 'gitCommitAiModel',
        'latitude', 'longitude', 'timezone', 'locale', 'holidays', 'holidaysExtra',
        'updateChannel',
        'verbosity',
        'dbPath', 'dbPrefix', 'dbPublish', 'dbRetain',
        'influx',
        'elastic', // handled explicitly: node and auth, the rest of the block is kept
        'ai',
        'broker', // handled explicitly in load/save for broker.enabled
        'services', // handled explicitly in load/save for services.enabled
        'matter-storage', // handled explicitly
    ]);

    // ── Leaflet map ────────────────────────────────────────────────────────
    $effect(() => {
        if (!mapEl) return;
        const lat = typeof latitude  === 'number' ? latitude  : 48.7408;
        const lng = typeof longitude === 'number' ? longitude : 9.1778;

        const map = L.map(mapEl).setView([lat, lng], 10);
        L.tileLayer('https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png', {
            attribution: '© <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a>',
        }).addTo(map);

        const marker = L.marker([lat, lng], { draggable: true }).addTo(map);
        leafletMarker = marker;

        const onPos = (pos: L.LatLng) => {
            latitude  = +pos.lat.toFixed(6);
            longitude = +pos.lng.toFixed(6);
        };
        marker.on('dragend', () => onPos(marker.getLatLng()));
        map.on('click', (e) => { marker.setLatLng(e.latlng); onPos(e.latlng); });

        return () => {
            leafletMarker = null;
            map.remove();
        };
    });

    // Keep marker in sync when lat/lon text inputs change
    $effect(() => {
        if (!leafletMarker || latitude === '' || longitude === '') return;
        leafletMarker.setLatLng([Number(latitude), Number(longitude)]);
    });

    let dialog: { show(msg: string, opts?: { confirm?: string; danger?: boolean; alert?: boolean }): Promise<boolean> };

    function geolocate() {
        if (!navigator.geolocation) { dialog.show('Geolocation is not supported by this browser.', { alert: true }); return; }
        geoLoading = true;
        navigator.geolocation.getCurrentPosition(
            (pos) => {
                latitude  = +pos.coords.latitude.toFixed(6);
                longitude = +pos.coords.longitude.toFixed(6);
                geoLoading = false;
            },
            () => { geoLoading = false; }
        );
    }

    // ── status ────────────────────────────────────────────────────────────
    let loading = $state(true);
    let saving  = $state(false);
    let msg     = $state('');
    let errMsg  = $state('');

    // ── left nav / search ─────────────────────────────────────────────────
    let search        = $state('');
    let activeSection = $state('appearance');

    const SECTIONS = [
        { id: 'appearance', label: 'Appearance',    terms: ['theme','color','dark','light'] },
        { id: 'auth',       label: 'Authentication', terms: ['auth','password','login','proxy','header','nginx','authentik','secure'] },
        { id: 'mqtt',       label: 'MQTT',         terms: ['broker','url','client','name','variable','prefix','protocol','version','mqtt5','additional','secondary','mirror','brokers'] },
        { id: 'broker',  label: 'Mosquitto',        terms: ['mosquitto','broker','mqtt broker','management','dynsec'] },
        { id: 'services', label: 'Adapters',        terms: ['adapters','adapter management','services','xyz2mqtt','2mqtt','interfaces','instances','systemd','fleet'] },
        { id: 'matter',  label: 'Matter controller', terms: ['matter','thread','zigbee','iot','devices','smart home controller'] },
        { id: 'webserver',  label: 'Web server',   terms: ['port','http','server','bind','address'] },
        { id: 'updates',    label: 'Updates',      terms: ['update','channel','stable','beta','pre-release','release','version','github'] },
        { id: 'scripts',    label: 'Scripts',      terms: ['directory','watch','hot reload','dir'] },
        { id: 'git',        label: 'Git',           terms: ['git','auto commit','auto push','commit','push','repository','commit message','ai','ask'] },
        { id: 'solar',      label: 'Location',      terms: ['latitude','longitude','sunrise','sunset','geo','timezone','time zone','iana','schedule','locale','holidays','holiday','feiertag','she.time'] },
        { id: 'shedb',      label: 'sheDB',        terms: ['database','db','shedb','path','retain','enable'] },
        { id: 'homeassistant', label: 'Home Assistant', terms: ['home assistant','hass','ha','token','pairing','pair','discovery','mdns','zeroconf','she.ha'] },
        { id: 'home',       label: 'Home model',   terms: ['home','model','devices','entities','rooms','floors','functions','labels','discovery','home assistant'] },
        { id: 'influx',     label: 'InfluxDB',     terms: ['influx','influxdb','time series','history','token','org','bucket','database','flux','influxql'] },
        { id: 'elastic',    label: 'Elasticsearch', terms: ['elastic','elasticsearch','search','index','messages','api key','she.elastic'] },
        { id: 'logging',    label: 'Logging',      terms: ['verbosity','debug','info','warn','error'] },
        { id: 'engine',     label: 'Script engine', terms: ['heartbeat','event loop','lag','blocking','performance','safe mode','recovery','timeout'] },
        { id: 'ai',         label: 'AI Assistant', terms: ['llm','ollama','openai','anthropic','model','provider','base url'] },
    ] as const;

    let visibleSections = $derived(
        SECTIONS.filter(sec => {
            const q = search.trim().toLowerCase();
            return !q || sec.label.toLowerCase().includes(q) || sec.terms.some(t => t.includes(q));
        })
    );

    function scrollTo(id: string) {
        activeSection = id;
        document.getElementById('sec-' + id)?.scrollIntoView({ behavior: 'smooth', block: 'start' });
    }

    onMount(async () => {
        try {
            const st = await getDaemonStatus();
            if (st.dataDir) dataDir = st.dataDir;
            applyBrokerStatus(st.brokers);
        } catch { /* best-effort */ }
        try {
            const cfg = await getConfig();
            if (typeof cfg.url === 'string' && cfg.url) {
                try {
                    const u = new URL(cfg.url);
                    mqttProtocol = u.protocol.replace(':', '');
                    mqttHost     = u.host;
                } catch {
                    mqttHost = cfg.url;
                }
            }
            if (typeof cfg.mqttUsername === 'string') mqttUsername = cfg.mqttUsername;
            if (typeof cfg.mqttPassword === 'string') mqttPassword = cfg.mqttPassword;
            if (typeof cfg.mqttCa   === 'string') mqttCa   = cfg.mqttCa;
            if (typeof cfg.mqttCert === 'string') mqttCert = cfg.mqttCert;
            if (typeof cfg.mqttKey  === 'string') mqttKey  = cfg.mqttKey;
            if (typeof cfg.mqttVersion === 'string') mqttVersion = cfg.mqttVersion;
            if (cfg.brokers && typeof cfg.brokers === 'object' && !Array.isArray(cfg.brokers)) {
                extraBrokers = Object.entries(cfg.brokers as Record<string, Record<string, unknown>>).filter(([, d]) => d && typeof d === 'object').map(([n, d]) => brokerFromConfig(n, d));
            }
            if (typeof cfg.name             === 'string')  mqttName     = cfg.name;
            if (typeof cfg.variablePrefix   === 'string')  varPrefix    = cfg.variablePrefix;
            if (typeof cfg.disableVariables === 'boolean') disableVars  = cfg.disableVariables;
            if (typeof cfg.port             === 'number')  port         = cfg.port;
            if (typeof cfg.bindAddress      === 'string')  bindAddress  = cfg.bindAddress;
            if (typeof cfg.auth             === 'string')  authMode     = cfg.auth as AuthMode;
            if (typeof cfg.proxyHeader      === 'string')  authProxyHeader = cfg.proxyHeader;
            if (typeof cfg.proxyLogoutUrl   === 'string')  authProxyLogoutUrl = cfg.proxyLogoutUrl;
            if (typeof cfg.dir              === 'string')  dir          = cfg.dir;
            if (typeof cfg.disableWatch     === 'boolean') disableWatch = cfg.disableWatch;
            const commit = resolveCommitMode(cfg);
            gitCommitMode = commit.mode;
            gitCommitAi   = commit.ai;
            gitAutoPush   = commit.autoPush;
            gitCommitAiProvider = typeof cfg.gitCommitAiProvider === 'string' ? cfg.gitCommitAiProvider : '';
            gitCommitAiModel    = typeof cfg.gitCommitAiModel    === 'string' ? cfg.gitCommitAiModel    : '';
            if (typeof cfg.latitude         === 'number')  latitude     = cfg.latitude;
            if (typeof cfg.longitude        === 'number')  longitude    = cfg.longitude;
            if (typeof cfg.timezone         === 'string')  timezone     = cfg.timezone;
            if (typeof cfg.locale           === 'string')  locale       = cfg.locale;
            if (typeof cfg.holidays         === 'string')  holidays     = cfg.holidays;
            if (Array.isArray(cfg.holidaysExtra)) {
                holidaysExtra = (cfg.holidaysExtra as unknown[])
                    .map(x => typeof x === 'string' ? x : (x && typeof x === 'object' && 'date' in x) ? `${(x as { date: string; name?: string }).date}${(x as { name?: string }).name ? ' ' + (x as { name?: string }).name : ''}` : '')
                    .filter(Boolean).join('\n');
            }
            if (cfg.updateChannel === 'beta' || cfg.updateChannel === 'stable') updateChannel = cfg.updateChannel;
            if (typeof cfg.verbosity        === 'string')  verbosity    = cfg.verbosity;
            if (typeof cfg.heartbeat === 'object' && cfg.heartbeat !== null) {
                const hb = cfg.heartbeat as Record<string, unknown>;
                if (typeof hb.enabled   === 'boolean') heartbeatEnabled   = hb.enabled;
                if (typeof hb.interval  === 'number')  heartbeatInterval  = hb.interval;
                if (typeof hb.threshold === 'number')  heartbeatThreshold = hb.threshold;
            }
            if (typeof cfg.safeModeAutoDetect === 'boolean') safeModeAutoDetect = cfg.safeModeAutoDetect;
            if (typeof cfg.scriptTimeout      === 'number')  scriptTimeout      = cfg.scriptTimeout;
            if (typeof cfg.dbPath === 'string') {
                dbEnabled = cfg.dbPath !== ''; // empty string = explicitly disabled
                dbPath    = cfg.dbPath;
            } else {
                dbEnabled = true; // key absent = daemon uses default = enabled
                dbPath    = '';
            }
            if (typeof cfg.dbPrefix         === 'string')  dbPrefix     = cfg.dbPrefix;
            if (typeof cfg.dbPublish        === 'boolean') dbPublish    = cfg.dbPublish;
            if (typeof cfg.dbRetain         === 'boolean') dbRetain     = cfg.dbRetain;
            const inf = cfg.influx as Record<string, unknown> | undefined;
            if (inf) {
                influxVersion = (Number(inf.version) === 1 || (!!inf.database && !inf.token)) ? '1' : '2';
                if (typeof inf.url      === 'string') influxUrl      = inf.url;
                if (typeof inf.token    === 'string') influxToken    = inf.token;
                if (typeof inf.org      === 'string') influxOrg      = inf.org;
                if (typeof inf.bucket   === 'string') influxBucket   = inf.bucket;
                if (typeof inf.database === 'string') influxDatabase = inf.database;
                if (typeof inf.username === 'string') influxUsername = inf.username;
                if (typeof inf.password === 'string') influxPassword = inf.password;
            }
            const el = cfg.elastic as Record<string, unknown> | undefined;
            if (el) {
                const { node, auth, ...rest } = el;
                elasticRest = rest;
                if (typeof node === 'string') elasticNode = node;
                const a = (auth ?? {}) as Record<string, unknown>;
                if (typeof a.apiKey === 'string') { elasticAuth = 'apiKey'; elasticApiKey = a.apiKey; }
                else if (typeof a.username === 'string') {
                    elasticAuth = 'basic';
                    elasticUsername = a.username;
                    if (typeof a.password === 'string') elasticPassword = a.password;
                }
            }
            const brokerCfg = cfg.broker as Record<string, unknown> | undefined;
            brokerEnabled = brokerCfg?.enabled === true;
            const ms = cfg['matter-storage'] as string | undefined;
            matterEnabled = !!ms;
            matterStorage = (ms && typeof ms === 'string' && ms !== 'true') ? ms : '';
            const ai = cfg.ai as Record<string, unknown> | undefined;
            const raw = Array.isArray(ai?.providers)
                ? (ai!.providers as Record<string, unknown>[])
                : ai?.provider ? [{ id: ai.provider, label: ai.provider, provider: ai.provider, baseUrl: ai.baseUrl, model: ai.model, apiKey: ai.apiKey }] : [];
            aiEntries = raw.filter(e => e && typeof e.provider === 'string').map((e, i) => ({
                id: String(e.id ?? (e.provider as string) + (i ? '-' + i : '')),
                label: String(e.label ?? e.id ?? e.provider),
                preset: detectAiPreset(e.provider as string, (e.baseUrl as string) ?? ''),
                provider: e.provider as string,
                baseUrl: (e.baseUrl as string) ?? '',
                model: (e.model as string) ?? '',
                apiKey: (e.apiKey as string) ?? '',
            }));
            aiDefault = aiEntries.some(e => e.id === ai?.default) ? String(ai!.default) : (aiEntries[0]?.id ?? '');
            aiSettings = {};
            for (const [k, v] of Object.entries(ai ?? {})) if (!['provider', 'baseUrl', 'model', 'apiKey', 'providers', 'default'].includes(k)) aiSettings[k] = v;
            extra = captureExtra(cfg);
            const servicesCfg = cfg.services as Record<string, unknown> | undefined;
            servicesEnabled = servicesCfg?.enabled === true;
            const tp = servicesCfg?.trustedPublishers;
            servicesPublishers = loadedPublishers = Array.isArray(tp) ? tp.join(', ') : 'hobbyquaker';
        } catch (e: any) {
            errMsg = e.message;
        } finally {
            loading = false;
        }
    });

    async function saveAuth() {
        authErr = '';
        authMsg = '';
        if (authMode === 'password' && !authPassword) {
            authErr = 'A password is required to enable password authentication.';
            return;
        }
        authSaving = true;
        try {
            await setupAuth(
                authMode,
                authMode === 'password' ? authPassword : undefined,
                authMode === 'proxy' ? authProxyHeader : undefined,
                authMode === 'proxy' ? authProxyLogoutUrl : undefined,
            );
            authPassword = '';
            authMsg = 'Authentication settings saved.';
        } catch (e: any) {
            authErr = e.message;
        } finally {
            authSaving = false;
        }
    }

    async function onDbEnabledChange(val: boolean) {
        if (val) { dbEnabled = true; return; }
        let docCount = 0;
        try {
            const st = await getDaemonStatus();
            docCount = st.dbDocs ?? 0;
        } catch { /* best-effort */ }
        if (docCount > 0) {
            const ok = await dialog.show(
                `sheDB contains ${docCount} document${docCount === 1 ? '' : 's'}. Disabling it will hide the DB page but data on disk is preserved and can be re-enabled later. Continue?`,
                { confirm: 'Disable anyway', danger: true },
            );
            if (!ok) return;
        }
        dbEnabled = false;
    }

    async function onMatterEnabledChange(val: boolean) {
        if (val) { matterEnabled = true; return; }
        matterChecking = true;
        try {
            const devices = await listMatterDevices();
            if (devices.length > 0) {
                await dialog.show(
                    `Cannot disable the Matter controller: ${devices.length} device${devices.length === 1 ? ' is' : 's are'} still paired. Unpair all devices first via the Matter page.`,
                    { alert: true } as any,
                );
                return;
            }
        } catch {
            // listMatterDevices may fail if Matter is already stopped — proceed
        } finally {
            matterChecking = false;
        }
        matterEnabled = false;
    }

    async function onBrokerEnabledChange(val: boolean) {
        if (val) { brokerEnabled = true; return; }
        // Turning OFF — guard against active dynsec or SSH config
        brokerChecking = true;
        try {
            const st = await getBrokerStatus();
            if (st.dynsec?.configured) {
                await dialog.show(
                    'Cannot disable mosquitto management: the dynamic security plugin is still configured. Remove it first via Broker → Status.',
                    { alert: true } as any,
                );
                return;
            }
            if (st.sshConfigured) {
                const ok = await dialog.show(
                    'An SSH broker connection is configured. Disabling mosquitto management will hide the Broker page but your configuration will be preserved.',
                    { confirm: 'Disable anyway', danger: true },
                );
                if (!ok) return;
            }
        } catch {
            // getBrokerStatus may fail if broker was never configured — proceed
        } finally {
            brokerChecking = false;
        }
        brokerEnabled = false;
    }

    /** Everything this page does not edit itself — kept verbatim through a save. */
    function captureExtra(cfg: Record<string, unknown>): Record<string, unknown> {
        const rest = Object.fromEntries(Object.entries(cfg).filter(([k]) => !KNOWN.has(k)));
        // the full broker and services objects, so fields the page has no input for survive
        if (cfg.broker) rest.broker = cfg.broker;
        if (cfg.services) rest.services = cfg.services;
        return rest;
    }

    async function save() {
        errMsg = '';
        msg    = '';
        // re-read: this page writes the whole document, and the copy from onMount would
        // revert whatever the Adapters or Broker pages saved while it was open
        try {
            extra = captureExtra(await getConfig());
        } catch (e: any) {
            errMsg = e.message;
            return;
        }
        const cfg: Record<string, unknown> = { ...extra };

        if (mqttHost)     cfg.url             = `${mqttProtocol}://${mqttHost}`;
        cfg.name                              = mqttName;
        cfg.variablePrefix                    = varPrefix;
        if (mqttVersion)    cfg.mqttVersion    = mqttVersion;
        if (disableVars)    cfg.disableVariables = true;
        if (mqttUsername)   cfg.mqttUsername   = mqttUsername;
        if (mqttPassword)   cfg.mqttPassword   = mqttPassword;
        if (mqttCa)         cfg.mqttCa         = mqttCa;
        if (mqttCert)       cfg.mqttCert       = mqttCert;
        if (mqttKey)        cfg.mqttKey        = mqttKey;
        for (const b of extraBrokers) {
            const problem = brokerProblem(b);
            if (problem) { errMsg = problem; return; }
        }
        if (extraBrokers.length) cfg.brokers = Object.fromEntries(extraBrokers.map((b) => [b.name.trim(), brokerToConfig(b)]));
        else delete cfg.brokers;

        if (port !== '')    cfg.port        = Number(port);
        if (bindAddress)    cfg.bindAddress = bindAddress;

        if (dir)            cfg.dir         = dir;
        if (disableWatch)   cfg.disableWatch = true;
        // gitCommitMode replaces gitAutoCommit: the old key is not written back (the daemon still reads it as auto)
        if (gitCommitMode !== 'off') cfg.gitCommitMode = gitCommitMode;
        if (gitCommitMode === 'auto' && gitCommitAi) cfg.gitCommitAi = true;
        // only an entry that still exists is written; a removed one means the default again
        if (gitCommitAiProvider && aiEntries.some(e => e.id === gitCommitAiProvider)) cfg.gitCommitAiProvider = gitCommitAiProvider;
        if (gitCommitAiModel.trim()) cfg.gitCommitAiModel = gitCommitAiModel.trim();
        if (gitAutoPush)    cfg.gitAutoPush   = true;

        if (latitude  !== '') cfg.latitude  = Number(latitude);
        if (longitude !== '') cfg.longitude = Number(longitude);
        if (timezone)         cfg.timezone  = timezone;
        if (locale)           cfg.locale    = locale;
        if (holidays)         cfg.holidays  = holidays;
        const extraLines = holidaysExtra.split('\n').map(l => l.trim()).filter(Boolean);
        if (extraLines.length) cfg.holidaysExtra = extraLines;
        if (updateChannel !== 'stable') cfg.updateChannel = updateChannel;

        cfg.verbosity = verbosity;
        cfg.heartbeat = {
            enabled: heartbeatEnabled,
            ...(heartbeatInterval  !== '' ? { interval:  Number(heartbeatInterval)  } : {}),
            ...(heartbeatThreshold !== '' ? { threshold: Number(heartbeatThreshold) } : {}),
        };
        cfg.safeModeAutoDetect = safeModeAutoDetect;
        if (scriptTimeout !== '') cfg.scriptTimeout = Number(scriptTimeout);

        if (dbEnabled) {
            if (dbPath) {
                cfg.dbPath = dbPath;
                if (dbPrefix) cfg.dbPrefix = dbPrefix;
                if (dbPublish) {
                    cfg.dbPublish = true;
                    if (dbRetain) cfg.dbRetain = true;
                }
            }
            // else: key absent → daemon uses default path, DB enabled
        } else {
            cfg.dbPath = ''; // explicitly disable sheDB
        }
        if (influxUrl) {
            cfg.influx = influxVersion === '1'
                ? {
                    version: 1,
                    url: influxUrl,
                    ...(influxDatabase ? { database: influxDatabase } : {}),
                    ...(influxUsername ? { username: influxUsername } : {}),
                    ...(influxPassword ? { password: influxPassword } : {}),
                }
                : {
                    url: influxUrl,
                    ...(influxToken  ? { token:  influxToken }  : {}),
                    ...(influxOrg    ? { org:    influxOrg }    : {}),
                    ...(influxBucket ? { bucket: influxBucket } : {}),
                };
        }
        if (elasticNode.trim()) {
            const auth = elasticAuth === 'apiKey' && elasticApiKey ? { apiKey: elasticApiKey }
                : elasticAuth === 'basic' && elasticUsername ? { username: elasticUsername, ...(elasticPassword ? { password: elasticPassword } : {}) }
                : null;
            cfg.elastic = { ...elasticRest, node: elasticNode.trim(), ...(auth ? { auth } : {}) };
        }
        // broker.enabled — merge into the existing broker config block (preserves dynsec, ssh, etc.)
        const brokerExtra = (extra.broker as Record<string, unknown> | undefined) ?? {};
        const { enabled: _bIgnored, ...brokerRest } = brokerExtra;
        if (brokerEnabled) {
            cfg.broker = { ...brokerRest, enabled: true };
        } else if (Object.keys(brokerRest).length > 0) {
            cfg.broker = brokerRest;
        }
        // services.enabled — merge into the existing services block (preserves hosts etc.)
        const servicesExtra = (extra.services as Record<string, unknown> | undefined) ?? {};
        const { enabled: _sIgnored, hosts: _hIgnored, trustedPublishers: savedPublishers, ...servicesRest } = servicesExtra;
        if (servicesPublishers === loadedPublishers) servicesPublishers = Array.isArray(savedPublishers) ? savedPublishers.join(', ') : 'hobbyquaker';
        loadedPublishers = servicesPublishers;
        const publishers = servicesPublishers.split(',').map(s => s.trim().toLowerCase()).filter(Boolean);
        if (publishers.join(',') !== 'hobbyquaker') servicesRest.trustedPublishers = publishers; // default stays implicit
        // the host list is edited on the Adapters page → kept as it is
        const servicesOut: Record<string, unknown> = { ...servicesRest, ...(Array.isArray(servicesExtra.hosts) ? { hosts: servicesExtra.hosts } : {}) };
        if (servicesEnabled) {
            cfg.services = { ...servicesOut, enabled: true };
        } else if (Object.keys(servicesOut).length > 0) {
            cfg.services = servicesOut;
        }
        // matter-storage
        if (matterEnabled) {
            cfg['matter-storage'] = matterStorage || true;
        }
        if (aiEntries.length > 0) {
            cfg.ai = {
                ...aiSettings,
                providers: aiEntries.map(e => ({
                    id: e.id,
                    label: e.label,
                    provider: e.provider,
                    ...(e.baseUrl ? { baseUrl: e.baseUrl } : {}),
                    ...(e.model   ? { model:   e.model }   : {}),
                    ...(e.apiKey  ? { apiKey:  e.apiKey }  : {}),
                })),
                default: aiEntries.some(e => e.id === aiDefault) ? aiDefault : aiEntries[0].id,
            };
        } else {
            delete cfg.ai;
        }

        saving = true;
        try {
            const res = await putConfig(cfg);
            window.dispatchEvent(new CustomEvent('she:config-changed'));
            msg = res.restartRequired ? 'Saved — restart required to apply changes.' : 'Saved.';
        } catch (e: any) {
            errMsg = e.message;
        } finally {
            saving = false;
        }
    }
</script>

<!-- ── tooltip helper ─────────────────────────────────────────────────── -->
<ConfirmDialog bind:this={dialog} />
<InputDialog bind:this={inputDialog} />
{#snippet tip(text: string)}
    <span class="tip">
        <span class="tip-icon">ℹ</span>
        <span class="tip-box">{text}</span>
    </span>
{/snippet}

<div class="config-root">
    <!-- ── Left sidebar ─────────────────────────────────────────────── -->
    <aside class="config-sidebar">
        <div class="sidebar-search">
            <svg class="search-icon" width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round">
                <circle cx="6.5" cy="6.5" r="4.5"/>
                <line x1="10" y1="10" x2="14" y2="14"/>
            </svg>
            <input
                class="search-input"
                type="search"
                bind:value={search}
                placeholder="Filter settings…"
                autocomplete="off"
                spellcheck="false"
            />
        </div>
        <nav class="section-nav">
            {#each SECTIONS as sec (sec.id)}
                {#if visibleSections.some(s => s.id === sec.id)}
                    <button
                        class="section-link"
                        class:active={activeSection === sec.id}
                        onclick={() => scrollTo(sec.id)}
                    >
                        {sec.label}
                    </button>
                {/if}
            {/each}
        </nav>
    </aside>

    <!-- ── Main content ─────────────────────────────────────────────── -->
    <div class="config-main">
        <div class="config-topbar">
            <span class="topbar-title">Settings</span>
            {#if errMsg}<span class="err">{errMsg}</span>{/if}
            {#if msg}<span class="ok">{msg}</span>{/if}
            <button class="save-btn" onclick={save} disabled={saving}>{saving ? 'Saving…' : 'Save'}</button>
        </div>

        {#if loading}
            <div class="loading">Loading…</div>
        {:else}
            <div class="config-form">

                <!-- ── Appearance ─────────────────────────────────── -->
                {#if visibleSections.some(s => s.id === 'appearance')}
                <section id="sec-appearance">
                    <h3>Appearance</h3>
                    <div class="field">
                        <label for="theme-select">Color theme</label>
                        <select id="theme-select" bind:value={theme} onchange={() => setTheme(theme)}>
                            <option value="dark">Dark</option>
                            <option value="light">Light</option>
                            <option value="system">System (OS preference)</option>
                        </select>
                    </div>
                </section>
                {/if}

                <!-- ── Authentication ────────────────────────── -->
                {#if visibleSections.some(s => s.id === 'auth')}
                <section id="sec-auth">
                    <h3>Authentication</h3>
                    <div class="field">
                        <label>
                            Mode
                            {@render tip('none: no authentication required. password: single-user password login. proxy: trust a header set by nginx/authentik.')}
                        </label>
                        <select bind:value={authMode}>
                            <option value="none">None (open)</option>
                            <option value="password">Password</option>
                            <option value="proxy">Proxy header (nginx / authentik)</option>
                        </select>
                    </div>
                    {#if authMode === 'password'}
                    <form class="cred" onsubmit={(e) => e.preventDefault()}>
                    <div class="field">
                        <label>
                            {authPassword ? 'New password' : 'Password'}
                            {@render tip('Set a new password. Leave empty to keep the current password (if already set).')}
                        </label>
                        <input type="password" bind:value={authPassword} placeholder="Enter new password" autocomplete="new-password" />
                    </div>
                    </form>
                    {/if}
                    {#if authMode === 'proxy'}
                    <div class="field">
                        <label>
                            Proxy user header
                            {@render tip('The HTTP header that nginx/authentik sets after successful authentication. Default: X-Remote-User')}
                        </label>
                        <input type="text" bind:value={authProxyHeader} placeholder="X-Remote-User" />
                    </div>
                    <div class="field">
                        <label>
                            Logout URL
                            {@render tip('URL to redirect to when the user clicks Logout (e.g. https://auth.example.com/application/o/she/end-session/ for Authentik). Leave empty to do nothing on logout.')}
                        </label>
                        <input type="text" bind:value={authProxyLogoutUrl} placeholder="https://auth.example.com/…/end-session/" />
                    </div>
                    {/if}
                    {#if authErr}<div class="field-error">{authErr}</div>{/if}
                    {#if authMsg}<div class="field-ok">{authMsg}</div>{/if}
                    <div class="field">
                        <span></span>
                        <button
                            class="save-auth-btn"
                            onclick={saveAuth}
                            disabled={authSaving || (authMode === 'password' && !authPassword)}
                        >
                            {authSaving ? 'Saving…' : 'Apply authentication settings'}
                        </button>
                    </div>
                </section>
                {/if}

                <!-- ── MQTT ──────────────────────────────────────── -->
                {#if visibleSections.some(s => s.id === 'mqtt')}
                <section id="sec-mqtt">
                    <h3>MQTT</h3>
                    <div class="field">
                        <label>
                            Protocol
                            {@render tip('Transport protocol. Use mqtts or wss for TLS encryption.')}
                        </label>
                        <select bind:value={mqttProtocol}>
                            <option value="mqtt">mqtt (plain TCP)</option>
                            <option value="mqtts">mqtts (TLS)</option>
                            <option value="ws">ws (WebSocket)</option>
                            <option value="wss">wss (WebSocket + TLS)</option>
                        </select>
                    </div>
                    <div class="field">
                        <label>
                            Broker address
                            {@render tip('Hostname and optional port of the MQTT broker. Example: 192.168.1.1:1883. Leave empty to run without MQTT.')}
                        </label>
                        <input type="text" bind:value={mqttHost} placeholder="localhost:1883" />
                    </div>
                    <form class="cred" onsubmit={(e) => e.preventDefault()}>
                    <div class="field">
                        <label>
                            Username
                            {@render tip('MQTT broker username. Leave empty if the broker does not require authentication.')}
                        </label>
                        <input type="text" bind:value={mqttUsername} placeholder="(optional)" autocomplete="off" />
                    </div>
                    <div class="field">
                        <label>
                            Password
                            {@render tip('MQTT broker password. Stored in plain text in config.json.')}
                        </label>
                        <input type="password" bind:value={mqttPassword} placeholder="(optional)" autocomplete="new-password" />
                    </div>
                    </form>
                    {#if mqttProtocol === 'mqtts' || mqttProtocol === 'wss'}
                    <div class="field">
                        <label>
                            CA certificate
                            {@render tip("PEM-encoded CA certificate to verify the broker's TLS certificate. Leave empty to use the system's default CA store.")}
                        </label>
                        <textarea bind:value={mqttCa} rows="4" placeholder="-----BEGIN CERTIFICATE-----&#10;…&#10;-----END CERTIFICATE-----" spellcheck="false"></textarea>
                    </div>
                    <div class="field">
                        <label>
                            Client certificate
                            {@render tip('PEM-encoded client certificate for mutual TLS authentication.')}
                        </label>
                        <textarea bind:value={mqttCert} rows="4" placeholder="-----BEGIN CERTIFICATE-----&#10;…&#10;-----END CERTIFICATE-----" spellcheck="false"></textarea>
                    </div>
                    <div class="field">
                        <label>
                            Client private key
                            {@render tip('PEM-encoded private key matching the client certificate.')}
                        </label>
                        <textarea bind:value={mqttKey} rows="4" placeholder="-----BEGIN PRIVATE KEY-----&#10;…&#10;-----END PRIVATE KEY-----" spellcheck="false"></textarea>
                    </div>
                    {/if}
                    <div class="field">
                        <label>
                            MQTT protocol version
                            {@render tip('MQTT protocol version used when connecting to the broker. Choose 5 only if your broker supports MQTT 5.0. Default: 3.1.1 (mqtt.js default).')}
                        </label>
                        <select bind:value={mqttVersion}>
                            <option value="">3.1.1 (default)</option>
                            <option value="5">5.0</option>
                        </select>
                    </div>
                    <div class="field">
                        <label>
                            Client name
                            {@render tip('MQTT client ID and topic prefix used for the "connected" status message. Default: she')}
                        </label>
                        <input type="text" bind:value={mqttName} placeholder="she" />
                    </div>
                    <div class="field">
                        <label>
                            Variable prefix
                            {@render tip('Topic prefix for the variable system (var/set/name → var/status/name). Default: var')}
                        </label>
                        <input type="text" bind:value={varPrefix} placeholder="var" />
                    </div>
                    <div class="field field--check">
                        <span></span>
                        <label class="check-label">
                            <input type="checkbox" bind:checked={disableVars} />
                            <span class="checkmark"></span>
                            Disable variable system
                            {@render tip('When enabled, var/set/… messages are not processed and no var/status/… retained messages are published.')}
                        </label>
                    </div>

                    <!-- ── Additional brokers (M2) ─────────────────── -->
                    <h4 class="sub-heading">
                        Additional brokers
                        {@render tip('Further MQTT brokers next to the primary one above: scripts reach them with she.mqtt(\'name\'), and mirror rules copy topics into the primary broker (in) or out of it (out). They never block the start: an offline broker is a warning, not an error. Changes need a daemon restart.')}
                    </h4>
                    {#if extraBrokers.length === 0}
                        <p class="hint">None. The primary broker above is all there is — add one to connect a second broker (a shed, a cloud broker, a neighbour's installation).</p>
                    {/if}
                    {#each extraBrokers as b (b.id)}
                        {@const st = brokerStatus[b.name]}
                        <div class="broker-card">
                            <div class="broker-head">
                                {#if st?.connected}<span class="nav-dot nav-dot--ok" title="connected"></span>
                                {:else if st}<span class="nav-dot nav-dot--err" title={st.error ? `not connected: ${st.error}` : 'not connected'}></span>
                                {:else}<span class="nav-dot nav-dot--none" title="not running yet — save and restart"></span>{/if}
                                <input class="broker-name" type="text" bind:value={b.name} placeholder="name — she.mqtt('name')" spellcheck="false" autocomplete="off" />
                                <span class="broker-state">
                                    {#if st?.connected}connected · {st.topics} topic{st.topics === 1 ? '' : 's'}{#if st.mirror.in || st.mirror.out}{` · mirrored ${st.mirror.in} in / ${st.mirror.out} out`}{/if}
                                    {:else if st}not connected{#if st.error}{` — ${st.error}`}{/if}{#if st.queued}{` · ${st.queued} queued`}{/if}
                                    {:else}not running — save and restart the daemon{/if}
                                </span>
                                <button type="button" class="ai-remove" onclick={() => removeBroker(b)} title="Remove this broker">✕</button>
                            </div>
                            <div class="field">
                                <label for="b{b.id}-protocol">Protocol</label>
                                <select id="b{b.id}-protocol" bind:value={b.protocol}>
                                    <option value="mqtt">mqtt (plain TCP)</option>
                                    <option value="mqtts">mqtts (TLS)</option>
                                    <option value="ws">ws (WebSocket)</option>
                                    <option value="wss">wss (WebSocket, TLS)</option>
                                </select>
                            </div>
                            <div class="field">
                                <label for="b{b.id}-host">Host</label>
                                <input id="b{b.id}-host" type="text" bind:value={b.host} placeholder="broker.example:1883" spellcheck="false" />
                            </div>
                            <form class="cred" onsubmit={(e) => e.preventDefault()}>
                            <div class="field">
                                <label for="b{b.id}-user">Username</label>
                                <input id="b{b.id}-user" type="text" bind:value={b.username} placeholder="(optional)" autocomplete="off" />
                            </div>
                            <div class="field">
                                <label for="b{b.id}-pass">Password</label>
                                <input id="b{b.id}-pass" type="password" bind:value={b.password} placeholder="(optional)" autocomplete="new-password" />
                            </div>
                            </form>
                            {#if b.protocol === 'mqtts' || b.protocol === 'wss'}
                            <div class="field">
                                <label for="b{b.id}-ca">CA certificate</label>
                                <textarea id="b{b.id}-ca" bind:value={b.ca} rows="3" placeholder="-----BEGIN CERTIFICATE-----&#10;…&#10;-----END CERTIFICATE-----" spellcheck="false"></textarea>
                            </div>
                            <div class="field">
                                <label for="b{b.id}-cert">Client certificate</label>
                                <textarea id="b{b.id}-cert" bind:value={b.cert} rows="3" placeholder="-----BEGIN CERTIFICATE-----&#10;…&#10;-----END CERTIFICATE-----" spellcheck="false"></textarea>
                            </div>
                            <div class="field">
                                <label for="b{b.id}-key">Client key</label>
                                <textarea id="b{b.id}-key" bind:value={b.key} rows="3" placeholder="-----BEGIN PRIVATE KEY-----&#10;…&#10;-----END PRIVATE KEY-----" spellcheck="false"></textarea>
                            </div>
                            {/if}
                            <div class="field">
                                <label for="b{b.id}-ver">MQTT protocol version</label>
                                <select id="b{b.id}-ver" bind:value={b.mqttVersion}>
                                    <option value="">default (3.1.1)</option>
                                    <option value="3">3.1</option>
                                    <option value="4">3.1.1</option>
                                    <option value="5">5.0</option>
                                </select>
                            </div>
                            <div class="rules">
                                <div class="rules-head">
                                    <span>Mirror rules
                                        {@render tip('in: a topic filter on this broker and the topic it appears under on the primary broker; out: a filter on the primary broker and the topic it is published to here. The wildcards of the source are carried over (tele/# → shed/tele/#); an empty target keeps the topic. Retain and QoS are kept; what came in by a rule is never sent back out.')}
                                    </span>
                                    <span class="rules-presets">
                                        <button type="button" class="ai-add" onclick={() => presetEverything(b)} title="Everything on this broker appears on the primary under <name>/">everything in under {b.name.trim() || 'name'}/</button>
                                        <button type="button" class="ai-add" onclick={() => presetAdapter(b)} title="An mqtt-smarthome adapter on this broker: <inst>/status/# and <inst>/connected in, <inst>/set/# out">mqtt-smarthome adapter…</button>
                                        <button type="button" class="ai-add" onclick={() => addRule(b)}>+ rule</button>
                                    </span>
                                </div>
                                {#if b.mirror.length === 0}
                                    <div class="rules-empty">No mirror rules — scripts still reach the broker through she.mqtt('{b.name.trim() || 'name'}').</div>
                                {:else}
                                    <table class="rules-table">
                                        <thead><tr><th></th><th>from</th><th></th><th>to</th><th></th></tr></thead>
                                        <tbody>
                                        {#each b.mirror as r, i}
                                            <tr>
                                                <td>
                                                    <select bind:value={r.dir} title="in: this broker → primary; out: primary → this broker">
                                                        <option value="in">in</option>
                                                        <option value="out">out</option>
                                                    </select>
                                                </td>
                                                <td><input type="text" bind:value={r.from} placeholder={r.dir === 'in' ? 'tele/#  (on this broker)' : `${b.name.trim() || 'name'}/set/#  (on the primary)`} spellcheck="false" /></td>
                                                <td class="arrow">→</td>
                                                <td><input type="text" bind:value={r.to} placeholder={r.dir === 'in' ? `${b.name.trim() || 'name'}/tele/#  (on the primary; empty: same topic)` : 'set/#  (on this broker; empty: same topic)'} spellcheck="false" /></td>
                                                <td><button type="button" class="ai-remove" onclick={() => removeRule(b, i)} title="Remove this rule">✕</button></td>
                                            </tr>
                                        {/each}
                                        </tbody>
                                    </table>
                                {/if}
                            </div>
                        </div>
                    {/each}
                    <button type="button" class="ai-add" onclick={addBroker}>+ Add broker</button>
                </section>
                {/if}

                <!-- ── Mosquitto Management ──────────────────────── -->
                {#if visibleSections.some(s => s.id === 'broker')}
                <section id="sec-broker">
                    <h3>Mosquitto management</h3>
                    <div class="field field--check">
                        <label>
                            Enable
                            {@render tip('Shows the Broker page in the navigation, giving access to listener config, dynamic security, TLS certificates and more. Disable if you are not using Mosquitto or prefer to manage it externally.')}
                        </label>
                        <label class="check-label" class:muted={brokerChecking}>
                            <input type="checkbox" checked={brokerEnabled} disabled={brokerChecking}
                                onchange={(e) => onBrokerEnabledChange((e.target as HTMLInputElement).checked)} />
                            <span class="checkmark"></span>
                            Mosquitto management{#if brokerChecking}{' '}— checking…{/if}
                        </label>
                    </div>
                </section>
                {/if}

                <!-- ── Adapters management ───────────────────────── -->
                {#if visibleSections.some(s => s.id === 'services')}
                <section id="sec-services">
                    <h3>Adapters management</h3>
                    <div class="field field--check">
                        <label>
                            Enable
                            {@render tip('Shows the Adapters page (main menu): inventory of the xyz2mqtt adapter instances seen on the broker (mqtt-interfaces-core convention), restart and log level over their maintenance topics, update check, and management of the instances installed on this host via systemd.')}
                        </label>
                        <label class="check-label">
                            <input type="checkbox" bind:checked={servicesEnabled} />
                            <span class="checkmark"></span>
                            Adapters management
                        </label>
                    </div>
                    {#if servicesEnabled}
                    <div class="field">
                        <label for="svc-hosts-link">Hosts</label>
                        <div class="feature-desc" style="padding-left:0">Which hosts she manages adapters on — this host, remote hosts over SSH, the setup command and the SSH key — lives on the Adapters page: <button id="svc-hosts-link" type="button" class="link-btn" onclick={() => { location.hash = '#/adapters/hosts'; }}>open Adapters → Hosts</button></div>
                    </div>
                    <div class="field">
                        <label>
                            Trusted publishers
                            {@render tip('npm user names. The Catalog tab lists their packages whose latest version depends on mqtt-interfaces-core, and only those can be installed from she. Comma-separated.')}
                        </label>
                        <input type="text" bind:value={servicesPublishers} spellcheck="false" placeholder="hobbyquaker" style="max-width:420px" />
                    </div>
                    {/if}
                </section>
                {/if}

                <!-- ── Matter controller ──────────────────────────── -->
                {#if visibleSections.some(s => s.id === 'matter')}
                <section id="sec-matter">
                    <h3>Matter controller</h3>
                    <div class="field field--check">
                        <label>
                            Enable
                            {@render tip('Shows the Matter page and starts the built-in Matter controller on next restart. Requires a restart to take effect. Disable only after unpairing all devices.')}
                        </label>
                        <label class="check-label" class:muted={matterChecking}>
                            <input type="checkbox" checked={matterEnabled} disabled={matterChecking}
                                onchange={(e) => onMatterEnabledChange((e.target as HTMLInputElement).checked)} />
                            <span class="checkmark"></span>
                            Matter controller{#if matterChecking}{' '}— checking…{/if}
                        </label>
                    </div>
                    {#if matterEnabled}
                    <div class="field">
                        <label>
                            Storage path
                            {@render tip('Path to the Matter controller storage directory. Leave empty to use the default ({dataDir}/matter).')}
                        </label>
                        <input id="matter-storage-input" type="text" bind:value={matterStorage}
                            placeholder="{dataDir}/matter (default)" />
                    </div>
                    {/if}
                </section>
                {/if}

                <!-- ── Web server ────────────────────────────────── -->
                {#if visibleSections.some(s => s.id === 'webserver')}
                <section id="sec-webserver">
                    <h3>Web server</h3>
                    <div class="field">
                        <label>
                            Port
                            {@render tip('HTTP server port. Use 0 to let the OS pick a free port. Default: 8080')}
                        </label>
                        <input type="number" bind:value={port} min="0" max="65535" placeholder="8080" />
                    </div>
                    <div class="field">
                        <label>
                            Bind address
                            {@render tip('Interface she listens on. Use 127.0.0.1 when running behind nginx (recommended with proxy auth). Default: 0.0.0.0')}
                        </label>
                        <input type="text" bind:value={bindAddress} placeholder="0.0.0.0 (default)" />
                    </div>
                </section>
                {/if}

                <!-- ── Updates ───────────────────────────────────── -->
                {#if visibleSections.some(s => s.id === 'updates')}
                <section id="sec-updates">
                    <h3>Updates</h3>
                    <div class="field">
                        <label>
                            Channel
                            {@render tip('Which GitHub releases the update check offers. Stable: the latest release. Beta: the latest pre-release as well — the higher of the two, never a downgrade. Takes effect at the next check, no restart needed.')}
                        </label>
                        <select bind:value={updateChannel}>
                            <option value="stable">Stable — releases only</option>
                            <option value="beta">Beta — pre-releases too</option>
                        </select>
                    </div>
                </section>
                {/if}

                <!-- ── Scripts ───────────────────────────────────── -->
                {#if visibleSections.some(s => s.id === 'scripts')}
                <section id="sec-scripts">
                    <h3>Scripts</h3>
                    <div class="field">
                        <label>
                            Scripts directory
                            {@render tip('Directory that is watched for .js script files. Defaults to {dataDir}/scripts')}
                        </label>
                        <input type="text" bind:value={dir} placeholder="{dataDir}/scripts (default)" />
                    </div>
                    <div class="field field--check">
                        <span></span>
                        <label class="check-label">
                            <input type="checkbox" bind:checked={disableWatch} />
                            <span class="checkmark"></span>
                            Disable file watching
                            {@render tip('When enabled the daemon will not watch for file changes and will not hot-reload scripts.')}
                        </label>
                    </div>
                </section>
                {/if}

                <!-- ── Git ─────────────────────────────────────── -->
                {#if visibleSections.some(s => s.id === 'git')}
                <section id="sec-git">
                    <h3>Git</h3>
                    <div class="field">
                        <label for="git-commit-mode">
                            Commit script changes
                            {@render tip('What happens after a script is saved, renamed or deleted. Off: nothing, commit by hand. Ask: a commit dialog with a pre-filled message you can edit, or let the AI write. Auto: a commit without asking. Only effective when the scripts directory is inside a git repository.')}
                        </label>
                        <select id="git-commit-mode" bind:value={gitCommitMode}>
                            <option value="off">Off — commit by hand</option>
                            <option value="ask">Ask — show a commit dialog</option>
                            <option value="auto">Auto — commit without asking</option>
                        </select>
                    </div>
                    {#if gitCommitMode === 'auto'}
                    <div class="field field--check">
                        <span></span>
                        <label class="check-label">
                            <input type="checkbox" bind:checked={gitCommitAi} />
                            <span class="checkmark"></span>
                            Let the AI write the commit message
                            {@render tip('The configured AI assistant describes the staged diff; the message is the default (the changed file, or the file and the date) when the AI is not configured, fails or does not answer within a few seconds. Saving does not wait longer than that.')}
                        </label>
                    </div>
                    {#if gitCommitAi && aiEntries.length === 0}
                    <div class="field">
                        <span></span>
                        <p class="hint">No AI provider is configured (section AI Assistant) — commits use the default message until one is.</p>
                    </div>
                    {/if}
                    {/if}
                    {#if aiEntries.length > 0}
                    <div class="field">
                        <label for="git-commit-ai-provider">
                            AI for commit messages
                            {@render tip('The provider that writes commit messages — in Auto mode and behind the Generate with AI buttons. Default uses the provider the AI assistant uses.')}
                        </label>
                        <select id="git-commit-ai-provider" bind:value={gitCommitAiProvider}>
                            <option value="">Default — as the assistant ({aiEntries.find(e => e.id === aiDefault)?.label || aiEntries[0].label})</option>
                            {#each aiEntries as e (e.id)}
                            <option value={e.id}>{e.label || e.id}</option>
                            {/each}
                        </select>
                    </div>
                    <div class="field">
                        <label for="git-commit-ai-model">
                            Model for commit messages
                            {@render tip('Empty: the model of the chosen provider. A small, fast model is enough for commit messages.')}
                        </label>
                        <input id="git-commit-ai-model" type="text" bind:value={gitCommitAiModel}
                            placeholder={(aiEntries.find(e => e.id === (gitCommitAiProvider || aiDefault)) ?? aiEntries[0]).model || 'the provider\'s model'} />
                    </div>
                    {/if}
                    <div class="field field--check">
                        <span></span>
                        <label class="check-label">
                            <input type="checkbox" bind:checked={gitAutoPush} />
                            <span class="checkmark"></span>
                            Auto-push after commit
                            {@render tip('When enabled, every commit (manual or automatic) is immediately pushed to the remote.')}
                        </label>
                    </div>
                </section>
                {/if}

                <!-- ── Location ────────────────────────────────────── -->
                {#if visibleSections.some(s => s.id === 'solar')}
                <section id="sec-solar">
                    <h3>Location</h3>
                    <div class="field">
                        <label>
                            Timezone
                            {@render tip('IANA timezone for cron scheduling (e.g. Europe/Berlin). Leave empty to use the system timezone. Requires daemon restart.')}
                        </label>
                        <input
                            type="text"
                            list="tz-list"
                            bind:value={timezone}
                            placeholder="(system default)"
                            autocomplete="off"
                            spellcheck="false"
                        />
                        <datalist id="tz-list">
                            {#each (Intl.supportedValuesOf?.('timeZone') ?? []) as tz}
                                <option value={tz}>{tz}</option>
                            {/each}
                        </datalist>
                    </div>
                    <div class="field">
                        <label>
                            Locale
                            {@render tip('Language of the weekday and month names she.time.format writes and of the long form of she.time.humanize (e.g. en-US, de-DE). Default: de-DE. Requires daemon restart.')}
                        </label>
                        <input type="text" bind:value={locale} placeholder="de-DE (default)" autocomplete="off" spellcheck="false" />
                    </div>
                    <div class="field">
                        <label>
                            Holidays
                            {@render tip('Public-holiday region for she.time.isHoliday() and isWorkday(): a country, or a German state for its own days (Fronleichnam, Reformationstag, …). Leave empty when scripts do not use holidays. Requires daemon restart.')}
                        </label>
                        <select bind:value={holidays}>
                            <option value="">(none)</option>
                            {#each HOLIDAY_REGIONS as [code, name]}
                                <option value={code}>{code} — {name}</option>
                            {/each}
                        </select>
                    </div>
                    <div class="field">
                        <label>
                            Extra holidays
                            {@render tip('Additional days she.time treats as holidays, one per line: MM-DD for every year or YYYY-MM-DD for one date, optionally followed by a name — e.g. "08-15 Mariä Himmelfahrt" or "2026-12-24 Heiligabend". Requires daemon restart.')}
                        </label>
                        <textarea bind:value={holidaysExtra} rows="3" placeholder="08-15 Mariä Himmelfahrt&#10;2026-12-24 Heiligabend" spellcheck="false"></textarea>
                    </div>
                    <div class="field">
                        <label>
                            Latitude
                            {@render tip('Geographic latitude used for sunrise/sunset calculations. Default: 48.7408 (Stuttgart)')}
                        </label>
                        <input type="number" bind:value={latitude} step="0.0001" placeholder="48.7408" />
                    </div>
                    <div class="field">
                        <label>
                            Longitude
                            {@render tip('Geographic longitude used for sunrise/sunset calculations. Default: 9.1778 (Stuttgart)')}
                        </label>
                        <input type="number" bind:value={longitude} step="0.0001" placeholder="9.1778" />
                    </div>
                    <div class="field geo-actions">
                        <span></span>
                        <div class="geo-btns">
                            <button class="geo-btn" onclick={geolocate} disabled={geoLoading}>
                                {#if geoLoading}…{:else}📍 Use my location{/if}
                            </button>
                            <button class="geo-btn" onclick={() => showMap = !showMap}>
                                {showMap ? 'Hide map' : 'Pick on map'}
                            </button>
                        </div>
                    </div>
                    {#if showMap}
                    <div class="field">
                        <div class="map-label">Map <span class="map-note">(click or drag marker to set location — requires internet for tiles)</span></div>
                        <div class="map-container" bind:this={mapEl}></div>
                    </div>
                    {/if}
                </section>
                {/if}

                <!-- ── sheDB ─────────────────────────────────────── -->
                {#if visibleSections.some(s => s.id === 'shedb')}
                <section id="sec-shedb">
                    <h3>sheDB</h3>
                    <div class="field field--check">
                        <label>
                            Enable
                            {@render tip('Built-in JSON document store used by scripts and the DB page. Disable only if you don\'t use it — data on disk is preserved.')}
                        </label>
                        <label class="check-label">
                            <input type="checkbox" checked={dbEnabled}
                                onchange={(e) => onDbEnabledChange((e.target as HTMLInputElement).checked)} />
                            <span class="checkmark"></span>
                            sheDB
                        </label>
                    </div>
                    {#if dbEnabled}
                    <div class="field">
                        <label>
                            Database path
                            {@render tip('Path to the sheDB data directory. Defaults to {dataDir}/db. Leave empty to use the default.')}
                        </label>
                        <input type="text" bind:value={dbPath} placeholder="defaults to {dataDir}/db" />
                    </div>
                    <div class="field">
                        <label>
                            MQTT topic prefix
                            {@render tip('Prefix for all sheDB MQTT topics. Defaults to she/db/ — documents publish to {prefix}doc/{id}, views to {prefix}view/{id}, commands use {prefix}set/{id} etc.')}
                        </label>
                        <input type="text" bind:value={dbPrefix} placeholder="she/db/ (default)" />
                    </div>
                    <div class="field field--check">
                        <span></span>
                        <label class="check-label">
                            <input type="checkbox" bind:checked={dbPublish} />
                            <span class="checkmark"></span>
                            Publish documents to MQTT
                            {@render tip('When enabled, every document change is published to {dbPrefix}doc/{id}. Individual views can publish independently via their own "mqttpub" setting.')}
                        </label>
                    </div>
                    {#if dbPublish}
                    <div class="field field--check">
                        <span></span>
                        <label class="check-label">
                            <input type="checkbox" bind:checked={dbRetain} />
                            <span class="checkmark"></span>
                            Retain document messages
                            {@render tip('When enabled, MQTT messages for document changes are published as retained messages.')}
                        </label>
                    </div>
                    {/if}
                    {/if}
                </section>
                {/if}

                <!-- ── Home model ────────────────────────────────── -->
                {#if visibleSections.some(s => s.id === 'home')}
                <section id="sec-home">
                    <h3>Home model</h3>
                    {#if !home}
                    <p class="hint">Not available.</p>
                    {:else if !home.available}
                    <p class="hint">{home.reason ?? 'The home model is kept in sheDB, which is switched off.'} Enable sheDB above and restart to use it.</p>
                    {:else}
                    <div class="field field--check">
                        <label>
                            Enable
                            {@render tip('she keeps a document in sheDB for every device and entity announced through Home Assistant MQTT discovery (she/device/…, she/entity/…) and lets you organise them in floors, rooms, functions and labels. A new discovery area becomes a room. Switching it off keeps every document.')}
                        </label>
                        <label class="check-label">
                            <input type="checkbox" checked={home.enabled} disabled={homeBusy}
                                onchange={(e) => onHomeEnabledChange((e.target as HTMLInputElement).checked)} />
                            <span class="checkmark"></span>
                            Keep a home model in sheDB
                        </label>
                    </div>
                    {#if !home.language}
                    <div class="field">
                        <label>
                            Function names
                            {@render tip('she creates ten default functions (lighting, shading, heating, …) the first time. Their names are taken in this language and can be edited afterwards; their ids are English.')}
                        </label>
                        <select bind:value={homeLang} disabled={homeBusy}>
                            <option value="en">English</option>
                            <option value="de">German</option>
                        </select>
                    </div>
                    {#if home.enabled}
                    <p class="hint">The default functions have not been created yet: choose the language of their names.
                        <button type="button" disabled={homeBusy} onclick={() => onHomeEnabledChange(true)}>Create functions</button></p>
                    {/if}
                    {/if}
                    {#if !home.decided}
                    <p class="hint">New: she can mirror every discovered device into sheDB and organise them in rooms and functions. It is off on this installation because it existed before — switching it on writes one document per device and entity under <code>she/</code> and leaves your own documents alone.</p>
                    {:else if home.enabled && home.counts}
                    <p class="hint">{home.counts.devices} device{home.counts.devices === 1 ? '' : 's'}, {home.counts.entities} entit{home.counts.entities === 1 ? 'y' : 'ies'}, {home.counts.rooms} room{home.counts.rooms === 1 ? '' : 's'}, {home.counts.functions} function{home.counts.functions === 1 ? '' : 's'}{home.counts.gone ? `, ${home.counts.gone} device${home.counts.gone === 1 ? '' : 's'} gone` : ''}. Rooms, functions and assignments are edited on the <a href="#/home">Meta</a> page.</p>
                    {/if}
                    {#if homeErr}<p class="hint">{homeErr}</p>{/if}
                    {/if}
                </section>
                {/if}

                <!-- ── Home Assistant ────────────────────────────── -->
                {#if visibleSections.some(s => s.id === 'homeassistant')}
                <section id="sec-homeassistant">
                    <h3>Home Assistant</h3>
                    {#if !ha}
                    <p class="hint">Not available.</p>
                    {:else}
                    <p class="feature-desc">A direct connection to Home Assistant's WebSocket API: scripts read and follow entities and call actions through <code>she.ha</code>, the HA page shows the entities live. This is separate from MQTT discovery (Home model).</p>
                    {#if ha.url}
                    <div class="field">
                        <span class="field-name">Status</span>
                        <span class="ha-status ha-{ha.status}">{HA_STATUS[ha.status] ?? ha.status}{#if ha.info} — {ha.info.locationName ?? 'Home Assistant'}{ha.info.version ? ` ${ha.info.version}` : ''}{#if ha.info.user}, as {ha.info.user}{ha.info.isAdmin ? ' (admin)' : ''}{/if}{/if}</span>
                    </div>
                    <div class="field field--check">
                        <label>
                            Enable
                            {@render tip('Switches the connection off and on without forgetting the URL and the token. Takes effect at once, no restart.')}
                        </label>
                        <label class="check-label" class:muted={haBusy}>
                            <input type="checkbox" checked={ha.enabled} disabled={haBusy} onchange={(e) => toggleHa((e.target as HTMLInputElement).checked)} />
                            <span class="checkmark"></span>
                            Connect to {ha.url}
                        </label>
                    </div>
                    <div class="field">
                        <label>
                            Token
                            {@render tip('The long-lived access token she uses, kept encrypted in Secrets. When she paired, it created the token itself; it is listed under that name in your Home Assistant profile.')}
                        </label>
                        <span class="hint-inline">{#if ha.tokenStored}<code>{ha.tokenSecret}</code>{ha.tokenName ? ` — "${ha.tokenName}"` : ' — pasted by hand'}{#if ha.pairedAt}, paired {new Date(ha.pairedAt).toLocaleString()}{/if}{:else}missing in Secrets ({ha.tokenSecret}){/if}</span>
                    </div>
                    {#if ha.problem === 'token'}<p class="err">The token is missing in Secrets{ha.tokenPlain ? ' or is a plain field' : ''}{ha.secrets === 'locked' ? ' (Secrets is locked)' : ''}: pair again or paste a token below.</p>{/if}
                    {/if}
                    {#if ha.secrets === 'locked' || ha.secrets === 'error'}
                    <p class="err">Secrets is locked, so a token cannot be stored. Make the key available and restart she first.</p>
                    {/if}
                    <div class="field">
                        <label>
                            Instance
                            {@render tip('Home Assistant instances announce themselves on the network (mDNS/zeroconf). Where multicast does not reach she — a container on a bridge network — homeassistant.local, homeassistant:8123 and localhost:8123 are tried. You can also type the URL.')}
                        </label>
                        <div class="ha-row">
                            <input type="text" bind:value={haUrl} placeholder="http://homeassistant.local:8123" list="ha-found" />
                            <datalist id="ha-found">{#each haFound ?? [] as f}{#each f.urls as u}<option value={u}>{f.name ?? ''}</option>{/each}{/each}</datalist>
                            <button class="geo-btn" onclick={searchHa} disabled={haSearching}>{haSearching ? 'Searching…' : 'Search'}</button>
                        </div>
                    </div>
                    {#if haFound && !haSearching}
                    <div class="field">
                        <span></span>
                        <div class="ha-found">
                            {#if haFound.length === 0}<span class="hint-inline">No instance found on the network — type its URL.</span>{/if}
                            {#each haFound as f}
                            <button class="geo-btn" class:ha-picked={haUrl === f.url} onclick={() => { haUrl = f.url; }} title={f.urls.join('\n')}>
                                {f.name ?? f.url}{f.version ? ` · ${f.version}` : ''}{f.name ? ` · ${f.url}` : ''}
                            </button>
                            {/each}
                        </div>
                    </div>
                    {/if}
                    <div class="field">
                        <label>
                            Pair
                            {@render tip('Opens the Home Assistant login. After you log in, she creates a long-lived access token for itself (named after this host), stores it in Secrets and connects — no restart, nothing to copy. The token belongs to the user you log in as: what that user may see and do, scripts may.')}
                        </label>
                        <div class="ha-row">
                            <button class="save-btn" onclick={pairHa} disabled={haBusy || !haUrl || ha.secrets === 'locked'}>{ha.url && ha.tokenName ? 'Pair again' : 'Connect with Home Assistant login'}</button>
                            <button class="link-btn" onclick={() => (haShowToken = !haShowToken)}>{haShowToken ? 'hide' : 'or paste a token'}</button>
                        </div>
                    </div>
                    {#if haShowToken}
                    <div class="field">
                        <label>
                            Long-lived token
                            {@render tip('Create one in Home Assistant under your profile → Security → Long-lived access tokens. It is checked against the instance before it is stored in Secrets.')}
                        </label>
                        <div class="ha-row">
                            <input type="password" bind:value={haToken} placeholder={ha.tokenStored ? 'leave empty to keep the stored token' : 'eyJhbGciOi…'} autocomplete="off" />
                            <button class="geo-btn" onclick={testHaNow} disabled={haBusy || !haUrl}>Test</button>
                            <button class="geo-btn" onclick={saveHaToken} disabled={haBusy || !haUrl || (!haToken && !ha.tokenStored)}>Save &amp; connect</button>
                        </div>
                    </div>
                    {/if}
                    {#if ha.url}
                    <div class="field">
                        <span></span>
                        <div class="ha-row">
                            <button class="geo-btn" onclick={testHaNow} disabled={haBusy}>Test connection</button>
                            <button class="geo-btn" onclick={disconnectHaNow} disabled={haBusy}>Disconnect</button>
                            <label class="check-label"><input type="checkbox" bind:checked={haRemoveToken} /><span class="checkmark"></span>and delete the token</label>
                        </div>
                    </div>
                    {/if}
                    {#if haMsg}<p class="ok">{haMsg}</p>{/if}
                    {#if haErr}<p class="err">{haErr}</p>{/if}
                    {/if}
                </section>
                {/if}

                <!-- ── InfluxDB ──────────────────────────────────── -->
                {#if visibleSections.some(s => s.id === 'influx')}
                <section id="sec-influx">
                    <h3>InfluxDB</h3>
                    <div class="field">
                        <label>
                            URL
                            {@render tip('Base URL of the InfluxDB server, e.g. http://localhost:8086. Leave empty to disable the InfluxDB integration. Requires daemon restart.')}
                        </label>
                        <input type="text" bind:value={influxUrl} placeholder="leave empty to disable" spellcheck="false" />
                    </div>
                    <div class="field">
                        <label>
                            API version
                            {@render tip('InfluxDB 2.x uses token/org/bucket and Flux queries. InfluxDB 1.x uses database/username/password and InfluxQL queries (she.influx.query).')}
                        </label>
                        <select bind:value={influxVersion}>
                            <option value="2">2.x (token / org / bucket)</option>
                            <option value="1">1.x (database / username / password)</option>
                        </select>
                    </div>
                    {#if influxVersion === '2'}
                    <form class="cred" onsubmit={(e) => e.preventDefault()}>
                    <div class="field">
                        <label>
                            Token
                            {@render tip('InfluxDB API token. Stored in plain text in config.json.')}
                        </label>
                        <input type="password" bind:value={influxToken} placeholder="API token" autocomplete="off" />
                    </div>
                    </form>
                    <div class="field">
                        <label>
                            Organization
                            {@render tip('InfluxDB organization name.')}
                        </label>
                        <input type="text" bind:value={influxOrg} placeholder="my-org" spellcheck="false" />
                    </div>
                    <div class="field">
                        <label>
                            Bucket
                            {@render tip('Bucket that she.influx.write() writes to and getLast()/getRange() read from.')}
                        </label>
                        <input type="text" bind:value={influxBucket} placeholder="mqtt" spellcheck="false" />
                    </div>
                    {:else}
                    <div class="field">
                        <label>
                            Database
                            {@render tip('InfluxDB 1.x database name that she.influx writes to and reads from.')}
                        </label>
                        <input type="text" bind:value={influxDatabase} placeholder="she" spellcheck="false" />
                    </div>
                    <div class="field">
                        <label>
                            Username
                            {@render tip('InfluxDB 1.x username. Leave empty if authentication is disabled on the server.')}
                        </label>
                        <input type="text" bind:value={influxUsername} placeholder="(optional)" autocomplete="off" />
                    </div>
                    <div class="field">
                        <label>
                            Password
                            {@render tip('InfluxDB 1.x password. Stored in plain text in config.json.')}
                        </label>
                        <input type="password" bind:value={influxPassword} placeholder="(optional)" autocomplete="new-password" />
                    </div>
                    {/if}
                </section>
                {/if}

                <!-- ── Elasticsearch ─────────────────────────────── -->
                {#if visibleSections.some(s => s.id === 'elastic')}
                <section id="sec-elastic">
                    <h3>Elasticsearch</h3>
                    <div class="field">
                        <label>
                            URL
                            {@render tip('URL of the Elasticsearch server, e.g. http://localhost:9200. Scripts reach it with she.elastic.*, and the AI assistant reads the raw MQTT messages from it (get_topic_messages, data.messages in analyses; index pattern ai.elasticIndex, default mqtt-*). she does not write to it on its own. Leave empty to disable. Requires daemon restart.')}
                        </label>
                        <input type="text" bind:value={elasticNode} placeholder="leave empty to disable" spellcheck="false" />
                    </div>
                    <div class="field">
                        <label>
                            Authentication
                            {@render tip('None for a server without security, an API key, or a user name and password.')}
                        </label>
                        <select bind:value={elasticAuth}>
                            <option value="none">none</option>
                            <option value="apiKey">API key</option>
                            <option value="basic">user name and password</option>
                        </select>
                    </div>
                    {#if elasticAuth === 'apiKey'}
                    <div class="field">
                        <label>
                            API key
                            {@render tip('The encoded API key (base64 of id:api_key). Stored in plain text in config.json.')}
                        </label>
                        <input type="password" bind:value={elasticApiKey} placeholder="API key" autocomplete="off" />
                    </div>
                    {:else if elasticAuth === 'basic'}
                    <div class="field">
                        <label>
                            User name
                            {@render tip('Elasticsearch user, e.g. one with read access to the mqtt-* indices.')}
                        </label>
                        <input type="text" bind:value={elasticUsername} placeholder="elastic" autocomplete="off" />
                    </div>
                    <div class="field">
                        <label>
                            Password
                            {@render tip('Stored in plain text in config.json.')}
                        </label>
                        <input type="password" bind:value={elasticPassword} placeholder="(optional)" autocomplete="new-password" />
                    </div>
                    {/if}
                </section>
                {/if}

                <!-- ── Logging ───────────────────────────────────── -->
                {#if visibleSections.some(s => s.id === 'logging')}
                <section id="sec-logging">
                    <h3>Logging</h3>
                    <div class="field">
                        <label>
                            Verbosity
                            {@render tip('Minimum log level. debug shows all messages including MQTT traffic details.')}
                        </label>
                        <select bind:value={verbosity}>
                            <option value="debug">debug</option>
                            <option value="info">info</option>
                            <option value="warn">warn</option>
                            <option value="error">error</option>
                        </select>
                    </div>
                </section>
                {/if}

                <!-- ── Script engine ─────────────────────────────── -->
                {#if visibleSections.some(s => s.id === 'engine')}
                <section id="sec-engine">
                    <h3>Script engine</h3>
                    <div class="field field--check">
                        <span></span>
                        <label class="check-label">
                            <input type="checkbox" bind:checked={heartbeatEnabled} />
                            <span class="checkmark"></span>
                            Enable event-loop heartbeat
                            {@render tip('When enabled, periodically measures event-loop lag and logs a warning when a user script callback blocks the loop longer than the threshold. Requires daemon restart.')}
                        </label>
                    </div>
                    <div class="field">
                        <label>
                            Heartbeat interval (ms)
                            {@render tip('How often the heartbeat fires, in milliseconds. Lower = finer resolution, slightly more overhead. Default: 50 ms.')}
                        </label>
                        <input type="number" bind:value={heartbeatInterval} min="10" max="5000" step="10" disabled={!heartbeatEnabled} placeholder="50" />
                    </div>
                    <div class="field">
                        <label>
                            Lag threshold (ms)
                            {@render tip('Minimum excess delay (beyond the interval) before a warning is logged. Default: 300 ms.')}
                        </label>
                        <input type="number" bind:value={heartbeatThreshold} min="50" max="60000" step="50" disabled={!heartbeatEnabled} placeholder="300" />
                    </div>
                    <div class="field field--check">
                        <span></span>
                        <label class="check-label">
                            <input type="checkbox" bind:checked={safeModeAutoDetect} />
                            <span class="checkmark"></span>
                            Safe mode after an unclean shutdown
                            {@render tip('She writes a .she-running marker into the data directory and removes it when it stops. If the marker is still there at startup, the previous run was killed rather than stopped — usually a script blocking the event loop — and she starts in safe mode: the web UI comes up but no script is loaded, so the offending script can be fixed. Turn this off if you routinely kill -9 the daemon or force-remove its container. Requires daemon restart.')}
                        </label>
                    </div>
                    <div class="field">
                        <label>
                            Script start timeout (ms)
                            {@render tip('How long a script\'s synchronous top-level code may run before it is terminated and the remaining scripts are loaded anyway. Only covers the initial run, not callbacks. 0 = no limit. Default: 5000 ms.')}
                        </label>
                        <input type="number" bind:value={scriptTimeout} min="0" max="120000" step="500" placeholder="5000" />
                    </div>
                </section>
                {/if}

                <!-- ── AI Assistant ──────────────────────────────── -->
                {#if visibleSections.some(s => s.id === 'ai')}
                <section id="sec-ai">
                    <h3>AI Assistant</h3>
                    <p class="hint">Several providers can be configured; the chat window has a dropdown to switch between them. One is the default.</p>
                    {#each aiEntries as entry (entry.id)}
                        {@const preset = presetOf(entry)}
                        <div class="ai-entry">
                            <div class="ai-entry-head">
                                <label class="ai-default">
                                    <input type="radio" name="ai-default" value={entry.id} bind:group={aiDefault} /> default
                                </label>
                                <input class="ai-label" type="text" bind:value={entry.label} placeholder="Name shown in the chat" />
                                <button type="button" class="ai-remove" onclick={() => removeEntry(entry.id)} title="Remove this provider">✕</button>
                            </div>
                            <div class="field">
                                <label>
                                    Provider
                                    {@render tip('Choose a provider. Free options need a free API key from the provider\'s website — no credit card required.')}
                                </label>
                                <select bind:value={entry.preset} onchange={() => onPresetChange(entry)}>
                                    {#each AI_PRESETS as p}
                                        <option value={p.id}>{p.label}</option>
                                    {/each}
                                </select>
                            </div>
                            {#if preset?.freeNote || preset?.apiKeyUrl}
                                <div class="preset-note" class:free={!!preset.freeNote}>
                                    {#if preset.freeNote}
                                        <span class="free-badge">FREE</span> {preset.freeNote}
                                    {/if}
                                    {#if preset.apiKeyUrl}
                                        &nbsp;— <a href={preset.apiKeyUrl} target="_blank" rel="noreferrer">Get API key ↗</a>
                                    {/if}
                                </div>
                            {/if}
                            {#if entry.preset !== 'anthropic'}
                                <div class="field">
                                    <label>
                                        Base URL
                                        {@render tip('Base URL of the LLM API, with or without its /v1 (http://host:8080 and http://host:8080/v1 both work). Auto-filled for cloud presets. For Ollama: http://localhost:11434.')}
                                    </label>
                                    <input type="text" bind:value={entry.baseUrl} placeholder={
                                        entry.preset === 'ollama'   ? 'http://localhost:11434' :
                                        entry.preset === 'lmstudio' ? 'http://localhost:1234'  :
                                        entry.preset === 'custom'   ? 'http://llm-server:8080/v1' :
                                        preset?.baseUrl ?? ''
                                    } />
                                </div>
                            {/if}
                            <div class="field">
                                <label>
                                    Model
                                    {@render tip('Model identifier; the chat offers the provider\'s model list to switch. This one is the default for the entry.')}
                                </label>
                                <input type="text" bind:value={entry.model} placeholder={preset?.defaultModel || 'e.g. llama3.2'} />
                            </div>
                            <div class="field">
                                <label>
                                    API key{#if preset?.keyOptional} <span class="optional">(optional)</span>{/if}
                                    {@render tip(preset?.keyOptional
                                        ? 'Only if your server asks for one (llama-server --api-key, vLLM, LiteLLM, a reverse proxy). Sent as "Authorization: Bearer <key>". Stored in config.json.'
                                        : 'Stored in config.json.')}
                                </label>
                                <input type="password" bind:value={entry.apiKey} placeholder={preset?.keyOptional ? 'only if the server requires one' : 'sk-…'} autocomplete="off" />
                            </div>
                        </div>
                    {/each}
                    <button type="button" class="ai-add" onclick={addEntry}>+ Add provider</button>
                </section>
                {/if}

            </div>
        {/if}
    </div>
</div>

<style>
    /* ── root layout ─────────────────────────────────────────────────── */
    .config-root {
        display: flex;
        flex-direction: row;
        height: 100%;
        overflow: hidden;
        background: var(--bg-app);
    }

    /* ── left sidebar ────────────────────────────────────────────────── */
    .config-sidebar {
        width: 180px;
        flex-shrink: 0;
        display: flex;
        flex-direction: column;
        background: var(--bg-panel);
        border-right: 1px solid var(--border-sub);
        overflow: hidden;
    }

    .sidebar-search {
        display: flex;
        align-items: center;
        gap: 6px;
        padding: 10px 10px 8px;
        border-bottom: 1px solid var(--border-sub);
    }

    .search-icon { color: var(--fg-dim); flex-shrink: 0; }

    .search-input {
        flex: 1;
        background: transparent;
        border: none;
        outline: none;
        color: var(--fg);
        font-size: 12px;
        padding: 0;
        font-family: inherit;
    }

    .search-input::placeholder { color: var(--fg-dim); }
    .search-input::-webkit-search-cancel-button { display: none; }

    .section-nav {
        flex: 1;
        overflow-y: auto;
        padding: 6px 0;
        display: flex;
        flex-direction: column;
    }

    .section-link {
        display: block;
        width: 100%;
        text-align: left;
        background: none;
        border: none;
        border-left: 2px solid transparent;
        color: var(--fg-muted);
        font-size: 12.5px;
        padding: 6px 12px;
        cursor: pointer;
        border-radius: 0;
        transition: color 0.1s;
        line-height: 1.3;
    }

    .section-link:hover { color: var(--fg); background: var(--bg-hover); }

    .section-link.active {
        color: var(--fg-brand);
        border-left-color: var(--fg-brand);
        background: color-mix(in srgb, var(--fg-brand) 8%, transparent);
    }

    /* ── main content ────────────────────────────────────────────────── */
    .config-main {
        flex: 1;
        display: flex;
        flex-direction: column;
        overflow: hidden;
        min-width: 0;
    }

    .config-topbar {
        display: flex;
        align-items: center;
        gap: 12px;
        padding: 0 20px;
        height: 40px;
        border-bottom: 1px solid var(--border-sub);
        flex-shrink: 0;
        background: var(--bg-panel);
    }

    .topbar-title {
        font-size: 13px;
        font-weight: 600;
        color: var(--fg);
        flex: 1;
    }

    .save-btn {
        background: var(--accent);
        color: #fff;
        border: none;
        padding: 4px 16px;
        border-radius: 3px;
        cursor: pointer;
        font-size: 13px;
        flex-shrink: 0;
    }
    .save-btn:disabled { opacity: 0.4; cursor: default; }
    .save-btn:not(:disabled):hover { background: var(--accent-hov); }

    .loading {
        flex: 1;
        display: flex;
        align-items: center;
        justify-content: center;
        color: var(--fg-dim);
        font-size: 13px;
    }

    /* ── form ────────────────────────────────────────────────────────── */
    .config-form {
        flex: 1;
        overflow-y: auto;
        padding: 0 24px 32px;
        display: flex;
        flex-direction: column;
    }

    section {
        display: flex;
        flex-direction: column;
        gap: 10px;
        padding: 20px 0 24px;
        border-bottom: 1px solid var(--border-sub);
        max-width: 640px;
    }

    section:last-child { border-bottom: none; }

    h3 {
        font-size: 11px;
        font-weight: 600;
        text-transform: uppercase;
        letter-spacing: 0.08em;
        color: var(--fg-muted);
        margin: 0 0 4px;
    }

    /* ── fields ──────────────────────────────────────────────────────── */
    .field {
        display: grid;
        grid-template-columns: 200px 1fr;
        align-items: center;
        gap: 12px;
    }

    .field label, .field .field-name {
        font-size: 13px;
        color: var(--fg);
        display: flex;
        align-items: center;
        gap: 5px;
        white-space: nowrap;
    }

    /* ── custom checkbox ─────────────────────────────────────────── */
    .check-label {
        display: flex;
        align-items: center;
        gap: 8px;
        cursor: pointer;
        font-size: 13px;
        color: var(--fg);
        white-space: normal;
        user-select: none;
    }
    .check-label input[type='checkbox'] {
        position: absolute;
        opacity: 0;
        width: 0;
        height: 0;
        pointer-events: none;
    }
    .checkmark {
        flex-shrink: 0;
        width: 15px;
        height: 15px;
        border: 1.5px solid var(--border);
        border-radius: 3px;
        background: var(--bg-input);
        position: relative;
        transition: background 0.12s, border-color 0.12s;
    }
    .check-label input:checked + .checkmark {
        background: var(--accent);
        border-color: var(--accent);
    }
    .check-label input:checked + .checkmark::after {
        content: '';
        position: absolute;
        left: 4px;
        top: 1px;
        width: 4px;
        height: 8px;
        border: 1.5px solid #fff;
        border-top: none;
        border-left: none;
        transform: rotate(45deg);
    }
    .check-label:hover .checkmark { border-color: var(--accent); }
    .check-label.muted { opacity: 0.4; cursor: default; }
    .check-label.muted:hover .checkmark { border-color: var(--border); }

    .muted { opacity: 0.4; }

    /* ── feature toggle (enable/disable sections) ─────────────────── */
    .feature-toggle {
        display: flex;
        flex-direction: column;
        gap: 6px;
    }
    .feature-desc {
        margin: 0;
        font-size: 11px;
        color: var(--fg-muted);
        line-height: 1.5;
        padding-left: 23px; /* align under label text: 15px checkmark + 8px gap */
    }

    /* ── Services: remote host list + key ───────────────────────────── */

    /* ── feature toggle (enable/disable sections) ─────────────────── */
    .feature-toggle {
        display: flex;
        flex-direction: column;
        gap: 6px;
    }
    .feature-desc {
        margin: 0;
        font-size: 11px;
        color: var(--fg-muted);
        line-height: 1.5;
        padding-left: 23px; /* align with label text after the 15px checkmark + 8px gap */
    }

    input[type='text'],
    input[type='number'],
    input[type='password'],
    select,
    textarea {
        background: var(--bg-input);
        color: var(--fg);
        border: 1px solid var(--border);
        border-radius: 3px;
        padding: 5px 8px;
        font-size: 13px;
        font-family: inherit;
        width: 100%;
        box-sizing: border-box;
        outline: none;
    }

    textarea {
        resize: vertical;
        font-family: monospace;
        font-size: 11px;
        line-height: 1.5;
    }

    input[type='text']:focus,
    input[type='number']:focus,
    input[type='password']:focus,
    select:focus,
    textarea:focus { border-color: var(--fg-brand); }

    input[type='checkbox'] {
        width: 14px;
        height: 14px;
        accent-color: var(--accent);
        cursor: pointer;
        flex-shrink: 0;
    }

    input::placeholder,
    textarea::placeholder { color: var(--fg-dim); }

    /* ── tooltip ─────────────────────────────────────────────────────── */
    .tip {
        position: relative;
        display: inline-flex;
        align-items: center;
        flex-shrink: 0;
    }

    .tip-icon {
        font-size: 11px;
        color: var(--fg-brand);
        cursor: default;
        line-height: 1;
        opacity: 0.7;
    }

    .tip:hover .tip-icon { opacity: 1; }

    .tip-box {
        display: none;
        position: absolute;
        left: 20px;
        top: 50%;
        transform: translateY(-50%);
        background: var(--bg-panel);
        border: 1px solid var(--border);
        border-radius: 4px;
        padding: 7px 10px;
        font-size: 12px;
        color: var(--fg);
        width: 260px;
        line-height: 1.5;
        z-index: 100;
        white-space: normal;
        pointer-events: none;
        box-shadow: 0 4px 12px rgba(0,0,0,0.5);
    }

    .tip:hover .tip-box { display: block; }

    /* ── status messages ─────────────────────────────────────────────── */
    .err  { color: var(--fg-err); font-size: 13px; }
    .ok   { color: var(--fg-ok);  font-size: 13px; }

    .field-error { font-size: 12px; color: var(--fg-err); padding: 2px 0; }
    .field-ok    { font-size: 12px; color: var(--fg-ok);  padding: 2px 0; }

    .preset-note {
        grid-column: 1 / -1;
        font-size: 11px;
        color: var(--fg-muted);
        padding: 4px 0 4px 212px;
        line-height: 1.4;
    }
    .preset-note.free { color: var(--fg-ok, #4caf50); }
    .optional { color: var(--fg-muted); font-weight: normal; font-size: 11px; }
    .preset-note a { color: inherit; text-decoration: underline; }
    .free-badge {
        display: inline-block;
        font-size: 9px;
        font-weight: 700;
        letter-spacing: 0.06em;
        padding: 1px 4px;
        border-radius: 3px;
        background: rgba(76, 175, 80, 0.18);
        border: 1px solid rgba(76, 175, 80, 0.4);
        color: var(--fg-ok, #4caf50);
        vertical-align: middle;
        margin-right: 2px;
    }

    .save-auth-btn {
        background: var(--accent);
        color: #fff;
        border: none;
        border-radius: 4px;
        padding: 6px 14px;
        font-size: 13px;
        cursor: pointer;
    }
    .save-auth-btn:disabled { opacity: 0.4; cursor: default; }
    .save-auth-btn:not(:disabled):hover { background: var(--accent-hov); }

    /* ── geo / map ───────────────────────────────────────────────────── */
    .geo-actions { align-items: flex-start; }
    .geo-btns { display: flex; gap: 6px; flex-wrap: wrap; }
    .ha-row { display: flex; gap: 6px; align-items: center; flex-wrap: wrap; }
    .ha-row input[type='text'], .ha-row input[type='password'] { flex: 1; min-width: 14rem; }
    .ha-found { display: flex; gap: 6px; flex-wrap: wrap; }
    .ha-picked { border-color: var(--accent); }
    .hint-inline { font-size: 12px; color: var(--fg-dim); }
    .ha-status { font-size: 13px; }
    .ha-ready { color: var(--fg-ok); }
    .ha-stale { color: var(--fg-err); }
    .ha-loading { color: var(--fg-warn); }

    .geo-btn {
        background: var(--bg-input);
        color: var(--fg);
        border: 1px solid var(--border);
        border-radius: 3px;
        padding: 4px 10px;
        font-size: 12px;
        cursor: pointer;
        white-space: nowrap;
    }
    .geo-btn:hover:not(:disabled) { background: var(--bg-hover); }
    .geo-btn:disabled { opacity: 0.4; cursor: default; }

    .map-label { font-size: 13px; color: var(--fg); padding-top: 4px; }
    .map-note  { font-size: 11px; color: var(--fg-dim); font-weight: 400; }

    .map-container {
        width: 100%;
        height: 280px;
        border: 1px solid var(--border);
        border-radius: 3px;
        overflow: hidden;
    }
    .link-btn { background: none; border: none; padding: 0; color: var(--accent); cursor: pointer; font-size: inherit; text-decoration: underline; }
    /* ── AI providers (I14) ────────────────────────────────────── */
    .ai-entry { border: 1px solid var(--border, #444); border-radius: 6px; padding: 0.6rem 0.8rem; margin-bottom: 0.8rem; }
    .ai-entry-head { display: flex; align-items: center; gap: 0.6rem; margin-bottom: 0.4rem; }
    .ai-entry-head .ai-label { flex: 1; }
    .ai-entry .field + .field { margin-top: 8px; } /* the fields of an entry stuck together */
    .ai-default { white-space: nowrap; font-size: 0.9em; }
    .ai-remove { background: none; border: none; color: var(--fg); cursor: pointer; opacity: 0.6; }
    .ai-remove:hover { opacity: 1; }
    /* the same look as the geo buttons: a native button ignores the dark palette */
    .ai-add {
        margin-top: 0.2rem;
        background: var(--bg-input);
        color: var(--fg);
        border: 1px solid var(--border);
        border-radius: 3px;
        padding: 4px 10px;
        font-size: 12px;
        cursor: pointer;
    }
    .ai-add:hover { background: var(--bg-hover); }
    /* ── Additional brokers (M2) ─────────────────────────────────── */
    .sub-heading { font-size: 12px; font-weight: 600; color: var(--fg-text); margin: 1.2rem 0 0.4rem; padding-top: 0.8rem; border-top: 1px solid var(--border-sub); }
    .broker-card { border: 1px solid var(--border, #444); border-radius: 6px; padding: 0.6rem 0.8rem; margin-bottom: 0.8rem; }
    .broker-card .field + .field { margin-top: 8px; }
    .broker-head { display: flex; align-items: center; gap: 0.6rem; margin-bottom: 0.5rem; }
    .broker-head .broker-name { width: 160px; font-weight: 600; }
    .broker-state { flex: 1; font-size: 11px; color: var(--fg-muted); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    .nav-dot { display: inline-block; width: 8px; height: 8px; border-radius: 50%; flex-shrink: 0; }
    .nav-dot--ok { background: var(--fg-ok); }
    .nav-dot--err { background: var(--fg-err); }
    .nav-dot--none { background: var(--border); }
    .rules { margin-top: 10px; padding-top: 8px; border-top: 1px dashed var(--border-sub); }
    .rules-head { display: flex; align-items: center; gap: 8px; font-size: 12px; color: var(--fg-text); }
    .rules-head > span:first-child { flex: 1; }
    .rules-presets { display: flex; gap: 6px; flex-wrap: wrap; }
    .rules-presets .ai-add { margin-top: 0; padding: 2px 8px; font-size: 11px; }
    .rules-empty { font-size: 11px; color: var(--fg-muted); margin-top: 6px; }
    .rules-table { width: 100%; border-collapse: collapse; margin-top: 6px; font-size: 12px; }
    .rules-table th { text-align: left; font-weight: normal; font-size: 11px; color: var(--fg-muted); padding: 0 4px 2px; }
    .rules-table td { padding: 2px 4px; vertical-align: middle; }
    .rules-table td:first-child { width: 70px; }
    .rules-table td:nth-child(2), .rules-table td:nth-child(4) { width: 42%; }
    .rules-table input { width: 100%; box-sizing: border-box; }
    .rules-table select { width: 66px; box-sizing: border-box; }
    .rules-table .arrow { color: var(--fg-muted); text-align: center; }
    /* the credential fields sit in a form only so the browser's password handling knows them; it adds no box */
    .cred { display: contents; }
</style>
