'use strict';

/**
 * Adapter catalog (roadmap I7): the npm packages of the publishers the user trusts whose latest
 * version depends on mqtt-interfaces-core. No keyword, no registration — depending on the core
 * is the membership criterion.
 *
 * Adapters of anybody else are found by the npm keyword `mqtt-interfaces` and listed separately, in
 * `others`: they are shown, but not installable until the user trusts one of their maintainers.
 *
 *   1. registry search `maintainer:<publisher>` (official, one request per publisher)
 *   2. abbreviated packument per hit (`application/vnd.npm.install-v1+json`, small) → keep the
 *      package when `versions[dist-tags.latest].dependencies` has mqtt-interfaces-core
 *   3. full packument for the members only → description, homepage, repository, `mqttInterfaces`
 *
 * Cached for 24 h in memory and on disk (the data dir), answered from the cache at once and
 * refreshed in the background — see catalog(); the last good result is kept on failure.
 * Best effort throughout: a publisher that fails is reported in `errors`, the rest still lists.
 */

const fs = require('fs');
const path = require('path');

const CORE = 'mqtt-interfaces-core';
const KEYWORD = 'mqtt-interfaces';
/** The keyword is free for everybody: a limit on what one sweep looks up. */
const MAX_OTHERS = 100;
const REGISTRY = 'https://registry.npmjs.org';
const GITHUB_API = 'https://api.github.com';
const TTL = 24 * 60 * 60 * 1000;

let _fetch = (...args) => fetch(...args);
function setFetch(fn) {
    _fetch = fn;
}

/** @type {{key: string, ts: number, result: object|null, promise?: Promise<object>} | null} */
let _cache = null;
let _file = null;
function clearCache() {
    _cache = null;
}

/** Persist the catalog under the data dir so a restarted daemon answers at once (best effort). */
function init({ file } = {}) {
    _file = file || null;
    _cache = null;
    if (!_file) return;
    try {
        const saved = JSON.parse(fs.readFileSync(_file, 'utf8'));
        if (saved && typeof saved.key === 'string' && saved.result && Array.isArray(saved.result.packages)) _cache = { key: saved.key, ts: saved.ts || 0, result: saved.result };
    } catch {
        /* no cache yet */
    }
}
function persist() {
    if (!_file || !_cache || !_cache.result) return;
    try {
        fs.mkdirSync(path.dirname(_file), { recursive: true });
        fs.writeFileSync(_file, JSON.stringify({ key: _cache.key, ts: _cache.ts, result: _cache.result }), 'utf8');
    } catch {
        /* read-only data dir — the in-memory copy still works */
    }
}

function validPublisher(p) {
    return typeof p === 'string' && /^[a-z0-9][a-z0-9._-]{0,63}$/i.test(p);
}

async function getJson(url, headers = {}) {
    const res = await _fetch(url, { headers: { accept: 'application/json', ...headers }, signal: AbortSignal.timeout(15000) });
    if (!res.ok) throw new Error(`${res.status} ${url}`);
    return res.json();
}

/** Package names a publisher maintains (registry search; 250 is the API's page maximum). */
async function packagesOf(publisher) {
    const data = await getJson(`${REGISTRY}/-/v1/search?text=${encodeURIComponent('maintainer:' + publisher)}&size=250`);
    return (data.objects || [])
        .map((o) => o.package)
        .filter((p) => p && typeof p.name === 'string' && p.name !== CORE && !p.name.startsWith('@'))
        .map((p) => ({ name: p.name, version: p.version, description: p.description || '', date: p.date || null, publisher: (p.publisher && p.publisher.username) || publisher }));
}

/** Names of the packages carrying the keyword; the search is where a stranger's adapter turns up. */
async function packagesByKeyword() {
    const data = await getJson(`${REGISTRY}/-/v1/search?text=${encodeURIComponent('keywords:' + KEYWORD)}&size=250`);
    return (data.objects || []).map((o) => o.package && o.package.name).filter((n) => typeof n === 'string' && validPackage(n) && n !== CORE);
}

/** Unscoped package names only, as the helper installs them. */
function validPackage(name) {
    return /^[a-z0-9][a-z0-9._-]{0,213}$/.test(name);
}

/** Does the latest version depend on the core? Returns the range or null. */
async function coreDependency(name) {
    const data = await getJson(`${REGISTRY}/${name}`, { accept: 'application/vnd.npm.install-v1+json' });
    const latest = data['dist-tags'] && data['dist-tags'].latest;
    const v = latest && data.versions && data.versions[latest];
    if (!v) return null;
    const range = (v.dependencies && v.dependencies[CORE]) || null;
    return range ? { range, version: latest } : null;
}

// The fields below are written by whoever published the package, and the page turns them into links.
function webUrl(url) {
    return typeof url === 'string' && /^https?:\/\//i.test(url) ? url : null;
}
function repositoryUrl(repo) {
    const slug = githubSlug(repo);
    if (slug) return `https://github.com/${slug.owner}/${slug.repo}`;
    return typeof repo === 'string' ? webUrl(repo.replace(/^git\+/, '').replace(/\.git$/, '')) : null;
}
function strings(list) {
    return Array.isArray(list) ? [...new Set(list.filter((x) => typeof x === 'string'))] : [];
}

/** Details of a member from the full packument. */
async function details(name, version) {
    const data = await getJson(`${REGISTRY}/${name}`);
    const v = (data.versions && data.versions[version]) || {};
    const repo = typeof data.repository === 'object' && data.repository ? data.repository.url : data.repository;
    return {
        description: [v.description, data.description].find((d) => typeof d === 'string') || '',
        homepage: webUrl(v.homepage) || webUrl(data.homepage),
        repository: repositoryUrl(repo),
        mqttInterfaces: v.mqttInterfaces && typeof v.mqttInterfaces === 'object' ? { ...v.mqttInterfaces, needs: strings(v.mqttInterfaces.needs) } : null,
        deprecated: typeof v.deprecated === 'string' ? v.deprecated : null,
        maintainers: Array.isArray(data.maintainers) ? data.maintainers.map((m) => m.name).filter(Boolean) : [],
        published: data.time && data.time[version] ? data.time[version] : null,
    };
}

/** owner/repo of a GitHub repository URL, or null for anything else (GitLab, a tarball, …). */
function githubSlug(repository) {
    if (typeof repository !== 'string') return null;
    const m = repository.match(/github\.com[/:]([^/]+)\/([^/#?]+)/i);
    return m ? { owner: m[1], repo: m[2].replace(/\.git$/, '') } : null;
}

/**
 * Stars and the owner's profile for a package's GitHub repository. One unauthenticated API
 * call per adapter, and only during the daily sweep — best effort: a rate limit or a moved
 * repository simply leaves the star count out, it never fails the catalog.
 */
async function githubInfo(repository) {
    const slug = githubSlug(repository);
    if (!slug) return { stars: null, owner: null, ownerUrl: null };
    try {
        const data = await getJson(`${GITHUB_API}/repos/${slug.owner}/${slug.repo}`, { accept: 'application/vnd.github+json' });
        return {
            stars: typeof data.stargazers_count === 'number' ? data.stargazers_count : null,
            owner: (data.owner && data.owner.login) || slug.owner,
            ownerUrl: (data.owner && data.owner.html_url) || `https://github.com/${slug.owner}`,
        };
    } catch {
        return { stars: null, owner: slug.owner, ownerUrl: `https://github.com/${slug.owner}` };
    }
}

/**
 * Sweep the registry for the trusted publishers' adapters.
 * @param {string[]} publishers
 * @returns {Promise<{packages: object[], others: object[], publishers: string[], errors: object[], fetchedAt: number}>}
 */
async function sweep(publishers, now) {
    const errors = [];
    const seen = new Map();
    const looked = new Set();
    for (const publisher of publishers) {
        let list;
        try {
            list = await packagesOf(publisher);
        } catch (err) {
            errors.push({ publisher, error: err.message });
            continue;
        }
        for (const p of list) {
            if (seen.has(p.name)) continue;
            looked.add(p.name);
            try {
                const dep = await coreDependency(p.name);
                if (!dep) continue;
                const d = await details(p.name, dep.version);
                if (d.deprecated) continue;
                const gh = await githubInfo(d.repository);
                seen.set(p.name, { name: p.name, version: dep.version, coreRange: dep.range, publisher, ...d, ...gh });
            } catch (err) {
                errors.push({ package: p.name, error: err.message });
            }
        }
    }
    const byName = (a, b) => a.name.localeCompare(b.name);
    const others = await strangers(looked, errors);
    // the search index can lag behind: a package whose maintainer is trusted is no stranger's
    const { packages, rest } = split(others, publishers);
    return { packages: [...seen.values(), ...packages].sort(byName), others: rest.sort(byName), publishers, errors, fetchedAt: now };
}

/** Adapters found by the keyword that no trusted publisher maintains. */
async function strangers(looked, errors) {
    let names;
    try {
        names = await packagesByKeyword();
    } catch (err) {
        errors.push({ search: 'other authors', error: err.message });
        return [];
    }
    const found = [];
    for (const name of [...new Set(names)].filter((n) => !looked.has(n)).slice(0, MAX_OTHERS)) {
        try {
            const dep = await coreDependency(name);
            if (!dep) continue;
            const d = await details(name, dep.version);
            // without a maintainer there is nobody to trust
            if (d.deprecated || !d.maintainers.some(validPublisher)) continue;
            const gh = await githubInfo(d.repository);
            found.push({ name, version: dep.version, coreRange: dep.range, publisher: d.maintainers.find(validPublisher).toLowerCase(), ...d, ...gh });
        } catch (err) {
            errors.push({ package: name, error: err.message });
        }
    }
    return found;
}

/** Packages with a trusted maintainer, listed under that publisher, and the rest. */
function split(list, publishers) {
    const packages = [];
    const rest = [];
    for (const p of list) {
        const publisher = p.maintainers.map((m) => m.toLowerCase()).find((m) => publishers.includes(m));
        if (publisher) packages.push({ ...p, publisher });
        else rest.push(p);
    }
    return { packages, rest };
}

/**
 * The user trusted another publisher: move what is known of them over at once, so that nobody waits
 * for a sweep. It runs in the background all the same and finds their packages without the keyword.
 * @param {string[]} publishers the whole new list
 */
function trusted(publishers, now = Date.now()) {
    const list = normalize(publishers);
    const known = _cache && _cache.result;
    if (!known) return;
    const { packages, rest } = split(known.others || [], list);
    const result = { ...known, publishers: list, packages: [...known.packages, ...packages].sort((a, b) => a.name.localeCompare(b.name)), others: rest };
    _cache = { key: list.join(','), ts: now, result };
    persist();
    startSweep(list, _cache.key, now);
}

function normalize(publishers) {
    return [...new Set((publishers || []).filter(validPublisher).map((p) => p.toLowerCase()))];
}

/** A sweep in the background; the last good list survives a failed one. */
function startSweep(list, key, now) {
    const previous = _cache && _cache.key === key ? _cache.result : null;
    const promise = sweep(list, now)
        .then((r) => {
            // keep the last good list when the whole sweep produced nothing but errors
            if (r.packages.length === 0 && r.errors.length > 0 && previous && previous.packages.length > 0) return { ...previous, errors: r.errors, stale: true };
            // only the search for other authors failed: theirs from last time are better than none
            if (previous && previous.others && r.errors.some((e) => e.search)) return { ...r, others: previous.others.filter((o) => !r.packages.some((p) => p.name === o.name)) };
            return r;
        })
        .then((result) => {
            // the publishers changed meanwhile: another sweep is under way, this one is for the old list
            if (!_cache || _cache.promise !== promise) return result;
            _cache = { key, ts: now, result };
            persist();
            return result;
        })
        .catch((err) => {
            if (_cache && _cache.promise === promise) _cache = previous ? { key, ts: now, result: previous } : null;
            if (previous) return { ...previous, errors: [{ error: err.message }], stale: true };
            throw err;
        });
    _cache = { key, ts: now, result: previous, promise };
    promise.finally(() => {
        if (_cache && _cache.promise === promise) delete _cache.promise;
    });
    return promise;
}

/**
 * The catalog for the given trusted publishers. Answers from the cache (memory, or the file from a
 * previous run) at once and refreshes in the background when the cache is older than a day or
 * `force` is set — `refreshing: true` tells the caller to ask again. Only the very first sweep (no
 * cache at all) or `wait: true` makes the call wait for the registry.
 * @param {string[]} publishers
 * @param {{force?: boolean, wait?: boolean, now?: number}} [opts]
 */
async function catalog(publishers, opts = {}) {
    const list = normalize(publishers);
    const now = opts.now ?? Date.now();
    const key = list.join(',');
    const entry = _cache && _cache.key === key ? _cache : null;
    // a list saved by a version without `others` is shown, but asked for again
    const fresh = entry && entry.result && Array.isArray(entry.result.others) && now - entry.ts < TTL;
    if ((!fresh || opts.force) && !(entry && entry.promise)) startSweep(list, key, now);
    const cur = _cache;
    if (cur.result && !opts.wait) return { ...cur.result, cached: true, refreshing: Boolean(cur.promise) };
    const result = await (cur.promise || Promise.resolve(cur.result));
    return { ...result, cached: !cur.promise, refreshing: false };
}

/** Whether a background sweep is running. */
function refreshing() {
    return Boolean(_cache && _cache.promise);
}

module.exports = {
    catalog,
    sweep,
    trusted,
    packagesOf,
    packagesByKeyword,
    coreDependency,
    details,
    githubInfo,
    githubSlug,
    validPublisher,
    setFetch,
    clearCache,
    init,
    refreshing,
    CORE,
    KEYWORD,
    REGISTRY,
    GITHUB_API,
    TTL,
};
