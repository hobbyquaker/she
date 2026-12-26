/** Called when any /she/* request returns 401 — App.svelte wires this to show the login overlay. */
let _onUnauthorized: (() => void) | null = null;
export function onUnauthorized(cb: () => void) {
    _onUnauthorized = cb;
}

function headers(extra: Record<string, string> = {}) {
    return { 'Content-Type': 'application/json', ...extra };
}

async function request<T>(method: string, path: string, body?: unknown): Promise<T> {
    const res = await fetch(path, {
        method,
        headers: headers(),
        body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    if (res.status === 401) {
        if (_onUnauthorized) _onUnauthorized();
        throw new Error('Unauthorized');
    }
    if (!res.ok) {
        const err = await res.json().catch(() => ({ error: res.statusText }));
        throw new Error(err.error ?? res.statusText);
    }
    return res.json();
}

// ---- Auth API ----

export type AuthMode = 'none' | 'password' | 'proxy';

export interface AuthModeResponse {
    mode: AuthMode;
    proxyLogoutUrl?: string;
}

export async function getAuthMode(): Promise<AuthModeResponse> {
    const res = await fetch('/she/auth/mode');
    const data = await res.json();
    return data as AuthModeResponse;
}

export async function login(password: string): Promise<void> {
    const res = await fetch('/she/auth/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ password }),
    });
    if (!res.ok) {
        const err = await res.json().catch(() => ({ error: res.statusText }));
        throw new Error(err.error ?? 'Login failed');
    }
}

export async function logout(): Promise<void> {
    await fetch('/she/auth/logout', { method: 'POST' });
}

export async function setupAuth(mode: AuthMode, password?: string, proxyHeader?: string, proxyLogoutUrl?: string): Promise<void> {
    const res = await fetch('/she/auth/setup', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ mode, password, proxyHeader, proxyLogoutUrl }),
    });
    if (!res.ok) {
        const err = await res.json().catch(() => ({ error: res.statusText }));
        throw new Error(err.error ?? 'Setup failed');
    }
}

// ---- Scripts API ----

export interface ScriptEntry {
    path: string;
    size: number;
    mtime: number;
    lib?: boolean;
}

export interface TreeEntry {
    type: 'file' | 'dir';
    name: string;
    path: string;
    lib: boolean;
    disabled?: boolean;
    /** a symlink that leaves the script directory: not loaded, and the editor cannot open it */
    outside?: boolean;
    size?: number;
    mtime?: number;
    children?: TreeEntry[];
}

export function listScripts(): Promise<ScriptEntry[]> {
    return request('GET', '/she/scripts');
}

export function listScriptsTree(): Promise<TreeEntry[]> {
    return request('GET', '/she/scripts/tree');
}

export function readScript(path: string): Promise<{ path: string; content: string }> {
    return request('GET', `/she/scripts/${path}`);
}

export function writeScript(path: string, content: string): Promise<{ ok: boolean }> {
    return request('PUT', `/she/scripts/${path}`, { content });
}

export interface SearchMatch {
    line: number;
    col: number;
    preview: string;
}
export interface SearchResult {
    path: string;
    matches: SearchMatch[];
}

export function searchScripts(
    q: string,
    opts: { regex?: boolean; caseSensitive?: boolean; mode?: 'text' | 'files' } = {},
): Promise<{ results: SearchResult[] | string[]; truncated: boolean }> {
    const params = new URLSearchParams({ q });
    if (opts.regex) params.set('regex', 'true');
    if (opts.caseSensitive) params.set('caseSensitive', 'true');
    if (opts.mode) params.set('mode', opts.mode);
    return request('GET', `/she/scripts/search?${params}`);
}

export function deleteScript(path: string): Promise<{ ok: boolean }> {
    return request('DELETE', `/she/scripts/${path}`);
}

export function renameScript(path: string, newPath: string): Promise<{ ok: boolean }> {
    return request('POST', `/she/scripts/${path}/rename`, { newPath });
}

export function createScriptDir(dirPath: string): Promise<{ ok: boolean; path: string }> {
    return request('POST', '/she/scripts/mkdir', { path: dirPath });
}

// ---- Git API ----

export interface GitChange {
    status: string;
    file: string;
}

export interface GitStatus {
    branch: string;
    changes: GitChange[];
    ahead: number;
    behind: number;
}

export interface GitRemote {
    name: string;
    fetch: string;
    push: string;
}

export function gitStatus(): Promise<GitStatus> {
    return request('GET', '/she/git/status');
}

// ---- Daemon status + restart ----

/** an additional MQTT broker (she.mqtt('<name>')) as the daemon reports it */
export interface BrokerStatus {
    name: string;
    /** the URL without credentials */
    url: string;
    connected: boolean;
    everConnected: boolean;
    /** when the connection state last changed */
    since: number | null;
    /** the last connection error while disconnected */
    error: string | null;
    /** publishes waiting for the connection */
    queued: number;
    messages: number;
    /** mirror rules configured */
    rules: number;
    topics: number;
    mirror: { in: number; out: number };
}

/** `<name>/maintenance/stats` as she publishes it: the mqtt-smarthome fields first, then her extras */
export interface ProcessStats {
    rss: number;
    heapUsed: number;
    heapTotal: number;
    cpu: number;
    eventLoopLag: number;
    uptime: number;
    ts: number;
    external?: number;
    arrayBuffers?: number;
    scripts?: number;
    topics?: number;
    handlers?: number;
    timers?: number;
    schedules?: number;
    /** the glibc brk heap ([heap] mapping) — Linux only */
    heapArena?: number;
    /** every anonymous page (V8's heap included) — Linux only */
    anonymous?: number;
}

export interface DaemonStatus {
    scripts: number;
    runningScripts?: string[];
    topics: number;
    /** the additional brokers (empty when none is configured) */
    brokers?: BrokerStatus[];
    mqttMsgPerSec?: number;
    safeModeReason?: string | null;
    matterEnabled?: boolean;
    matterNodes?: number;
    matterEndpoints?: number;
    dbEnabled?: boolean;
    dbDocs?: number | null;
    dbViews?: number | null;
    handlers?: number;
    memMb?: number;
    cpuPercent?: number;
    eluPercent?: number;
    elMeanMs?: number;
    elMaxMs?: number;
    heapMb?: number;
    pendingTimers?: number;
    /** schedule and sun-event handlers registered */
    schedules?: number;
    commandsFailed?: number;
    /** process.memoryUsage() in bytes */
    memory?: { rss: number; heapTotal: number; heapUsed: number; external: number; arrayBuffers: number };
    /** V8's heap size limit in bytes */
    heapLimit?: number;
    /** the cores available to the daemon */
    cpus?: number;
    /** the main broker's connection is up */
    mqttConnected?: boolean;
    homeAssistant?: HaStatus;
    homeAssistantConfigured?: boolean;
    homeAssistantEvents?: HaEventStatus;
    /** the lag (ms) above which the heartbeat names the blocking script; null when it is off */
    heartbeatThreshold?: number | null;
    /** process.getActiveResourcesInfo() counted by type */
    resources?: Record<string, number>;
    /** the retained topic she's own maintenance/stats go to (null without MQTT or with statsInterval 0) */
    statsTopic?: string | null;
    statsInterval?: number;
    /** the last maintenance/stats sample: the fleet's fields plus she's extras (bytes, counts; heapArena/anonymous on Linux) */
    stats?: ProcessStats | null;
    latestVersion?: string;
    /** the update channel the check uses: 'stable' (releases) or 'beta' (pre-releases too) */
    updateChannel?: 'stable' | 'beta';
    /** latestVersion is a pre-release */
    latestPrerelease?: boolean;
    /** the newest stable release and the newest pre-release known, whatever the channel */
    latestStable?: string;
    latestBeta?: string;
    /** why the last check found nothing to offer (network, a release missing on npm), why GitHub was not the source (updateSource 'npm'), or why the last update attempt failed (updateFailed) */
    updateError?: string;
    /** who named the versions of the last check: GitHub's releases, or npm's dist-tags when GitHub did not answer */
    updateSource?: 'github' | 'npm';
    /** updateError is a failed update attempt, not a remark of the check */
    updateFailed?: boolean;
    /** an update is being installed right now */
    updating?: boolean;
    dataDir?: string;
    startedAt?: number;
    docker?: boolean;
    /** safe mode (S4): the daemon runs without loading any user script */
    safeMode?: boolean;
    /** OS user the daemon runs as */
    user?: string;
}

export function getDaemonStatus(): Promise<DaemonStatus> {
    return request('GET', '/she/status');
}

// ---- Direct Home Assistant connection (independent of MQTT and sheDB) ----

export type HaStatus = 'disabled' | 'loading' | 'ready' | 'stale';
export type HaEventStatus = HaStatus | 'error';
export interface HaContext {
    id: string | null;
    parent_id: string | null;
    user_id: string | null;
}
export interface HaState {
    entity_id: string;
    state: string;
    attributes: Record<string, unknown>;
    last_changed: string;
    last_updated: string;
    context: HaContext;
}
export interface HaMetadata {
    configured: boolean;
    status: HaStatus;
    eventStatus: HaEventStatus;
    eventError: 'subscription_rejected' | 'timeout' | null;
}
export interface HaSnapshot extends HaMetadata {
    revision: number;
    entities: HaState[];
}
export interface HaEntityBatch {
    configured: boolean;
    revision: number;
    ts: number;
    changes: { entity_id: string; current: HaState | null; previous: HaState | null }[];
}
export interface HaAutomationEvent {
    event_type: 'automation_triggered';
    data: { entity_id: string; name: string; [key: string]: unknown };
    origin: string;
    time_fired: string;
    context: HaContext;
}
export type HaLiveMessage =
    | ({ type: 'ha:entities' } & HaEntityBatch)
    | { type: 'ha:event'; configured: boolean; ts: number; event: HaAutomationEvent };
export type HaMessage =
    | ({ type: 'ha:snapshot' } & HaSnapshot)
    | ({ type: 'ha:status' } & HaMetadata)
    | HaLiveMessage;

export function getHaStatus(): Promise<HaMetadata> {
    return request('GET', '/she/ha/status');
}

export function fetchHaState(): Promise<HaSnapshot> {
    return request('GET', '/she/ha/state');
}

// ---- Home Assistant connection: the settings page ----

export interface HaInstanceInfo {
    version: string | null;
    locationName: string | null;
    user: string | null;
    isAdmin: boolean;
}

export interface HaSettings extends HaMetadata {
    url: string;
    tokenSecret: string;
    enabled: boolean;
    /** the name of the long-lived token she created in HA when it paired */
    tokenName: string | null;
    pairedAt: number | null;
    tokenStored: boolean;
    tokenChanged: number | null;
    tokenPlain: boolean;
    secrets: string;
    /** 'token': configured, but the token secret is missing or plain */
    problem: string | null;
    info: HaInstanceInfo | null;
}

export interface HaFoundInstance {
    url: string;
    urls: string[];
    name: string | null;
    version: string | null;
    uuid: string | null;
    source: 'mdns' | 'probe';
}

export function getHaSettings(): Promise<HaSettings> {
    return request('GET', '/she/ha/settings');
}

export function discoverHa(): Promise<{ instances: HaFoundInstance[]; error?: string }> {
    return request('GET', '/she/ha/discover');
}

export function startHaPairing(url: string, origin: string): Promise<{ authorizeUrl: string }> {
    return request('POST', '/she/ha/pair/start', { url, origin });
}

export function testHa(url: string, token?: string): Promise<{ ok: boolean; error?: string } & Partial<HaInstanceInfo>> {
    return request('POST', '/she/ha/test', { url, token });
}

export function saveHaSettings(url: string, token?: string): Promise<{ ok: boolean; info: HaInstanceInfo }> {
    return request('POST', '/she/ha/settings', { url, token });
}

export function setHaEnabled(enabled: boolean): Promise<{ ok: boolean }> {
    return request('POST', '/she/ha/enable', { enabled });
}

export function disconnectHa(removeToken: boolean): Promise<{ ok: boolean; revoked: boolean }> {
    return request('POST', '/she/ha/disconnect', { removeToken });
}

// ---- Home model: devices, rooms and functions kept in sheDB ----

export interface HomeStatus {
    /** false when sheDB is off: the model is kept there */
    available: boolean;
    reason?: string;
    enabled: boolean;
    /** false on an installation that has never switched the model on or off */
    decided: boolean;
    language?: string | null;
    enabled_at?: number | null;
    counts?: { devices: number; entities: number; floors: number; rooms: number; functions: number; labels: number; gone: number };
}

export function getHomeStatus(): Promise<HomeStatus> {
    return request('GET', '/she/home');
}

/** `language` names the functions seeded at the first switch-on. */
export function setHomeEnabled(enabled: boolean, language?: string): Promise<HomeStatus> {
    return request('PUT', '/she/home', { enabled, language });
}

/** A rule of a function: each field a value or a list, `null` = "not set"; `not` must not match. */
export interface HomeRule {
    component?: string | null | (string | null)[];
    device_class?: string | null | (string | null)[];
    entity_category?: string | null | (string | null)[];
    not?: HomeRule | HomeRule[];
}
export interface HomeFloor { id: string; name: string; level: number | null; order: number | null; icon: string | null; [k: string]: unknown }
export interface HomeRoom { id: string; name: string; floor: string | null; order: number | null; icon: string | null; aliases: string[]; auto?: boolean; rejected?: boolean; [k: string]: unknown }
export interface HomeFunction { id: string; name: string; icon: string | null; order: number | null; rules: HomeRule[]; seeded?: boolean; [k: string]: unknown }
export interface HomeLabel { id: string; name: string; icon: string | null; order: number | null; [k: string]: unknown }
/** What a person assigned; a missing field is inherited, `[]` is "none, on purpose". */
export interface HomeUser { name?: string; rooms?: string[]; functions?: string[]; labels?: string[]; hidden?: boolean; notes?: string }
export interface HomeDevice {
    id: string;
    ha: { identifiers: string[]; name: string | null; manufacturer: string | null; model: string | null; suggested_area: string | null; via_device: string | null; origin: { name: string | null } | null; entities: string[]; present: boolean; gone_since: number | null };
    user: HomeUser;
    eff: { name: string | null; rooms: string[]; floors: string[]; labels: string[]; hidden: boolean; adapter: string | null };
}
export interface HomeEntity {
    id: string;
    ha: { unique_id: string; device: string | null; component: string; device_class: string | null; entity_category: string | null; name: string | null; icon: string | null; unit: string | null; state_topic: string | null; present: boolean; gone_since: number | null };
    user: HomeUser;
    eff: { name: string | null; rooms: string[]; floors: string[]; functions: string[]; labels: string[]; hidden: boolean };
}
export interface HomeModelData {
    status: HomeStatus;
    floors?: HomeFloor[];
    rooms?: HomeRoom[];
    rejected?: HomeRoom[];
    functions?: HomeFunction[];
    labels?: HomeLabel[];
    devices?: HomeDevice[];
    entities?: HomeEntity[];
}
export type HomeKind = 'floors' | 'rooms' | 'functions' | 'labels';
export interface HomeAssignResult { updated: number; errors: { id: string; error: string }[] }

export function getHomeModel(): Promise<HomeModelData> {
    return request('GET', '/she/home/model');
}
export function createHomeItem(kind: HomeKind, input: Record<string, unknown>): Promise<{ id: string }> {
    return request('POST', `/she/home/${kind}`, input);
}
/** A field set to null is removed (floor, icon, order, level: set to null). */
export function updateHomeItem(kind: HomeKind, id: string, patch: Record<string, unknown>): Promise<Record<string, unknown>> {
    return request('PATCH', `/she/home/${kind}/${encodeURIComponent(id)}`, patch);
}
export function deleteHomeItem(kind: HomeKind, id: string, opts: { purge?: boolean } = {}): Promise<{ ok: boolean }> {
    return request('DELETE', `/she/home/${kind}/${encodeURIComponent(id)}${opts.purge ? '?purge=1' : ''}`);
}
export function mergeHomeRooms(keep: string, others: string[]): Promise<HomeRoom> {
    return request('POST', '/she/home/rooms/merge', { keep, others });
}
export function restoreHomeRoom(id: string): Promise<{ id: string }> {
    return request('POST', '/she/home/rooms/restore', { id });
}
/** `set`: user fields as given (null = inherit again); `add` / `remove`: rooms, functions, labels. */
export function assignHome(ids: string[], ops: { set?: Partial<Record<keyof HomeUser, unknown>>; add?: Partial<Record<'rooms' | 'functions' | 'labels', string[]>>; remove?: Partial<Record<'rooms' | 'functions' | 'labels', string[]>> }): Promise<HomeAssignResult> {
    return request('POST', '/she/home/assign', { ids, ...ops });
}
export function removeHomeItems(ids: string[]): Promise<{ removed: string[]; errors: { id: string; error: string }[] }> {
    return request('POST', '/she/home/remove', { ids });
}

// ---- Scenes: stored states of entities, recalled and matched (she/scene/…, she/scenegroup/…) ----

export type SceneRole = 'recall+match' | 'match' | 'recall';
export interface SceneMember {
    entity: string;
    attributes: Record<string, unknown>;
    tolerance?: Record<string, number | number[]> | null;
    role?: SceneRole;
    order?: number | null;
    delay?: number | null;
    /** a lock or alarm panel that the scene may command (set by a confirmed save) */
    confirmed?: boolean;
    off?: Record<string, unknown> | false | null;
    [k: string]: unknown;
}
export interface SceneDoc {
    name: string;
    icon?: string | null;
    area?: string | null;
    /** none | restore | off | scene:<id> */
    deactivate: string;
    settle: number;
    members: SceneMember[];
    sensitive?: boolean;
    created?: number;
    modified?: number;
    [k: string]: unknown;
}
export interface SceneListItem { id: string; name: string; area: string | null; icon: string | null; deactivate: string; sensitive: boolean; groups: string[]; members: number; val: boolean; matched: number; total: number; settling?: boolean }
export interface SceneMismatch { entity: string; name: string; attribute: string; is: unknown; want: unknown }
export interface SceneUnknown { entity: string; name: string; attribute?: string; reason: 'missing' | 'unavailable' | 'no value' }
export interface SceneState { id: string; name: string; val: boolean; matched: number; total: number; mismatch: SceneMismatch[]; unknown: SceneUnknown[]; recalled: number | null; settling: boolean }
export interface SceneGroup { id: string; name: string; area: string | null; scenes: string[]; default: string | null; val: string }
export interface SceneGroupDoc { name: string; area?: string | null; scenes: string[]; default?: string | null }
/** an entity as the scene editor shows it next to a member */
export interface SceneEntityLive {
    component: string;
    stateless: boolean;
    attributes: Record<string, { read: boolean; write: boolean; min?: number; max?: number; step?: number; unit?: string; options?: string[] }>;
    state: Record<string, unknown>;
    snapshot: Record<string, unknown>;
    available: boolean | null;
}
export interface SceneActionResult { ok: boolean; reason?: string; mode?: string; sent?: number; skipped?: number; problems?: string[] }

/** An error from the scenes API; `confirm` names the locks and alarm panels a save needs confirmed for. */
export class SceneConfirmError extends Error {
    confirm: string[];
    constructor(message: string, confirm: string[]) {
        super(message);
        this.confirm = confirm;
    }
}
async function sceneRequest<T>(method: string, path: string, body?: unknown): Promise<T> {
    const res = await fetch(path, { method, headers: headers(), body: body !== undefined ? JSON.stringify(body) : undefined });
    if (res.status === 401) {
        if (_onUnauthorized) _onUnauthorized();
        throw new Error('Unauthorized');
    }
    const data = await res.json().catch(() => ({ error: res.statusText }));
    if (res.status === 409 && Array.isArray(data.confirm)) throw new SceneConfirmError(data.error, data.confirm);
    if (!res.ok) throw new Error(data.error ?? data.reason ?? res.statusText);
    return data as T;
}

export function getScenes(): Promise<{ available: boolean; reason?: string; scenes: SceneListItem[]; groups: SceneGroup[] }> {
    return request('GET', '/she/scenes');
}
export function getScene(id: string): Promise<{ doc: SceneDoc; state: SceneState; members: Record<string, SceneEntityLive | null> }> {
    return request('GET', `/she/scenes/${encodeURIComponent(id)}`);
}
export function saveScene(id: string, doc: SceneDoc, confirmSensitive = false): Promise<SceneDoc> {
    return sceneRequest('PUT', `/she/scenes/${encodeURIComponent(id)}`, { doc, confirmSensitive });
}
export function deleteScene(id: string): Promise<{ ok: boolean }> {
    return request('DELETE', `/she/scenes/${encodeURIComponent(id)}`);
}
export function sceneAction(id: string, action: 'recall' | 'deactivate' | 'toggle', force = false): Promise<SceneActionResult> {
    return sceneRequest('POST', `/she/scenes/${encodeURIComponent(id)}/${action}`, action === 'recall' ? { force } : {});
}
export function sceneEntities(ids: string[]): Promise<Record<string, SceneEntityLive | null>> {
    return request('POST', '/she/scenes/entities', { ids });
}
export function saveSceneGroup(id: string, doc: SceneGroupDoc): Promise<SceneGroupDoc> {
    return request('PUT', `/she/scenes/groups/${encodeURIComponent(id)}`, { doc });
}
export function deleteSceneGroup(id: string): Promise<{ ok: boolean }> {
    return request('DELETE', `/she/scenes/groups/${encodeURIComponent(id)}`);
}
export function setSceneGroup(id: string, scene: string): Promise<SceneActionResult> {
    return sceneRequest('POST', `/she/scenes/groups/${encodeURIComponent(id)}/set`, { scene });
}

// ---- Secrets (A5): write-only, values never come back ----

export interface SecretField {
    name: string;
    changed: number;
    /** write-only field: the value never comes back; plain fields carry `value` */
    secret: boolean;
    value?: string;
}
export interface SecretGroup {
    name: string;
    changed: number;
    fields: SecretField[];
}
export interface SecretsOverview {
    status: 'empty' | 'ok' | 'locked' | 'error';
    error: string | null;
    keySource: 'env' | 'file' | null;
    file: string;
    keyFile: string;
    groups: SecretGroup[];
}
export function listSecrets(): Promise<SecretsOverview> {
    return request('GET', '/she/secrets');
}
export function putSecret(group: string, field: string, value: string, secret = true): Promise<{ ok: boolean; changed: number; secret: boolean }> {
    return request('PUT', `/she/secrets/${encodeURIComponent(group)}/${encodeURIComponent(field)}`, { value, secret });
}
/** Mark a plain field secret — one-way. */
export function markSecret(group: string, field: string): Promise<{ ok: boolean }> {
    return request('POST', `/she/secrets/${encodeURIComponent(group)}/${encodeURIComponent(field)}/secret`);
}
export function deleteSecret(group: string, field?: string): Promise<{ ok: boolean }> {
    return request('DELETE', `/she/secrets/${encodeURIComponent(group)}` + (field ? `/${encodeURIComponent(field)}` : ''));
}

export function restartDaemon(): Promise<{ ok: boolean }> {
    return request('POST', '/she/restart');
}

export function updateDaemon(): Promise<{ ok: boolean; version?: string; via?: 'helper' }> {
    return request('POST', '/she/update');
}

export interface UpdateCheck {
    latestVersion: string | null;
    updateChannel: 'stable' | 'beta';
    latestPrerelease?: boolean;
    latestStable?: string;
    latestBeta?: string;
    updateError?: string;
    updateSource?: 'github' | 'npm';
    updateFailed?: boolean;
}
export function checkForUpdate(): Promise<UpdateCheck> {
    return request('POST', '/she/check-update');
}

export function gitRemotes(): Promise<GitRemote[]> {
    return request('GET', '/she/git/remotes');
}

/** the daemon's answer to a commit: the message it used and whether the AI or the default wrote it */
export interface GitCommitResult {
    ok: boolean;
    message: string;
    source: 'ai' | 'default';
}

/** `ai: true` lets the configured AI write the message from the staged diff; `message` is the fallback */
export function commitFile(filePath: string, message: string, ai = false): Promise<GitCommitResult> {
    return request('POST', '/she/git/commit', { path: filePath, message, ai });
}

export function commitFiles(files: string[], message: string, ai = false): Promise<GitCommitResult> {
    return request('POST', '/she/git/commit', { files, message, ai });
}

/** Stage the entire script directory and commit. */
export function commitAll(message: string, ai = false): Promise<GitCommitResult> {
    return request('POST', '/she/git/commit', { message, ai });
}

export interface GitCommitMessage {
    message: string;
    source: 'ai';
    model: string;
    /** the diff was cut before it went to the model */
    truncated: boolean;
}

/** thrown by generateCommitMessage: `code` says why, `fallback` is the default message the daemon suggests */
export class CommitMessageError extends Error {
    code: string;
    fallback?: string;
    constructor(message: string, code: string, fallback?: string) {
        super(message);
        this.code = code;
        this.fallback = fallback;
    }
}

/**
 * Ask the configured AI for a commit message for the given files (all uncommitted changes when empty).
 * Stages them like a commit would; nothing is committed.
 */
export async function generateCommitMessage(files: string[] = []): Promise<GitCommitMessage> {
    const res = await fetch('/she/git/commit-message', { method: 'POST', headers: headers(), body: JSON.stringify(files.length ? { files } : {}) });
    if (res.status === 401) {
        if (_onUnauthorized) _onUnauthorized();
        throw new CommitMessageError('Unauthorized', 'unauthorized');
    }
    const body = await res.json().catch(() => ({}));
    if (!res.ok) throw new CommitMessageError(body.error ?? res.statusText, body.code ?? String(res.status), body.fallback);
    return body as GitCommitMessage;
}

export function gitPush(remote?: string): Promise<{ ok: boolean; stdout: string; stderr: string }> {
    return request('POST', '/she/git/push', { remote });
}

export interface GitCommit {
    hash: string;
    subject: string;
    author: string;
    date: string;
}

export function getGitLog(filePath: string, limit: number): Promise<GitCommit[]> {
    return request('GET', `/she/git/log?path=${encodeURIComponent(filePath)}&limit=${limit}`);
}

export function getGitFileAtCommit(hash: string, filePath: string): Promise<{ content: string | null; binary: boolean }> {
    return request('GET', `/she/git/show?hash=${encodeURIComponent(hash)}&path=${encodeURIComponent(filePath)}`);
}

// ---- Config API ----

export function getConfig(): Promise<Record<string, unknown>> {
    return request('GET', '/she/config');
}

export function putConfig(cfg: Record<string, unknown>): Promise<{ ok: boolean; restartRequired: boolean }> {
    return request('PUT', '/she/config', cfg);
}

/**
 * Write one branch of the config (`broker.ssh`, `services.hosts`, …) without touching the rest.
 * Pages that edit a subtree must use this: sending the whole document back would carry the
 * snapshot the page loaded on mount and revert whatever another page saved in the meantime.
 * Omit `value` to delete the key.
 */
export function patchConfig(path: string, value?: unknown): Promise<{ ok: boolean; restartRequired: boolean }> {
    return request('PATCH', '/she/config', value === undefined ? { path } : { path, value });
}

// ---- sheDB API ----

export interface ViewDefinition {
    filter?: string;
    map: string;
    reduce?: string;
    mqttpub?: boolean;
    retain?: boolean;
    description?: string;
    /** 'home': one of she's standard views — read-only, only mqttpub and retain can be changed */
    system?: string;
    version?: number;
}

export interface ViewResult {
    _id: string;
    _rev: number;
    /** an array, or an object (she's standard views group by key) */
    result?: unknown;
    length?: number;
    error?: string;
}

/** Encode a sheDB document/view ID for use in a URL path. Slashes are preserved as path separators. */
function encodeDbId(id: string): string {
    return id.split('/').map(encodeURIComponent).join('/');
}

export function listDocs(): Promise<string[]> {
    return request('GET', '/she/db/docs');
}

export function getDoc(id: string): Promise<Record<string, unknown>> {
    return request('GET', `/she/db/docs/${encodeDbId(id)}`);
}

export function putDoc(id: string, doc: Record<string, unknown>): Promise<{ ok: boolean }> {
    return request('PUT', `/she/db/docs/${encodeDbId(id)}`, doc);
}

export function patchDoc(id: string, partial: Record<string, unknown>): Promise<{ ok: boolean }> {
    return request('PATCH', `/she/db/docs/${encodeDbId(id)}`, partial);
}

export function deleteDoc(id: string): Promise<{ ok: boolean }> {
    return request('DELETE', `/she/db/docs/${encodeDbId(id)}`);
}

export function listViews(): Promise<string[]> {
    return request('GET', '/she/db/views');
}

export function getView(id: string): Promise<ViewDefinition> {
    return request('GET', `/she/db/views/${encodeDbId(id)}`);
}

export function putView(id: string, view: ViewDefinition): Promise<{ ok: boolean }> {
    return request('PUT', `/she/db/views/${encodeDbId(id)}`, view);
}

export function deleteView(id: string): Promise<{ ok: boolean }> {
    return request('DELETE', `/she/db/views/${encodeDbId(id)}`);
}

// ---- Deps API ----

export interface DepEntry {
    name: string;
    version: string; // specifier from package.json (e.g. "^1.0.0")
    installedVersion?: string; // actual version in node_modules
    url?: string;
}

export interface DepOutdatedEntry {
    current: string;
    latest: string;
}

export interface NpmSearchResult {
    name: string;
    version: string;
    description: string;
    url?: string;
    author?: string;
    date?: string;
}

export function listDeps(): Promise<DepEntry[]> {
    return request('GET', '/she/deps');
}

export function searchNpm(q: string): Promise<NpmSearchResult[]> {
    return request('GET', `/she/deps/search?q=${encodeURIComponent(q)}`);
}

export function installDep(name: string, version?: string): Promise<{ ok: boolean; stdout: string; stderr: string }> {
    return request('POST', '/she/deps/install', { name, version: version ?? null });
}

export function removeDep(name: string): Promise<{ ok: boolean; stdout: string; stderr: string }> {
    return request('POST', '/she/deps/remove', { name });
}

export function updateDep(name: string): Promise<{ ok: boolean; stdout: string; stderr: string }> {
    return request('POST', '/she/deps/update', { name });
}

export function getOutdatedDeps(): Promise<Record<string, DepOutdatedEntry>> {
    return request('GET', '/she/deps/outdated');
}

export function checkOutdatedDeps(): Promise<Record<string, DepOutdatedEntry>> {
    return request('POST', '/she/deps/check-outdated');
}

// ---- AI Conversations API ----

export interface AiConversation {
    id: string;
    title: string;
    updatedAt: number;
    messages: AiMessage[];
}

export function listConversations(): Promise<AiConversation[]> {
    return request('GET', '/she/ai/conversations');
}

export function getConversation(id: string): Promise<AiConversation> {
    return request('GET', `/she/ai/conversations/${encodeURIComponent(id)}`);
}

export function saveConversation(id: string, title: string, messages: AiMessage[]): Promise<{ ok: boolean }> {
    return request('PUT', `/she/ai/conversations/${encodeURIComponent(id)}`, { title, messages });
}

export function deleteConversation(id: string): Promise<{ ok: boolean }> {
    return request('DELETE', `/she/ai/conversations/${encodeURIComponent(id)}`);
}

export function getViewResult(id: string): Promise<ViewResult> {
    return request('GET', `/she/db/views/${encodeDbId(id)}/result`);
}

// ---- Matter API ----

export interface MatterDevice {
    nodeId: string;
    online: boolean;
    name?: string | null;
    /** fabric_lost: the device answers with NoSharedTrustRoots — it does not carry she's fabric any more */
    state?: 'online' | 'offline' | 'fabric_lost';
    fabricLostSince?: number | null;
}

export interface MatterCluster {
    name: string;
    attrs: Record<string, unknown>;
}

export interface MatterEndpoint {
    endpointId: number;
    clusters: MatterCluster[];
    name?: string | null;
}

export interface MatterNodeDetail {
    nodeId: string;
    name?: string | null;
    subtitle?: string | null;
    endpoints: MatterEndpoint[];
}

export function listMatterDevices(): Promise<MatterDevice[]> {
    return request('GET', '/she/matter/devices');
}

export function getMatterDevice(nodeId: string): Promise<MatterNodeDetail> {
    return request('GET', `/she/matter/devices/${nodeId}`);
}

export function commissionMatter(opts: ({ passcode: number; discriminator?: number } | { pairingCode: string }) & { discoveryAddress?: string }): Promise<{ nodeId: string }> {
    return request('POST', '/she/matter/commission', opts);
}

export function unpairMatter(nodeId: string): Promise<{ ok: boolean }> {
    return request('DELETE', `/she/matter/devices/${nodeId}`);
}

/** Remove the node locally without decommissioning it (unreachable, or she's fabric lost). */
export function forgetMatter(nodeId: string): Promise<{ ok: boolean }> {
    return request('POST', `/she/matter/devices/${nodeId}/forget`);
}

export function renameMatterDevice(nodeId: string, name: string): Promise<{ ok: boolean }> {
    return request('POST', `/she/matter/devices/${nodeId}/rename`, { name });
}

export interface MatterDclVendor { vendorId: number; vendorName: string | null; companyLegalName: string | null; companyPreferredName: string | null; vendorLandingPageUrl: string | null }
export interface MatterDclProduct { productName: string | null; productLabel: string | null; partNumber: string | null; deviceTypeId: number | null; productUrl: string | null; userManualUrl: string | null; supportUrl: string | null; commissioningFallbackUrl: string | null }
export interface MatterDeviceInfo {
    vendorId: number | null;
    productId: number | null;
    vendor: MatterDclVendor | null;
    vendorName: string | null;
    product: MatterDclProduct | null;
    productStatus: string;
    fetchedAt: number | null;
    offline: boolean;
    live: boolean;
    reported: { vendorName: string | null; productName: string | null; productLabel: string | null; productUrl: string | null; partNumber: string | null; softwareVersion: number | null; softwareVersionString: string | null; hardwareVersionString: string | null; serialNumber: string | null };
}

export function getMatterDeviceInfo(nodeId: string): Promise<MatterDeviceInfo> {
    return request('GET', `/she/matter/devices/${nodeId}/dcl`);
}

// ---- Thread (M15) ----

export interface ThreadBorderRouter {
    extAddress: string;
    extPanId: string | null;
    networkName: string | null;
    vendorName: string | null;
    modelName: string | null;
    hostname: string | null;
    addresses: string[];
    meshcopPort: number | null;
    trelPort: number | null;
    threadVersion: string | null;
    swVersion: string | null;
    borderAgentId: string | null;
    partitionId: string | null;
    activeTimestamp: string | null;
    domainName: string | null;
    state: { connectionMode: string; interfaceStatus: string; availability: string; bbrActive: boolean; bbrPrimary: boolean; role: string; epskcSupported: boolean; threadActive: boolean } | null;
    sources: string[];
    lastSeen: number | null;
    rest: { manageable: boolean; port: number | null; baseUrl: string | null; diagnosticsApi: string | null; node: { state: string | null; role: string | null; rloc16: number | null; rlocAddress: string | null; numOfRouter: number | null; networkName: string | null; extAddress: string | null; extPanId: string | null; leaderData: { partitionId: number; weighting: number; dataVersion: number; stableDataVersion: number; leaderRouterId: number } | null } | null; probedAt: number; error: string | null } | null;
}
export interface ThreadNetwork { extPanId: string; networkName: string | null; borderRouters: ThreadBorderRouter[]; partitions: string[]; routerCount: number; datasetKnown: boolean }
export interface ThreadNetworks { running: boolean; networks: ThreadNetwork[]; unknown: ThreadBorderRouter[] }

export function getThreadNetworks(): Promise<ThreadNetworks> {
    return request('GET', '/she/matter/thread/networks');
}
export function refreshThreadNetworks(): Promise<ThreadNetworks> {
    return request('POST', '/she/matter/thread/refresh');
}
export function probeThreadRouter(ext: string): Promise<ThreadBorderRouter> {
    return request('POST', `/she/matter/thread/routers/${ext}/probe`);
}

export interface ThreadDataset {
    extPanId: string;
    networkName: string | null;
    channel: number | null;
    panId: number | null;
    meshLocalPrefix: string | null;
    activeTimestamp: string | null;
    channelMask: string | null;
    securityPolicy: Record<string, unknown> | null;
    hasNetworkKey: boolean;
    hasPskc: boolean;
    source: string | null;
    note: string | null;
    added: number | null;
    meshcop: boolean;
    /** the border router chosen for the MeshCoP queries; null = automatic (one that is not Apple's) */
    meshcopRouter: { extAddress: string; name: string | null } | null;
    /** the border router a query would go through now, or the reason there would be none */
    meshcopSelection?: { mode: 'automatic' | 'chosen'; router: { extAddress: string; name: string } | null; reason: string | null } | null;
}
export interface ThreadDatasets { available: boolean; error: string | null; datasets: ThreadDataset[] }

export function getThreadDatasets(): Promise<ThreadDatasets> {
    return request('GET', '/she/matter/thread/datasets');
}
export function addThreadDataset(tlv: string, source = 'pasted', note = ''): Promise<ThreadDataset> {
    return request('POST', '/she/matter/thread/datasets', { tlv, source, note });
}
export function setThreadDatasetMeshcop(extPanId: string, meshcop: boolean): Promise<ThreadDataset> {
    return request('PUT', `/she/matter/thread/datasets/${extPanId}`, { meshcop });
}
/** Choose the border router the network's MeshCoP queries go through (its extended address), or null for automatic. */
export function setThreadDatasetMeshcopRouter(extPanId: string, extAddress: string | null): Promise<ThreadDataset> {
    return request('PUT', `/she/matter/thread/datasets/${extPanId}`, { meshcopRouter: extAddress });
}
export function removeThreadDataset(extPanId: string): Promise<{ ok: boolean }> {
    return request('DELETE', `/she/matter/thread/datasets/${extPanId}`);
}
export function revealThreadDataset(extPanId: string): Promise<{ extPanId: string; tlv: string }> {
    return request('POST', `/she/matter/thread/datasets/${extPanId}/reveal`);
}
export function importThreadDatasetFromRouter(ext: string): Promise<ThreadDataset> {
    return request('POST', `/she/matter/thread/routers/${ext}/import-dataset`);
}

export interface ThreadAlert { key: string; kind: string; subject: string; message: string; since: number; network?: string | null; transient?: boolean; event?: 'raised' | 'cleared'; at?: number }
export interface ThreadHealth { val: 'ok' | 'warning'; active: ThreadAlert[]; history: ThreadAlert[]; checkedAt: number | null; topic: string | null }

export function getThreadHealth(): Promise<ThreadHealth> {
    return request('GET', '/she/matter/thread/health');
}
export function checkThreadHealth(): Promise<ThreadHealth> {
    return request('POST', '/she/matter/thread/health/check');
}
export function clearThreadHealthHistory(): Promise<ThreadHealth> {
    return request('DELETE', '/she/matter/thread/health/history');
}

export interface MeshNode {
    id: string;
    kind: 'thread' | 'border-router' | 'external' | 'meshcop';
    nodeId?: string;
    name: string;
    online: boolean;
    role?: string | null;
    roleCode?: number | null;
    rloc16?: number | null;
    extAddress?: string | null;
    channel?: number | null;
    partitionId?: number | string | null;
    networkName?: string | null;
    extPanId?: string | null;
    /** the network key the graph groups by: the extended PAN ID, else `name:<network name>` */
    network?: string;
    /** the device's Thread IPv6 addresses (devices in she's fabric) */
    ipv6?: string[];
    /** a border router's LAN addresses and host name, from its mDNS announcement */
    addresses?: string[];
    hostname?: string | null;
    neighbours?: number;
    routes?: number;
    readAt?: number | null;
    rssi?: number | null;
    bssid?: string | null;
    quality?: string;
    borderRouter?: { vendorName: string | null; modelName: string | null; networkName: string | null };
    explanation?: string;
}
export interface MeshLink {
    kind: 'neighbour' | 'binding';
    source: string;
    target: string;
    lqi?: number;
    lqiBack?: number | null;
    rssi?: number | null;
    isChild?: boolean;
    bidirectional?: boolean;
    quality?: string;
    clusters?: (string | number | null)[];
    label?: string;
    key?: string;
}
export interface MeshNetwork { key: string; extPanId: string | null; networkName: string | null; partitions: string[]; channel: number | null; nodes: number; borderRouters: number }
export interface ThreadMesh {
    nodes: MeshNode[];
    links: MeshLink[];
    networks: MeshNetwork[];
    /** devices in she's fabric that are not on Thread (Wi-Fi, Ethernet, no diagnostics): not drawn */
    hidden?: { wifi: number; other: number };
    lastRefresh: number | null;
    nodeCount: number;
}

export function getThreadMesh(): Promise<ThreadMesh> {
    return request('GET', '/she/matter/thread/mesh');
}
export function refreshThreadMesh(nodeId?: string): Promise<ThreadMesh> {
    return request('POST', nodeId ? `/she/matter/thread/mesh/refresh/${nodeId}` : '/she/matter/thread/mesh/refresh');
}

// ---- Matter MQTT bridge (M19) ----

export interface MatterBridgeTemplates { connected: string; attribute: string; event: string; online: string; set: string; get: string }
export interface MatterBridgeDevice { nodeId: string; deviceName: string | null; online: boolean; name: string; publish: boolean; assigned: boolean; gone?: boolean; announced?: number }
/** Home Assistant discovery of the bridged devices: a switch of its own, effective while the bridge is on */
export interface MatterBridgeDiscovery { enabled: boolean; prefix: string; active: boolean; announced: number }
export interface MatterBridgeSettings {
    enabled: boolean;
    format: 'plain' | 'basic' | 'extended';
    templates: MatterBridgeTemplates;
    defaults: MatterBridgeTemplates;
    placeholders: string[];
    formats: string[];
    devices: MatterBridgeDevice[];
    discovery: MatterBridgeDiscovery;
    status: { started: boolean; connected: boolean; published: number };
}

export function getMatterBridge(): Promise<MatterBridgeSettings> {
    return request('GET', '/she/matter/bridge');
}
export function updateMatterBridge(patch: { enabled?: boolean; format?: string; templates?: Partial<MatterBridgeTemplates>; discovery?: boolean }): Promise<MatterBridgeSettings> {
    return request('PUT', '/she/matter/bridge', patch);
}
export function setMatterBridgeDevice(nodeId: string, patch: { name?: string; publish?: boolean }): Promise<MatterBridgeSettings> {
    return request('PUT', `/she/matter/bridge/devices/${nodeId}`, patch);
}

// ---- Matter groups (M23) ----

export interface MatterGroupMember {
    nodeId: string;
    endpointId: number;
    name: string | null;
    endpointName: string | null;
    online: boolean;
    paired: boolean;
    clusters: number[];
    clusterNames: string[];
    status: 'ok' | 'pending' | 'error';
    error: string | null;
    state: { onOff: boolean | null; level: number | null };
}
export interface MatterGroupKeySet { id: number; name: string; shared: boolean; created: number | null }
export interface MatterGroup {
    id: number;
    name: string;
    keySetId: number;
    keySet: MatterGroupKeySet | null;
    members: MatterGroupMember[];
    state: { on: 'all' | 'some' | 'none' | null; onCount: number; memberCount: number; level: number | null };
    created: number | null;
}
export interface MatterGroups { available: boolean; error: string | null; groups: MatterGroup[]; keySets: MatterGroupKeySet[]; sharedKeySetId?: number }

export function listMatterGroups(): Promise<MatterGroups> {
    return request('GET', '/she/matter/groups');
}
export function createMatterGroup(name: string, keySet: 'shared' | 'own' = 'shared'): Promise<MatterGroup> {
    return request('POST', '/she/matter/groups', { name, keySet });
}
export function renameMatterGroup(id: number, name: string): Promise<MatterGroup> {
    return request('PATCH', `/she/matter/groups/${id}`, { name });
}
export function deleteMatterGroup(id: number): Promise<{ ok: boolean; problems: string[] }> {
    return request('DELETE', `/she/matter/groups/${id}`);
}
export function addMatterGroupMember(id: number, nodeId: string, endpointId: number, clusters?: (string | number)[]): Promise<MatterGroup> {
    return request('POST', `/she/matter/groups/${id}/members`, { nodeId, endpointId, clusters });
}
export function removeMatterGroupMember(id: number, nodeId: string, endpointId: number): Promise<{ ok: boolean; problems: string[]; group: MatterGroup }> {
    return request('DELETE', `/she/matter/groups/${id}/members/${nodeId}/${endpointId}`);
}
export function sendMatterGroupCommand(id: number, clusterName: string, command: string, args?: Record<string, unknown>): Promise<{ ok: boolean }> {
    return request('POST', `/she/matter/groups/${id}/command`, { clusterName, command, args });
}

// ---- Matter device health (M21) ----

export interface MatterBattery { percent: number | null; level: string | null; state: string | null; voltageMv: number | null; ts: number | null }
export interface MatterHealthAlert { key: string; kind: 'low_battery' | 'offline' | 'fabric_lost'; nodeId: string; name: string; message: string; since: number }
export interface MatterNodeHealth {
    nodeId: string;
    name?: string | null;
    lastSeen: number | null;
    online: boolean | null;
    since: number | null;
    battery: MatterBattery | null;
    /** when the device first answered with NoSharedTrustRoots; null while it carries she's fabric */
    fabricLost: number | null;
    offlineNow: number;
    offlineCount7d: number;
    offlineMs7d: number;
    lastOffline: { from: number; to: number; ms: number } | null;
    roles: { role: number; ts: number }[];
    alerts: MatterHealthAlert[];
}
export interface MatterHealth { val: 'ok' | 'warning'; nodes: MatterNodeHealth[]; alerts: MatterHealthAlert[]; topic: string | null; thresholds: { offlineAlertMs: number; lowBatteryPercent: number } }

export function getMatterHealth(): Promise<MatterHealth> {
    return request('GET', '/she/matter/health');
}
export function checkMatterHealth(): Promise<MatterHealth> {
    return request('POST', '/she/matter/health/check');
}

// ---- Matter firmware updates (M22) ----

export interface MatterUpdateInfo { softwareVersion: number; softwareVersionString: string; releaseNotesUrl: string | null; vendorId: number; productId: number; source: string | null }
export interface MatterNodeUpdate {
    nodeId: string;
    name: string | null;
    online: boolean;
    vendorId: number | null;
    productId: number | null;
    softwareVersion: number | null;
    softwareVersionString: string | null;
    hasRequestor: boolean;
    available: MatterUpdateInfo | null;
    checkedAt: number | null;
    updateState: number | null;
    updateStateName: string | null;
    updateStateProgress: number | null;
    pending: { status: string; targetSoftwareVersion: number; bdxTransferredBytes: number | null; bdxDataLength: number | null } | null;
    outcome: 'done' | 'failed' | null;
}
export interface MatterUpdates { available: boolean; nodes: MatterNodeUpdate[] }

export function listMatterUpdates(): Promise<MatterUpdates> {
    return request('GET', '/she/matter/updates');
}
export function checkMatterUpdates(nodeId?: string): Promise<MatterUpdates> {
    return request('POST', nodeId ? `/she/matter/devices/${nodeId}/update/check` : '/she/matter/updates/check');
}
export function startMatterUpdate(nodeId: string, softwareVersion?: number): Promise<{ ok: boolean; targetSoftwareVersion: number }> {
    return request('POST', `/she/matter/devices/${nodeId}/update`, { softwareVersion });
}
export function cancelMatterUpdate(nodeId: string): Promise<{ ok: boolean }> {
    return request('DELETE', `/she/matter/devices/${nodeId}/update`);
}

// ---- Matter multi-admin (M20) ----

export interface MatterFabric { fabricIndex: number | null; fabricId: string | null; nodeId: string | null; vendorId: number | null; vendorName: string | null; label: string; own: boolean; name: string }
export interface MatterWindowCodes { passcode: number; discriminator: number; qrCode: string; manualCode: string; openedAt: number; expiresAt: number; timeoutSeconds: number }
export interface MatterFabrics {
    nodeId: string;
    fresh: boolean;
    fabrics: MatterFabric[];
    supportedFabrics: number | null;
    commissionedFabrics: number | null;
    window: { status: number | null; adminFabricIndex: number | null; adminVendorId: number | null; codes: MatterWindowCodes | null };
}

export function getMatterFabrics(nodeId: string): Promise<MatterFabrics> {
    return request('GET', `/she/matter/devices/${nodeId}/fabrics`);
}
export function openMatterCommissioningWindow(nodeId: string, timeoutSeconds?: number): Promise<MatterWindowCodes> {
    return request('POST', `/she/matter/devices/${nodeId}/commissioning-window`, { timeoutSeconds });
}
export function closeMatterCommissioningWindow(nodeId: string): Promise<{ ok: boolean }> {
    return request('DELETE', `/she/matter/devices/${nodeId}/commissioning-window`);
}
export function removeMatterFabric(nodeId: string, fabricIndex: number): Promise<{ ok: boolean; fabricIndex: number }> {
    return request('DELETE', `/she/matter/devices/${nodeId}/fabrics/${fabricIndex}`);
}

// ---- Matter bindings (M13/M14) ----

export interface MatterBinding {
    sourceNodeId: string;
    sourceName: string | null;
    sourceEndpointId: number;
    sourceEndpointName: string | null;
    own: boolean;
    fabricIndex?: number;
    node: string | null;
    group: number | null;
    endpoint: number | null;
    cluster: number | null;
    clusterName: string | null;
    targetName: string | null;
    targetEndpointName: string | null;
}

export interface MatterBindingCluster { name: string; id: number; label: string }

export interface MatterBindingEndpoint {
    nodeId: string;
    nodeName: string | null;
    online: boolean;
    endpointId: number;
    name: string | null;
    deviceTypes: number[];
    clusters: MatterBindingCluster[];
    deviceTypeName?: string | null;
    reason?: string;
}

export interface MatterBindingCandidates {
    sources: MatterBindingEndpoint[];
    targets: MatterBindingEndpoint[];
    notBindable: MatterBindingEndpoint[];
}

export interface MatterBindingSpec {
    source: { nodeId: string; endpointId: number };
    target: { nodeId: string; endpointId: number } | { group: number };
    clusters: (string | number)[];
}

export function listMatterBindings(): Promise<MatterBinding[]> {
    return request('GET', '/she/matter/bindings');
}

export function getMatterBindingCandidates(): Promise<MatterBindingCandidates> {
    return request('GET', '/she/matter/bindings/candidates');
}

export function addMatterBinding(spec: MatterBindingSpec): Promise<{ ok: boolean; clusters: number[]; aclChanged: boolean; bindingsAdded: number[] }> {
    return request('POST', '/she/matter/bindings', spec);
}

export function removeMatterBinding(spec: MatterBindingSpec): Promise<{ ok: boolean; bindingsRemoved: number[]; aclRevoked: boolean; warning: string | null }> {
    return request('DELETE', '/she/matter/bindings', spec);
}

export function sendMatterCommand(
    nodeId: string,
    endpointId: number,
    clusterName: string,
    command: string,
    args?: Record<string, unknown>,
): Promise<{ ok: boolean; result: unknown }> {
    return request('POST', `/she/matter/devices/${nodeId}/command`, { endpointId, clusterName, command, args });
}

// ---- MQTT API ----

export interface MqttEntry {
    topic: string;
    val: unknown;
    ts: number;
}

/** the topics of the primary broker, or of an additional broker named by `broker` */
export function fetchMqttState(broker?: string | null): Promise<MqttEntry[]> {
    return request('GET', '/she/mqtt/state' + (broker ? '?broker=' + encodeURIComponent(broker) : ''));
}

export function publishMqtt(topic: string, payload: string, retain = false, qos: 0 | 1 | 2 = 0, broker?: string | null): Promise<{ ok: boolean }> {
    return request('POST', '/she/mqtt/publish', broker ? { topic, payload, retain, qos, broker } : { topic, payload, retain, qos });
}

// ---- Home Assistant discovery (M10) ----

export interface HaEntity {
    component: string;
    objectId: string;
    name: string;
    uniqueId: string | null;
    configTopic: string;
    ts: number;
    topics: string[];
}

export interface HaDevice {
    id: string;
    name: string | null;
    manufacturer: string | null;
    model: string | null;
    identifiers: string[];
    entities: HaEntity[];
    configTopics: string[];
    refTopics: string[];
    statePrefixes: string[];
    stateTopics: string[];
    orphaned: boolean;
    duplicate: boolean;
    lastSeen: number | null;
    configTs: number | null;
}

export interface HaDiscoveryResult {
    prefix: string;
    devices: HaDevice[];
    entityCount: number;
}

export function fetchHaDiscovery(prefix?: string): Promise<HaDiscoveryResult> {
    const q = prefix ? `?prefix=${encodeURIComponent(prefix)}` : '';
    return request('GET', `/she/mqtt/ha-discovery${q}`);
}

export function clearHaDiscoveryTopics(topics: string[]): Promise<{ ok: boolean; cleared: number; errors: { topic: string; error: string }[] }> {
    return request('DELETE', '/she/mqtt/ha-discovery', { topics });
}

// ---- AI Assistant API ----

export interface AiMessage {
    role: 'user' | 'assistant';
    content: string;
    toolEvents?: AiToolEvent[];
    /** what the answer cost (assistant messages; kept with the conversation) */
    usage?: AiUsageEvent;
}

/** the token counts of an answer: input outside the cache, output, cache reads and writes; cost where the provider reports it */
export interface AiUsage {
    prompt_tokens: number;
    completion_tokens: number;
    cache_read_tokens?: number;
    cache_write_tokens?: number;
    cost?: number;
}

/** sent after an answer: its usage summed over its requests, the cost (approx: from a price list), how full the last request's context was */
export interface AiUsageEvent {
    usage: AiUsage;
    model?: string;
    cost?: number;
    approx?: boolean;
    context?: number;
    contextWindow?: number;
}

export interface AiToolEvent {
    type: 'tool_call' | 'tool_result' | 'draft' | 'publish_request' | 'publish_decided' | 'analysis';
    name: string;
    args?: Record<string, unknown>;
    content?: string;
    /** draft (I16): the proposed script */
    id?: string;
    path?: string;
    note?: string;
    isNew?: boolean;
    diff?: string;
    added?: number;
    removed?: number;
    status?: 'open' | 'applied' | 'discarded';
    /** the draft was applied without a click (the chat's auto-approval) */
    auto?: boolean;
    /** publish_request (I20): what the model wants to publish */
    topic?: string;
    payload?: string;
    retain?: boolean;
    decided?: 'published' | 'skipped' | 'timeout';
    /** analysis (I42): the model's one-line description, the code it ran, its JSON result or error, the console lines */
    description?: string;
    code?: string;
    result?: string | null;
    error?: string | null;
    logs?: string[];
    ms?: number;
}

export interface AiContext {
    /** publishing (I20): off, confirm each publish, or allow all for the session */
    publish?: 'off' | 'confirm' | 'all';
    apiref: boolean;
    mqtt?: boolean;
    shedb?: boolean;
    matter?: boolean;
    sampleDocs?: boolean;
    tools?: boolean;
}

export interface AiCurrentScript {
    path: string;
    content: string;
}

export interface AiCurrentView {
    id: string;
    filter: string;
    map: string;
    reduce: string;
}

export interface AiExtraFile {
    name: string;
    content: string;
}

export interface AiChatRequest {
    messages: AiMessage[];
    currentScript?: AiCurrentScript | null;
    currentView?: AiCurrentView | null;
    context: AiContext;
    modelOverride?: string;
    /** the id of a configured provider entry (I14); the config's default without it */
    providerOverride?: string;
    extraFiles?: AiExtraFile[];
}

export interface AiChatResponse {
    message: string;
    usage?: AiUsage;
    cost?: number;
    approx?: boolean;
    context?: number;
    contextWindow?: number;
}

export interface AiProviderEntry {
    id: string;
    label: string;
    provider: string;
    model: string;
    baseUrl: string;
}

export interface AiConfig {
    configured: boolean;
    provider: string;
    model: string;
    baseUrl: string;
    /** the configured entries without their keys, and the default one (I14) */
    default?: string;
    providers?: AiProviderEntry[];
}

export interface OllamaModelDetails {
    family?: string;
    families?: string[];
    format?: string;
    parameter_size?: string;
    quantization_level?: string;
}

export interface OllamaRunningModel {
    name: string;
    size: number;
    size_vram: number;
    expires_at: string;
}

export interface OllamaModelInfo {
    version: string | null;
    details: OllamaModelDetails | null;
    running: OllamaRunningModel[] | null;
    contextLength: number | null;
}

export interface AiNote {
    id: string;
    text: string;
    createdAt: number;
    updatedAt?: number;
    source: 'user' | 'model';
}

export function decideAiPublish(id: string, ok: boolean): Promise<{ ok: boolean }> {
    return request('POST', `/she/ai/publish/${encodeURIComponent(id)}`, { ok });
}
export function getAiDraft(id: string): Promise<{ id: string; path: string; content: string; base: string | null; note: string; status: string }> {
    return request('GET', `/she/ai/drafts/${encodeURIComponent(id)}`);
}
export function setAiDraftStatus(id: string, status: 'applied' | 'discarded' | 'open'): Promise<{ ok: boolean }> {
    return request('POST', `/she/ai/drafts/${encodeURIComponent(id)}/status`, { status });
}

export function getAiMemory(): Promise<{ notes: AiNote[]; max: number; maxChars: number }> {
    return request('GET', '/she/ai/memory');
}
export function addAiNote(text: string): Promise<{ note: AiNote; duplicate?: boolean }> {
    return request('POST', '/she/ai/memory', { text });
}
export function updateAiNote(id: string, text: string): Promise<{ note: AiNote }> {
    return request('PUT', `/she/ai/memory/${encodeURIComponent(id)}`, { text });
}
export function deleteAiNote(id: string): Promise<{ ok: boolean }> {
    return request('DELETE', `/she/ai/memory/${encodeURIComponent(id)}`);
}

export function getAiConfig(): Promise<AiConfig> {
    return request('GET', '/she/ai/config');
}

export function getAiModels(providerId?: string): Promise<{ models: string[]; names?: Record<string, string>; error?: string }> {
    return request('GET', '/she/ai/models' + (providerId ? '?provider=' + encodeURIComponent(providerId) : ''));
}

export function getOllamaModelInfo(model: string): Promise<OllamaModelInfo> {
    return request('GET', `/she/ai/model-info?model=${encodeURIComponent(model)}`);
}

export function chatWithAI(body: AiChatRequest): Promise<AiChatResponse> {
    return request('POST', '/she/ai/chat', body);
}

export function getAiPrompt(body: {
    context?: Partial<AiContext>;
    currentScript?: AiCurrentScript | null;
    currentView?: AiCurrentView | null;
    extraFiles?: AiExtraFile[];
}): Promise<{ prompt: string }> {
    return request('POST', '/she/ai/prompt', body);
}

/**
 * Stream a chat response via SSE.
 * onToken is called for each text token; the returned promise resolves when done.
 * Pass an AbortSignal to support cancellation.
 */
export async function streamChatWithAI(body: AiChatRequest, onToken: (token: string) => void, signal?: AbortSignal, onEvent?: (event: AiToolEvent) => void, onUsage?: (usage: AiUsageEvent) => void): Promise<void> {
    const h: Record<string, string> = { 'Content-Type': 'application/json' };

    const res = await fetch('/she/ai/chat/stream', {
        method: 'POST',
        headers: h,
        body: JSON.stringify(body),
        signal,
    });

    if (!res.ok) {
        const err = await res.json().catch(() => ({ error: res.statusText }));
        throw new Error((err as { error?: string }).error ?? res.statusText);
    }

    const reader = res.body!.getReader();
    const decoder = new TextDecoder();
    let buffer = '';

    try {
        while (true) {
            const { done, value } = await reader.read();
            if (done) break;
            buffer += decoder.decode(value, { stream: true });
            const lines = buffer.split('\n');
            buffer = lines.pop() ?? '';

            for (const line of lines) {
                if (!line.startsWith('data: ')) continue;
                const data = line.slice(6).trim();
                if (data === '[DONE]') return;
                try {
                    const json = JSON.parse(data) as { token?: string; error?: string; type?: string; name?: string; args?: Record<string, unknown>; content?: string };
                    // a typed event may carry an "error" of its own (an analysis that failed); only an untyped error ends the stream
                    if (json.error && !json.type) throw new Error(json.error);
                    if (json.type === 'usage') {
                        const { type: _t, ...u } = json as unknown as AiUsageEvent & { type: string };
                        onUsage?.(u);
                        continue;
                    }
                    if (json.type === 'tool_call' || json.type === 'tool_result') {
                        onEvent?.({ type: json.type, name: json.name ?? '', args: json.args, content: json.content });
                        continue;
                    }
                    if (json.type === 'draft' || json.type === 'publish_request' || json.type === 'publish_decided' || json.type === 'analysis') {
                        onEvent?.({ ...(json as object), type: json.type, name: json.type } as AiToolEvent);
                        continue;
                    }
                    if (json.token) onToken(json.token);
                } catch (e) {
                    // re-throw real errors; skip malformed JSON
                    if (e instanceof SyntaxError) continue;
                    throw e;
                }
            }
        }
    } finally {
        reader.releaseLock();
    }
}

// ---- Broker API ----

export interface BrokerDynsecStatus {
    connected: boolean;
    configured: boolean;
    dynsecReady: boolean;
}

export interface BrokerStatus {
    dynsec: BrokerDynsecStatus;
    sys: Record<string, { val: unknown; ts: number }>;
    sshKeyDefault: string;
    sshUserDefault: string;
    sshConfigured: boolean;
    sshHost: string | null;
}

export interface BrokerListenerTls {
    enabled?: boolean; // UI-only flag; not written to mosquitto.conf
    certfile?: string;
    keyfile?: string;
    cafile?: string;
    capath?: string;
    crlfile?: string;
    tls_version?: string;
    require_certificate?: boolean;
    use_identity_as_username?: boolean;
    use_subject_as_username?: boolean;
}

export interface BrokerListener {
    port: number;
    bindAddress?: string;
    protocol?: string;
    mount_point?: string;
    max_connections?: number;
    max_qos?: number;
    tls: BrokerListenerTls;
    allow_anonymous?: boolean;
    password_file?: string;
    acl_file?: string;
}

export interface BrokerConf {
    listeners: BrokerListener[];
    managed: Record<string, string | string[]>;
    passthrough: string[];
    raw?: string;
    checksum: string | null;
    backups: string[];
}

export interface DynsecAcl {
    acltype: string;
    topic: string;
    allow: boolean;
    priority?: number;
}

export interface DynsecRole {
    rolename: string;
    acls?: DynsecAcl[];
}

export interface DynsecUser {
    username: string;
    roles?: { rolename: string }[];
    groups?: { groupname: string }[];
}

export interface DynsecGroup {
    groupname: string;
    roles?: { rolename: string }[];
    clients?: { username: string }[];
}

export function getBrokerStatus(): Promise<BrokerStatus> {
    return request('GET', '/she/broker/status');
}

export interface BrokerLocalCheck {
    mosquittoCtrl: boolean;
    mosquitto: boolean;
}

export function getBrokerLocalCheck(): Promise<BrokerLocalCheck> {
    return request('GET', '/she/broker/local/check');
}

export function getBrokerIpAddresses(): Promise<{ addresses: string[] }> {
    return request('GET', '/she/broker/ip-addresses');
}

export function getBrokerConf(): Promise<BrokerConf> {
    return request('GET', '/she/broker/config');
}

export function getBrokerLogs(limit = 500): Promise<{ level: string; msg: string; ts: number }[]> {
    return request('GET', `/she/broker/logs?limit=${limit}`);
}

export function putBrokerConf(conf: Pick<BrokerConf, 'listeners' | 'managed' | 'passthrough'> & { checksum?: string | null }): Promise<{ ok: boolean; backupPath: string | null }> {
    return request('PUT', '/she/broker/config', conf);
}

export function putBrokerConfRaw(content: string, checksum?: string | null): Promise<{ ok: boolean; backupPath: string | null }> {
    return request('PUT', '/she/broker/config/raw', { content, checksum });
}

export function getBrokerBackups(): Promise<{ backups: string[] }> {
    return request('GET', '/she/broker/config/backups');
}

export function restoreBrokerBackup(backup: string): Promise<{ ok: boolean }> {
    return request('POST', '/she/broker/config/restore', { backup });
}

export function brokerReload(): Promise<{ ok: boolean; stdout: string; stderr: string }> {
    return request('POST', '/she/broker/reload');
}

export function brokerRestart(): Promise<{ ok: boolean; stdout: string; stderr: string }> {
    return request('POST', '/she/broker/restart');
}

export function brokerDynsecDeactivate(): Promise<{ ok: boolean }> {
    return request('POST', '/she/broker/wizard/deactivate');
}

export function brokerDynsecReinit(): Promise<{ ok: boolean }> {
    return request('POST', '/she/broker/wizard/reinit');
}

export interface DynsecDiagnosis {
    ok: boolean;
    dynSecPath: string;
    adminUsername?: string;
    adminClientExists?: boolean;
    adminRoles?: string[];
    hasAdminRole?: boolean;
    hasControlSendAcl?: boolean;
    clientCount?: number;
    roleCount?: number;
    issues: string[];
    error?: string;
}

export function brokerDynsecDiagnose(): Promise<DynsecDiagnosis> {
    return request('GET', '/she/broker/wizard/diagnose');
}

// passwd file management
export function listPasswdUsers(file: string): Promise<{ users: string[] }> {
    return request('GET', `/she/broker/passwd?file=${encodeURIComponent(file)}`);
}

export function addPasswdUser(file: string, username: string, password: string): Promise<{ ok: boolean }> {
    return request('POST', '/she/broker/passwd', { file, username, password });
}

export function deletePasswdUser(file: string, username: string): Promise<{ ok: boolean }> {
    return request('DELETE', `/she/broker/passwd/${encodeURIComponent(username)}`, { file });
}

// ACL file management
export function readAclFile(file: string): Promise<{ content: string }> {
    return request('GET', `/she/broker/acl?file=${encodeURIComponent(file)}`);
}

export function writeAclFile(file: string, content: string): Promise<{ ok: boolean }> {
    return request('PUT', '/she/broker/acl', { file, content });
}

// dynsec — users
export function listBrokerUsers(): Promise<{ users: DynsecUser[] }> {
    return request('GET', '/she/broker/users');
}

export function createBrokerUser(username: string, password: string): Promise<{ ok: boolean }> {
    return request('POST', '/she/broker/users', { username, password });
}

export function deleteBrokerUser(username: string): Promise<{ ok: boolean }> {
    return request('DELETE', `/she/broker/users/${encodeURIComponent(username)}`);
}

export function setBrokerUserPassword(username: string, password: string): Promise<{ ok: boolean }> {
    return request('PUT', `/she/broker/users/${encodeURIComponent(username)}/password`, { password });
}

export function assignBrokerUserRole(username: string, rolename: string): Promise<{ ok: boolean }> {
    return request('POST', `/she/broker/users/${encodeURIComponent(username)}/roles`, { rolename });
}

export function removeBrokerUserRole(username: string, rolename: string): Promise<{ ok: boolean }> {
    return request('DELETE', `/she/broker/users/${encodeURIComponent(username)}/roles/${encodeURIComponent(rolename)}`);
}

// dynsec — roles
export function listBrokerRoles(): Promise<{ roles: DynsecRole[] }> {
    return request('GET', '/she/broker/roles');
}

export function createBrokerRole(rolename: string): Promise<{ ok: boolean }> {
    return request('POST', '/she/broker/roles', { rolename });
}

export function deleteBrokerRole(rolename: string): Promise<{ ok: boolean }> {
    return request('DELETE', `/she/broker/roles/${encodeURIComponent(rolename)}`);
}

export function addBrokerRoleAcl(rolename: string, acl: { acltype: string; topic: string; allow: boolean; priority?: number }): Promise<{ ok: boolean }> {
    return request('POST', `/she/broker/roles/${encodeURIComponent(rolename)}/acls`, acl);
}

export function removeBrokerRoleAcl(rolename: string, acltype: string, topic: string): Promise<{ ok: boolean }> {
    return request('DELETE', `/she/broker/roles/${encodeURIComponent(rolename)}/acls`, { acltype, topic });
}

// dynsec — groups
export function listBrokerGroups(): Promise<{ groups: DynsecGroup[] }> {
    return request('GET', '/she/broker/groups');
}

export function createBrokerGroup(groupname: string): Promise<{ ok: boolean }> {
    return request('POST', '/she/broker/groups', { groupname });
}

export function deleteBrokerGroup(groupname: string): Promise<{ ok: boolean }> {
    return request('DELETE', `/she/broker/groups/${encodeURIComponent(groupname)}`);
}

export function addBrokerGroupClient(groupname: string, username: string): Promise<{ ok: boolean }> {
    return request('POST', `/she/broker/groups/${encodeURIComponent(groupname)}/clients`, { username });
}

export function removeBrokerGroupClient(groupname: string, username: string): Promise<{ ok: boolean }> {
    return request('DELETE', `/she/broker/groups/${encodeURIComponent(groupname)}/clients/${encodeURIComponent(username)}`);
}

export function addBrokerGroupRole(groupname: string, rolename: string): Promise<{ ok: boolean }> {
    return request('POST', `/she/broker/groups/${encodeURIComponent(groupname)}/roles`, { rolename });
}

export function removeBrokerGroupRole(groupname: string, rolename: string): Promise<{ ok: boolean }> {
    return request('DELETE', `/she/broker/groups/${encodeURIComponent(groupname)}/roles/${encodeURIComponent(rolename)}`);
}

// dynsec — default ACL access
export interface DefaultAclEntry {
    acltype: string;
    allow: boolean;
}

export function getDefaultAclAccess(): Promise<{ acls: DefaultAclEntry[] }> {
    return request('GET', '/she/broker/acl-defaults');
}

export function setDefaultAclAccess(acls: DefaultAclEntry[]): Promise<{ ok: boolean }> {
    return request('PUT', '/she/broker/acl-defaults', { acls });
}

// dynsec — ACL topic inspection
export interface AclCheckRole {
    rolename: string;
    allow: boolean;
    dynamic: boolean;
    users: string[];
    groups: Array<{ groupname: string; members: string[] }>;
}
export interface AclCheckSection {
    roles: AclCheckRole[];
    default: boolean;
}
export interface AclCheckResult {
    topic: string;
    send: AclCheckSection;
    subscribe: AclCheckSection;
    receive: AclCheckSection;
}
export function checkBrokerAcl(topic: string): Promise<AclCheckResult> {
    return request('GET', `/she/broker/acl-check?${new URLSearchParams({ topic })}`);
}

// dynsec — anonymous group
export function getAnonymousGroup(): Promise<{ group: string | null }> {
    return request('GET', '/she/broker/anonymous-group');
}

export function setAnonymousGroup(groupname: string | null): Promise<{ ok: boolean }> {
    return request('PUT', '/she/broker/anonymous-group', { groupname });
}

// broker — CA
export interface CaInfo {
    crt: string;
    fingerprint: string;
    expires: string;
    cn: string;
    hasChain?: boolean;
    chainCn?: string | null;
}

export function importBrokerCA(
    body: { cert: string; key: string; chain?: string } | { p12base64: string; passphrase: string; chain?: string },
): Promise<{ ok: boolean; ca: CaInfo }> {
    return request('POST', '/she/broker/ca/import', body);
}

export interface ServerCertInfo {
    fingerprint: string;
    expires: string;
    cn: string;
}

export interface TrustedCert {
    filename: string;
    cn: string;
    fingerprint: string;
    expires: string;
}

export interface IssuedCert {
    _id?: string;
    cn: string;
    serial: string;
    fingerprint: string;
    issued: string;
    expires: string;
    revoked: boolean;
    revokedAt?: string | null;
}

export interface IssuedCertResult extends IssuedCert {
    passphrase: string;
    crt: string;
    key: string;
}

export function getBrokerCA(): Promise<{ ca: CaInfo | null }> {
    return request('GET', '/she/broker/ca');
}

export function generateBrokerCA(opts?: { cn?: string; days?: number }): Promise<{ ok: boolean } & CaInfo> {
    return request('POST', '/she/broker/ca/generate', opts ?? {});
}

export function getBrokerServerCert(): Promise<{ server: ServerCertInfo | null }> {
    return request('GET', '/she/broker/ca/server');
}

export function generateBrokerServerCert(opts: {
    cn: string;
    san?: string[];
    days?: number;
}): Promise<{ ok: boolean; fingerprint: string; expires: string; certPath: string; keyPath: string }> {
    return request('POST', '/she/broker/ca/server/generate', opts);
}

export function generateBrokerServerCSR(opts: { cn: string; san?: string[] }): Promise<{ ok: boolean; csrPem: string }> {
    return request('POST', '/she/broker/ca/server/csr', opts);
}

export function importBrokerServerCert(body: { cert: string; key?: string } | { p12base64: string; passphrase?: string }): Promise<{ ok: boolean; server: ServerCertInfo }> {
    return request('POST', '/she/broker/ca/server/import', body);
}

export function listIssuedCerts(): Promise<{ certs: IssuedCert[] }> {
    return request('GET', '/she/broker/ca/certs');
}

export function issueClientCert(opts: { cn: string; days?: number }): Promise<{ ok: boolean } & IssuedCertResult> {
    return request('POST', '/she/broker/ca/certs', opts);
}

export function revokeClientCert(serial: string): Promise<{ ok: boolean }> {
    return request('DELETE', `/she/broker/ca/certs/${encodeURIComponent(serial)}`);
}

export function downloadCertUrl(serial: string, type: 'p12' | 'crt' | 'key' | 'ca'): string {
    return `/she/broker/ca/certs/${encodeURIComponent(serial)}/download?type=${type}`;
}

export function listTrustedCerts(): Promise<{ certs: TrustedCert[] }> {
    return request('GET', '/she/broker/ca/trusted');
}

export function addTrustedCert(pem: string): Promise<{ ok: boolean; filename: string; fingerprint: string }> {
    return request('POST', '/she/broker/ca/trusted', { pem });
}

export function removeTrustedCert(fingerprint: string): Promise<{ ok: boolean }> {
    return request('DELETE', `/she/broker/ca/trusted/${encodeURIComponent(fingerprint)}`);
}

export function brokerFsComplete(inputPath: string): Promise<{ suggestions: string[] }> {
    return request('GET', `/she/broker/fs/complete?path=${encodeURIComponent(inputPath)}`);
}

export function setBrokerServerCertPath(body: { certPath: string; keyPath: string }): Promise<{ ok: boolean; server: ServerCertInfo }> {
    return request('POST', '/she/broker/ca/server/pathlink', body);
}

export function addTrustedCertFromPath(filePath: string): Promise<{ ok: boolean; filename: string; fingerprint: string }> {
    return request('POST', '/she/broker/ca/trusted/addpath', { path: filePath });
}

// ---- Services (xyz2mqtt adapter instances) ----

export interface ServiceAuth {
    state: 'ok' | 'pending' | 'required';
    /** http(s) only, checked by the daemon */
    url: string | null;
    code: string | null;
    expires: number | null;
    error: string | null;
}

export interface ServiceInstance {
    instance: string;
    legacy: boolean;
    adapter: string | null;
    version: string | null;
    spec: string | null;
    host: string | null;
    node: string | null;
    pid: number | null;
    started: number | null;
    uptime: number | null;
    maintenance: boolean;
    connected: 0 | 1 | 2 | null;
    connectedTs: number | null;
    connectedLc: number | null;
    infoTs: number | null;
    /** <name>/maintenance/stats (core 0.8+), only while connected; receivedTs = when the broker state saw it */
    stats: { rss: number; heapUsed?: number; heapTotal?: number; cpu?: number; eventLoopLag?: number; uptime?: number; ts?: number; receivedTs: number } | null;
    statusTopics: number;
    /** <name>/status/bridge/auth of a running adapter that logs in with a vendor; null: it has no login */
    auth: ServiceAuth | null;
    info: Record<string, unknown> | null;
    latestVersion: string | null;
    updateAvailable: boolean | null;
}

export interface ServicesInventory {
    enabled: boolean;
    instances: ServiceInstance[];
    coreCount: number;
    legacyCount: number;
}

/** `refresh`: ask npm again for the adapters' latest versions instead of the daemon's 24 h cache. */
export function getServiceInstances(refresh = false): Promise<ServicesInventory> {
    return request('GET', '/she/services/instances' + (refresh ? '?refresh=1' : ''));
}

export function restartServiceInstance(name: string): Promise<{ ok: boolean }> {
    return request('POST', `/she/services/instances/${encodeURIComponent(name)}/restart`);
}

/** Ask the adapter for a new login link; it arrives on <name>/status/bridge/auth. */
export function requestServiceLogin(name: string): Promise<{ ok: boolean }> {
    return request('POST', `/she/services/instances/${encodeURIComponent(name)}/login`);
}

export function setServiceLogLevel(name: string, level: string): Promise<{ ok: boolean }> {
    return request('POST', `/she/services/instances/${encodeURIComponent(name)}/loglevel`, { level });
}

export function getServiceRetained(name: string): Promise<{ own: string[]; discovery: string[] }> {
    return request('GET', `/she/services/instances/${encodeURIComponent(name)}/retained`);
}

export function wipeServiceRetained(name: string, discovery = true): Promise<{ ok: boolean; cleared: number; errors: { topic: string; error: string }[] }> {
    return request('DELETE', `/she/services/instances/${encodeURIComponent(name)}/retained`, { discovery });
}

// ---- Services: hosts (Tier 1, via she-servicectl) ----

export interface ServiceHostAdapter {
    name: string;
    version: string | null;
    origin: 'registry' | 'manual';
    latestVersion?: string | null;
    updateAvailable?: boolean | null;
    /** false: installed with npm (catalog) but no instance yet — the template unit appears with the first --install */
    unit?: boolean;
    path: string | null;
    node: string;
    /** the template unit reads /etc/mqtt-interfaces/broker.env (false for units written by early cores) */
    brokerEnv?: boolean;
}

/** A pre-core single-instance unit: <adapter>.service with its env file in /etc/default (helper v5+). */
export interface ServiceLegacyUnit {
    adapter: string;
    unit: string;
    active: string;
    sub: string;
    unitFile: string;
    since: string;
    restarts: number;
    envFile: string | null;
}

export interface ServiceHostInstance {
    adapter: string;
    instance: string;
    active: string; // active | inactive | failed | activating | …
    sub: string; // running | dead | auto-restart | …
    unitFile: string; // enabled | disabled | …
    since: string;
    restarts: number;
    pid?: number;
    /** systemd accounting (helper v10): MemoryCurrent in bytes, CPUUsageNSec, and the cpu share (% of one core) since the previous listing */
    memory?: number | null;
    cpuNs?: number | null;
    cpu?: number | null;
}

export interface ServiceHost {
    name: string;
    local: boolean;
    ssh: { host: string; port?: number; user?: string } | null;
    hostname: string | null;
    ok: boolean;
    code?: string;
    error?: string;
    helper?: number;
    helperOutdated?: boolean;
    node?: string | null;
    /** uname -m of the host (helper v15+) — which node builds exist for it */
    arch?: string | null;
    brokerEnv?: boolean;
    adapters?: ServiceHostAdapter[];
    instances?: ServiceHostInstance[];
    legacy?: ServiceLegacyUnit[];
}

/** The helper's sentinel instance for a legacy <adapter>.service */
export const LEGACY_INSTANCE = '-';

/** Turn a legacy <adapter>.service into <adapter>@<name> via the adapter's own --install; the old unit is retired. */
export function migrateServiceLegacy(host: string, adapter: string, name: string): Promise<{ ok: boolean; output: string; instance: string }> {
    return request('POST', `${svcUnit(host, adapter, LEGACY_INSTANCE)}/migrate`, { name });
}

export interface ServiceSchemaProperty {
    'type'?: string;
    'description'?: string;
    'default'?: unknown;
    'enum'?: string[];
    'items'?: { type?: string };
    'x-env': string;
    'x-secret'?: boolean;
    /** I13: this property takes what --discover finds; the value is the kind of scan */
    'x-discover'?: DiscoverKind | DiscoverKind[] | boolean;
    /**
     * Options the scan itself consumes (core 0.12+): a `cloud` scan is a vendor-account login, so
     * it cannot run before these are filled in. Other properties of the same schema.
     */
    'x-discover-needs'?: string[];
}

/** A `cloud` scan asks the vendor which devices an account owns; it scans no network. */
export type DiscoverKind = 'network' | 'serial' | 'cloud';

export interface ServiceSchema {
    'title'?: string;
    'description'?: string;
    'properties': Record<string, ServiceSchemaProperty>;
    'required'?: string[];
    'x-adapter'?: { name: string; version: string; envPrefix: string; mqttInterfaces?: { setup?: unknown; [key: string]: unknown } };
}

/** One device an adapter's `--discover` found on its host (I13). */
export interface DiscoveredDevice {
    /** what goes into the marked property: the fqdn when dns knows it, else the address */
    value: string;
    address?: string;
    fqdn?: string;
    hostname?: string;
    /** the name the *user* gave the device (UPnP friendlyName, Chromecast fn, …) */
    name?: string;
    model?: string;
    type?: string;
    serial?: string;
    version?: string;
    /** serial scans: the stable /dev/serial/by-id name and the device node it points at */
    id?: string;
    device?: string;
    sources: string[];
    services: Record<string, boolean>;
    /** a free instance name derived from the device's own name, or from the schema default */
    suggestName?: string;
    /** instance on this host already configured with this value */
    usedBy?: string | null;
}

export interface DiscoverResult {
    devices: DiscoveredDevice[];
    /** the schema property the value belongs in */
    property: string;
    envName: string | null;
    kinds: DiscoverKind[];
    /** option keys the scan ran on (a cloud login); empty for a scan that needs nothing */
    needs?: string[];
}

/**
 * `needs` carries the values of the options named by `x-discover-needs`, keyed by option name —
 * a cloud scan is an account login and cannot run without them. They travel to the helper on
 * stdin, not in argv. Omitting them for an adapter that wants them answers 400 DISCOVERY_NEEDS.
 */
export function discoverDevices(host: string, adapter: string, opts: { timeout?: number; address?: string[]; needs?: Record<string, string> } = {}): Promise<DiscoverResult> {
    return request('POST', `/she/services/hosts/${encodeURIComponent(host)}/adapters/${encodeURIComponent(adapter)}/discover`, opts);
}

export interface ServiceLogEntry {
    ts: number;
    level: 'error' | 'warn' | 'info' | 'debug';
    msg: string;
    pid: number | null;
}

const svcHost = (host: string) => `/she/services/hosts/${encodeURIComponent(host)}`;
const svcUnit = (host: string, adapter: string, instance: string) => `${svcHost(host)}/units/${encodeURIComponent(adapter)}/${encodeURIComponent(instance)}`;
const svcAdapter = (host: string, adapter: string) => `${svcHost(host)}/adapters/${encodeURIComponent(adapter)}`;

/** Cached for a minute on the daemon (tab switches are free); refresh=true runs the helper on every host again. */
export function getServiceHosts(refresh = false): Promise<{ hosts: ServiceHost[]; cached: boolean }> {
    return request('GET', refresh ? '/she/services/hosts?refresh=1' : '/she/services/hosts');
}

export interface SheBrokerInfo {
    url: string;
    username: string;
    hasPassword: boolean;
}

export type BrokerMode = 'own' | 'she' | 'dynsec';
export interface AclEntry {
    acltype: string;
    topic: string;
    allow: boolean;
}
export interface DynsecInfo {
    available: boolean;
    client?: string;
    acl?: AclEntry[];
}

export function getServiceSchema(
    host: string,
    adapter: string,
    refresh = false,
): Promise<{ schema: ServiceSchema; secrets: string[]; envPrefix: string; sheBroker: SheBrokerInfo | null; dynsec: DynsecInfo }> {
    return request('GET', `${svcAdapter(host, adapter)}/schema${refresh ? '?refresh=1' : ''}`);
}

export function installService(
    host: string,
    adapter: string,
    instance: string,
    env: Record<string, string>,
    brokerMode: BrokerMode = 'own',
): Promise<{ ok: boolean; output: string }> {
    return request('POST', `${svcAdapter(host, adapter)}/install`, { instance, env, brokerMode });
}

export function updateServiceAdapter(
    host: string,
    adapter: string,
    force = false,
): Promise<{ ok: boolean; output: string; restarted: string[]; failed: { instance: string; error: string }[] }> {
    return request('POST', `${svcAdapter(host, adapter)}/update`, { force });
}

export type ServiceUnitAction = 'start' | 'stop' | 'restart' | 'enable' | 'disable';
export function serviceUnitAction(host: string, adapter: string, instance: string, action: ServiceUnitAction): Promise<{ ok: boolean; output: string }> {
    return request('POST', `${svcUnit(host, adapter, instance)}/${action}`);
}

/** Remove an adapter from a host: every instance (unit, env, dynsec identity), then the package, /etc/<adapter> and /var/lib/<adapter>. */
export function uninstallServiceAdapter(host: string, adapter: string): Promise<{ ok: boolean; removedInstances: string[]; output: string }> {
    return request('POST', `${svcHost(host)}/adapters/${encodeURIComponent(adapter)}/uninstall`);
}
export function uninstallService(host: string, adapter: string, instance: string): Promise<{ ok: boolean; output: string }> {
    return request('DELETE', svcUnit(host, adapter, instance));
}

export function getServiceLogs(host: string, adapter: string, instance: string, n = 200): Promise<{ entries: ServiceLogEntry[] }> {
    return request('GET', `${svcUnit(host, adapter, instance)}/logs?n=${n}`);
}

export function followServiceLogs(host: string, adapter: string, instance: string): Promise<{ ok: boolean; following: boolean }> {
    return request('POST', `${svcUnit(host, adapter, instance)}/logs/follow`);
}

export function unfollowServiceLogs(host: string, adapter: string, instance: string): Promise<{ ok: boolean; following: boolean }> {
    return request('DELETE', `${svcUnit(host, adapter, instance)}/logs/follow`);
}

export function getServiceEnv(
    host: string,
    adapter: string,
    instance: string,
): Promise<{
    env: Record<string, string>;
    secrets: string[];
    schema: ServiceSchema | null;
    envPrefix: string;
    brokerMode: BrokerMode;
    sheBroker: SheBrokerInfo | null;
    dynsec: DynsecInfo;
}> {
    return request('GET', `${svcUnit(host, adapter, instance)}/env`);
}

export function putServiceEnv(
    host: string,
    adapter: string,
    instance: string,
    env: Record<string, string>,
    restart: boolean,
    brokerMode?: BrokerMode,
    opts: { rotate?: boolean } = {},
): Promise<{ ok: boolean; restarted: boolean }> {
    return request('PUT', `${svcUnit(host, adapter, instance)}/env`, { env, restart, brokerMode, rotate: opts.rotate === true });
}

export function getServiceBrokerEnv(host: string): Promise<{ env: Record<string, string>; secrets: string[] }> {
    return request('GET', `${svcHost(host)}/broker-env`);
}

export function putServiceBrokerEnv(host: string, env: Record<string, string>): Promise<{ ok: boolean }> {
    return request('PUT', `${svcHost(host)}/broker-env`, { env });
}

// ---- Services: remote hosts (I5) ----

export function getServicesSshPubkey(): Promise<{ publicKey: string | null; identityFile: string }> {
    return request('GET', '/she/services/ssh/pubkey');
}

export function generateServicesSshKey(): Promise<{ publicKey: string; identityFile: string }> {
    return request('POST', '/she/services/ssh/keygen');
}

export function testServiceHost(host: string): Promise<{ ok: boolean; helper?: number | null; code?: string; error?: string }> {
    return request('POST', `${svcHost(host)}/test`);
}

// ---- Services: Node.js on a host (tj/n, helper v13) ----

/**
 * n's version labels, passed through as they are: `stable` and `lts` both resolve to the
 * newest long-term-support release (stable is n's older name for it), `latest` to the newest.
 */
export type NodeChannel = 'stable' | 'lts' | 'latest';

export interface NodeUpdateResult {
    ok: boolean;
    spec: NodeChannel;
    /** active node before and after the update — equal when the host was already current */
    before: string | null;
    after: string | null;
    /** what n put into its prefix, and where */
    installed: string | null;
    installedPath: string;
    /** the node that actually wins on PATH — another install can shadow the one n just made */
    activePath: string | null;
    mismatch: boolean;
    /** the pinned n version, and whether this run downloaded it */
    n: string | null;
    nInstalled: boolean;
    /** the active node version changed, so the running instances still use the old binary */
    restartRequired: boolean;
}

/** `version`: the exact release resolved for that host's architecture; without it n resolves the label itself. */
export function updateHostNode(host: string, channel: NodeChannel = 'lts', version: string | null = null): Promise<NodeUpdateResult> {
    return request('POST', `${svcHost(host)}/node/update`, { channel, version });
}

/** What a node update would install — asked once for all hosts, cached by the daemon. */
export interface NodeReleases {
    lts: string | null;
    /** codename of that LTS line, e.g. "Krypton" */
    ltsName: string | null;
    latest: string | null;
    /**
     * The same two, per machine type — keyed both by node's name for it and by what `uname -m`
     * says, so a host's reported arch looks up directly. The newest lines have no build for an
     * old Pi, where `lts`/`latest` above would promise a version that cannot be installed.
     */
    byArch?: Record<string, { lts: string | null; latest: string | null }>;
    fetchedAt: number | null;
    /** nodejs.org could not be reached; the versions are the last known ones (or null) */
    stale: boolean;
}

export function getNodeReleases(refresh = false): Promise<NodeReleases> {
    return request('GET', `/she/services/node/releases${refresh ? '?refresh=1' : ''}`);
}

export interface RestartAllResult {
    ok: boolean;
    restarted: { adapter: string; instance: string }[];
    failed: { adapter: string; instance: string; error: string }[];
}

export function restartAllInstances(host: string): Promise<RestartAllResult> {
    return request('POST', `${svcHost(host)}/instances/restart-all`);
}

// ---- Services: remote host bootstrap (I9) ----

export interface SetupCommand {
    token: string;
    command: string;
    scriptUrl: string;
    sha256: string;
    expires: number;
    user: string;
}

/** Mint a one-time bootstrap command for a remote host; `origin` is the URL the target host can reach she at. */
export function createServicesSetupCommand(origin: string): Promise<SetupCommand> {
    return request('POST', '/she/services/setup/token', { origin });
}

export function getServicesSetupState(token: string): Promise<{ status: 'pending' | 'fetched' | 'done' | 'expired'; host?: string }> {
    return request('GET', `/she/services/setup/token/${encodeURIComponent(token)}`);
}

/** Test unsaved host settings from the Config page. */
export function testServicesSsh(p: {
    host: string;
    port?: number | '';
    user?: string;
    identityFile?: string;
}): Promise<{ ok: boolean; helper?: number | null; code?: string; error?: string }> {
    return request('POST', '/she/services/ssh/test', p);
}

export interface HelperDeployResult {
    ok: boolean;
    uploaded: boolean;
    installed: boolean;
    sudoers: boolean;
    helper?: number | null;
    code?: string;
    error?: string;
    instructions?: string[];
    user: string;
    method?: 'self-update' | 'install';
    output?: string;
}

export function deployServiceHelper(host: string): Promise<HelperDeployResult> {
    return request('POST', `${svcHost(host)}/helper/deploy`);
}

/** Remove she from a host (I11): mode key = only this she's SSH key; all = key, sudoers rule, helper, she-services user. */
export interface HelperRemoveResult {
    ok: boolean;
    mode?: 'key' | 'all';
    output?: string;
    removedHost?: boolean;
    warning?: string;
    code?: string;
    error?: string;
}
export function removeServiceHelper(host: string, mode: 'key' | 'all', force = false): Promise<HelperRemoveResult> {
    return request('POST', `${svcHost(host)}/helper/remove`, { mode, force });
}

// ---- Services: adapter files (I10) ----

export interface ServiceFileOption {
    key: string;
    envName: string;
    path: string | null;
    managed: boolean;
    editable: boolean;
    declared: boolean;
    format: 'json' | 'yaml' | 'text' | 'binary';
    example: string | null;
    schema: string | null;
    describe: string;
    exists: boolean;
}

export interface ServiceFileEntry {
    path: string;
    kind: 'file' | 'dir';
    size: number;
    mtime: number;
    format: 'json' | 'yaml' | 'text' | null;
    editable: boolean;
}

export function getServiceFiles(host: string, adapter: string, instance: string): Promise<{ options: ServiceFileOption[]; files: ServiceFileEntry[]; dirs: string[] }> {
    return request('GET', `${svcUnit(host, adapter, instance)}/files`);
}

export function getServiceFile(host: string, adapter: string, instance: string, path: string): Promise<{ path: string; content: string; format: string | null }> {
    return request('GET', `${svcUnit(host, adapter, instance)}/file?path=${encodeURIComponent(path)}`);
}

export function putServiceFile(
    host: string,
    adapter: string,
    instance: string,
    path: string,
    content: string,
    restart = false,
): Promise<{ ok: boolean; path: string; restarted: boolean }> {
    return request('PUT', `${svcUnit(host, adapter, instance)}/file`, { path, content, restart });
}

export function createServiceFile(host: string, adapter: string, instance: string, option: string, path?: string): Promise<{ ok: boolean; path: string; envName: string }> {
    return request('POST', `${svcUnit(host, adapter, instance)}/file/create`, { option, path });
}

export function getAdapterAsset(host: string, adapter: string, path: string): Promise<{ path: string; content: string; format: string | null }> {
    return request('GET', `${svcAdapter(host, adapter)}/asset?path=${encodeURIComponent(path)}`);
}

// ---- Services: adapter catalog (I7) ----

export interface CatalogPackage {
    name: string;
    version: string;
    coreRange: string;
    publisher: string;
    description: string;
    homepage: string | null;
    repository: string | null;
    mqttInterfaces: { spec?: string; envPrefix?: string; needs?: string[]; serviceExtra?: string[] } | null;
    maintainers: string[];
    published: string | null;
    /** GitHub, when the repository is there: star count and the owner's profile */
    stars: number | null;
    owner: string | null;
    ownerUrl: string | null;
}

export interface Catalog {
    packages: CatalogPackage[];
    /** adapters by authors who are not trusted (yet), found by the npm keyword; not installable */
    others?: CatalogPackage[];
    publishers: string[];
    errors: { publisher?: string; package?: string; search?: string; error: string }[];
    fetchedAt: number;
    cached: boolean;
    stale?: boolean;
    /** a background sweep of the npm registry is running — ask again in a moment */
    refreshing?: boolean;
}

/** Trusted publishers' packages on npm whose latest version depends on mqtt-interfaces-core (cached 24 h). */
export function getServicesCatalog(refresh = false): Promise<Catalog> {
    return request('GET', refresh ? '/she/services/catalog?refresh=1' : '/she/services/catalog');
}

/** Trust the author of an adapter in `others`; answers with the catalog in which it is installable. */
export function trustServicePublisher(publisher: string): Promise<Catalog> {
    return request('POST', '/she/services/catalog/trust', { publisher });
}

export function installServicePackage(host: string, adapter: string): Promise<{ ok: boolean; output: string }> {
    return request('POST', `${svcAdapter(host, adapter)}/install-package`);
}

// ---- Runtime model: handlers, pending timers, statistics, gauge history ----

export interface RuntimePending {
    id: string;
    due: number;
    start: number;
    every: number | null;
    /** a pending command: its topic, payload and attempt */
    topic?: string;
    payload?: string;
    tries?: number;
}

export interface RuntimeHandler {
    id: string;
    /** sub, var, schedule, sun, interval, timer, shift, debounce, throttle, timeout, retry, command, … */
    kind: string;
    name: string | null;
    detail: string | null;
    line: number | null;
    next: number | null;
    actions: { run: boolean; cancel: boolean };
    fires: number;
    errors: number;
    totalMs: number;
    maxMs: number;
    lastFire: number | null;
    lastMs: number | null;
    lastError: number | null;
    recent: { fires: number; errors: number; totalMs: number };
    pending: RuntimePending[];
}

export interface RuntimeScript {
    file: string;
    label: string;
    origin: 'builtin' | 'user';
    handlers: RuntimeHandler[];
}

export interface GaugeSample {
    ts: number;
    mqttMsgPerSec: number;
    cpuPercent: number;
    eluPercent: number;
    elMeanMs: number;
    elMaxMs: number;
    memMb: number;
    heapMb: number;
    topics: number;
    handlers: number;
    pendingTimers: number;
}

export interface RuntimeSnapshot {
    ts: number;
    gauges: GaugeSample | null;
    commandsFailed: number;
    scripts: RuntimeScript[];
    /** the additional brokers' state, when any is configured (the WebSocket snapshot only) */
    brokers?: BrokerStatus[];
}

export function getRuntime(script?: string): Promise<RuntimeSnapshot> {
    return request('GET', '/she/runtime' + (script ? '?script=' + encodeURIComponent(script) : ''));
}

/**
 * The gauges of one minute: the highest message rate, CPU, utilisation and lag of its samples, the
 * mean of the mean lag, the last value of the levels, and the callbacks and script errors counted in it.
 */
export interface MinuteSample extends GaugeSample {
    callbacks: number;
    errors: number;
}

export interface RuntimeHistory {
    /** one sample per 10 s for the last hour */
    intervalMs: number;
    samples: GaugeSample[];
    /** one sample per minute for the last day; the last one is the minute still running */
    minutes?: { intervalMs: number; samples: MinuteSample[] };
}

/** `since`: only the minutes that start at or after it (the 10 s samples always come whole). */
export function getRuntimeHistory(since?: number): Promise<RuntimeHistory> {
    return request('GET', '/she/runtime/history' + (since ? '?since=' + since : ''));
}

export function runtimeAction(id: string, action: 'cancel' | 'run'): Promise<{ ok: boolean; kind: string; name: string | null }> {
    return request('POST', '/she/runtime/action', { id, action });
}

// ---- Broker bridges (Mosquitto connection blocks) ----

export type BridgeDirection = 'in' | 'out' | 'both';

export interface BridgeTopicRule {
    pattern: string;
    direction: BridgeDirection;
    qos: 0 | 1 | 2;
    localPrefix: string;
    remotePrefix: string;
}

/** A bridge as the API hands it out: secrets are stripped, `secrets` says which ones are set. */
export interface BrokerBridge {
    name: string;
    /** the name the block has in the file now — set by the UI when renaming, so stored secrets follow */
    originalName?: string;
    addresses: string[];
    topics: BridgeTopicRule[];
    /** every other `key value` line of the block; a secret sent as null keeps the stored value */
    options: Record<string, string | string[] | null>;
    secrets?: Record<string, boolean>;
}

export interface BridgeState {
    connected: boolean | null;
    ts: number | null;
    topic: string | null;
}

export interface BridgeOptionSpec {
    type: 'bool' | 'int' | 'string' | 'enum';
    values?: string[];
    min?: number;
    since?: string;
    secret?: boolean;
}

export interface BridgePreset {
    id: string;
    title: string;
    description: string;
    params: { key: string; label: string; default: string }[];
}

export interface BrokerBridgesResponse {
    bridges: BrokerBridge[];
    states: Record<string, BridgeState>;
    checksum: string | null;
    brokerVersion: string | null;
    mode: 'local' | 'remote';
    probeUrl: string | null;
    presets: BridgePreset[];
    options: Record<string, BridgeOptionSpec>;
}

export interface BridgeRemoteRequirements {
    username: string | null;
    clientid: string | null;
    role: string;
    acls: { acltype: string; topic: string; why: string }[];
    dynsec: string[];
    plain: string;
    managedHere: boolean;
    canCreate?: boolean;
}

export interface BridgePreview {
    errors: string[];
    warnings: string[];
    diff: string;
    changed: boolean;
    checksum: string | null;
    remote: Record<string, BridgeRemoteRequirements>;
}

export interface BridgeProbeResult {
    ok: boolean;
    attempts?: number;
    durationMs: number;
    error?: string;
}

export interface BridgeSaveResult {
    ok: boolean;
    unchanged?: boolean;
    rolledBack?: boolean;
    restarted?: boolean;
    recovered?: boolean | null;
    reason?: string | null;
    reloadError?: string | null;
    rollbackError?: string | null;
    probe?: BridgeProbeResult | null;
    warnings?: string[];
    brokerErrors?: string[];
    backupPath?: string | null;
    checksum?: string | null;
}

export interface BridgeTestResult {
    ok: boolean;
    url?: string;
    from?: string;
    stage?: 'files' | 'connect';
    error?: string;
    durationMs?: number;
}

export function getBrokerBridges(): Promise<BrokerBridgesResponse> {
    return request('GET', '/she/broker/bridges');
}

export function previewBrokerBridges(bridges: BrokerBridge[]): Promise<BridgePreview> {
    return request('POST', '/she/broker/bridges/preview', { bridges });
}

export async function putBrokerBridges(bridges: BrokerBridge[], checksum: string | null): Promise<BridgeSaveResult & { status: number; errors?: string[] }> {
    // 400 (invalid) and 409 (modified elsewhere) carry a body worth showing — handled here, not thrown
    const res = await fetch('/she/broker/bridges', { method: 'PUT', headers: headers(), body: JSON.stringify({ bridges, checksum }) });
    if (res.status === 401) {
        if (_onUnauthorized) _onUnauthorized();
        throw new Error('Unauthorized');
    }
    const body = await res.json().catch(() => ({ error: res.statusText }));
    if (!res.ok && res.status !== 400 && res.status !== 409) throw new Error(body.error ?? res.statusText);
    return { ...body, status: res.status };
}

export function testBrokerBridge(body: { name?: string; originalName?: string; addresses: string[]; options: Record<string, string | string[] | null> }): Promise<BridgeTestResult> {
    return request('POST', '/she/broker/bridges/test', body);
}

export function brokerBridgeRemoteRequirements(bridge: BrokerBridge): Promise<BridgeRemoteRequirements> {
    return request('POST', '/she/broker/bridges/remote-requirements', { bridge });
}

export function createBrokerBridgeRemoteUser(bridge: BrokerBridge, password: string): Promise<{ ok: boolean; done: string[]; skipped: string[] }> {
    return request('POST', '/she/broker/bridges/remote-user', { bridge, password });
}

/** The two sides of one file's uncommitted change: the text in HEAD and the text in the working tree. */
export interface GitFileDiff {
    path: string;
    head: string | null;
    work: string | null;
    /** HEAD has no such file */
    added: boolean;
    /** the working tree has no such file */
    deleted: boolean;
    /** not text: neither side is sent */
    binary: boolean;
    /** too large for the diff view: neither side is sent */
    tooLarge: boolean;
}

export function getGitDiff(filePath: string): Promise<GitFileDiff> {
    return request('GET', `/she/git/diff?path=${encodeURIComponent(filePath)}`);
}
