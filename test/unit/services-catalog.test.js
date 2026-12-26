'use strict';

/**
 * Unit tests for src/lib/services-catalog.js — a fake npm registry.
 */

const catalog = require('../../src/lib/services-catalog');

function registry(state) {
    return async (url, opts) => {
        const accept = (opts && opts.headers && opts.headers.accept) || '';
        const u = new URL(url);
        const ok = (body) => ({ ok: true, status: 200, json: async () => body });
        if (u.host === 'api.github.com') {
            const repo = state.github && state.github[u.pathname];
            return repo ? ok(repo) : { ok: false, status: 404 };
        }
        if (u.pathname === '/-/v1/search') {
            const text = u.searchParams.get('text') || '';
            if (text === 'keywords:mqtt-interfaces' && state.keyword !== null) return ok({ objects: (state.keyword || []).map((p) => ({ package: { name: p } })) });
            const m = /^maintainer:(.+)$/.exec(text);
            const list = (m && state.search[m[1]]) || null;
            if (!list) return { ok: false, status: 500 };
            return ok({ objects: list.map((p) => ({ package: { name: p, version: '1.0.0', description: 'd ' + p, publisher: { username: m[1] } } })) });
        }
        const name = u.pathname.slice(1);
        const pkg = state.packages[name];
        if (!pkg) return { ok: false, status: 404 };
        if (accept.includes('install-v1')) return ok({ 'dist-tags': { latest: pkg.latest }, 'versions': { [pkg.latest]: { dependencies: pkg.dependencies || {} } } });
        return ok({
            name,
            description: pkg.description || '',
            homepage: pkg.homepage || null,
            repository: pkg.repository || null,
            maintainers: (pkg.maintainers || ['hobbyquaker']).map((n) => ({ name: n })),
            time: { [pkg.latest]: '2026-08-22T10:00:00.000Z' },
            versions: { [pkg.latest]: { description: pkg.description, mqttInterfaces: pkg.mqttInterfaces, deprecated: pkg.deprecated } },
        });
    };
}

const STATE = {
    github: { '/repos/hobbyquaker/cul2mqtt': { stargazers_count: 42, owner: { login: 'hobbyquaker', html_url: 'https://github.com/hobbyquaker' } } },
    search: { hobbyquaker: ['cul2mqtt', 'lgtv2mqtt', 'hm2mqtt', 'mqtt-interfaces-core', 'old2mqtt'], someone: ['foo2mqtt'] },
    packages: {
        cul2mqtt: {
            latest: '1.1.2',
            dependencies: { 'mqtt-interfaces-core': '^0.6.0', 'cul': '^1.0.0' },
            description: 'CUL',
            homepage: 'https://github.com/hobbyquaker/cul2mqtt',
            repository: { url: 'git+https://github.com/hobbyquaker/cul2mqtt.git' },
            mqttInterfaces: { spec: '2.0', needs: ['serial'] },
        },
        lgtv2mqtt: { latest: '3.0.0', dependencies: { 'mqtt-interfaces-core': '^0.1.0' }, description: 'LG TV' },
        hm2mqtt: { latest: '2.5.0', dependencies: { mqtt: '^2.0.0' } },
        old2mqtt: { latest: '0.9.0', dependencies: { 'mqtt-interfaces-core': '^0.3.0' }, deprecated: 'use new2mqtt' },
        foo2mqtt: { latest: '0.1.0', dependencies: { 'mqtt-interfaces-core': '^0.6.0' } },
    },
};

beforeEach(() => catalog.init({ file: null }));

describe('services-catalog', () => {
    test('a package without a GitHub repository, or one GitHub does not answer for, still lists', async () => {
        catalog.setFetch(registry(STATE));
        const r = await catalog.catalog(['hobbyquaker'], { now: 1000 });
        // lgtv2mqtt has no repository field at all
        expect(r.packages[1]).toMatchObject({ name: 'lgtv2mqtt', stars: null, owner: null, ownerUrl: null });
        expect(r.errors).toEqual([]);
    });

    test('githubSlug reads owner and repo out of the usual repository urls', () => {
        expect(catalog.githubSlug('https://github.com/hobbyquaker/cul2mqtt')).toEqual({ owner: 'hobbyquaker', repo: 'cul2mqtt' });
        expect(catalog.githubSlug('git+ssh://git@github.com/a/b.git')).toEqual({ owner: 'a', repo: 'b' });
        expect(catalog.githubSlug('https://gitlab.com/a/b')).toBeNull();
        expect(catalog.githubSlug(null)).toBeNull();
    });

    test("members = trusted publishers' packages whose latest depends on the core; deprecated skipped", async () => {
        catalog.setFetch(registry(STATE));
        const r = await catalog.catalog(['hobbyquaker'], { now: 1000 });
        expect(r.packages.map((p) => p.name)).toEqual(['cul2mqtt', 'lgtv2mqtt']);
        expect(r.packages[0]).toMatchObject({
            name: 'cul2mqtt',
            version: '1.1.2',
            coreRange: '^0.6.0',
            publisher: 'hobbyquaker',
            stars: 42,
            owner: 'hobbyquaker',
            ownerUrl: 'https://github.com/hobbyquaker',
            description: 'CUL',
            homepage: 'https://github.com/hobbyquaker/cul2mqtt',
            repository: 'https://github.com/hobbyquaker/cul2mqtt',
            mqttInterfaces: { spec: '2.0', needs: ['serial'] },
            maintainers: ['hobbyquaker'],
        });
        expect(r.errors).toEqual([]);
        expect(r.cached).toBe(false);
    });

    test('several publishers, invalid names dropped, cache and refresh', async () => {
        let calls = 0;
        const f = registry(STATE);
        catalog.setFetch((...a) => (calls++, f(...a)));
        let r = await catalog.catalog(['hobbyquaker', 'someone', 'bad name!'], { now: 1000 });
        expect(r.publishers).toEqual(['hobbyquaker', 'someone']);
        expect(r.packages.map((p) => p.name)).toEqual(['cul2mqtt', 'foo2mqtt', 'lgtv2mqtt']);
        const n = calls;
        r = await catalog.catalog(['hobbyquaker', 'someone'], { now: 2000 });
        expect(r.cached).toBe(true);
        expect(calls).toBe(n);
        r = await catalog.catalog(['hobbyquaker', 'someone'], { now: 3000, force: true, wait: true });
        expect(r.cached).toBe(false);
        expect(calls).toBeGreaterThan(n);
        expect((await catalog.catalog([], { now: 1 })).packages).toEqual([]);
    });

    test('a failing publisher is reported, the rest still lists; a dead registry keeps the last good list', async () => {
        catalog.setFetch(registry({ ...STATE, search: { hobbyquaker: STATE.search.hobbyquaker } }));
        let r = await catalog.catalog(['hobbyquaker', 'someone'], { now: 1000 });
        expect(r.packages.map((p) => p.name)).toEqual(['cul2mqtt', 'lgtv2mqtt']);
        expect(r.errors).toEqual([{ publisher: 'someone', error: expect.stringMatching(/500/) }]);
        catalog.setFetch(async () => ({ ok: false, status: 503 }));
        r = await catalog.catalog(['hobbyquaker', 'someone'], { now: 5000, force: true, wait: true });
        expect(r.stale).toBe(true);
        expect(r.packages.map((p) => p.name)).toEqual(['cul2mqtt', 'lgtv2mqtt']);
    });

    describe('adapters by other authors', () => {
        const core = { 'mqtt-interfaces-core': '^0.8.0' };
        const OTHERS = {
            ...STATE,
            keyword: ['tado2mqtt', 'denon2mqtt', 'cul2mqtt', 'unrelated', 'gone2mqtt', 'theirs-old', '@x/scoped', 'nobody2mqtt'],
            search: { ...STATE.search, stranger: ['tado2mqtt', 'denon2mqtt', 'nokeyword2mqtt'] },
            packages: {
                ...STATE.packages,
                'tado2mqtt': { latest: '0.1.0', dependencies: core, maintainers: ['Stranger'] },
                'denon2mqtt': { latest: '0.1.0', dependencies: core, maintainers: ['stranger', 'colleague'] },
                'nokeyword2mqtt': { latest: '0.1.0', dependencies: core, maintainers: ['stranger'] },
                'unrelated': { latest: '1.0.0', dependencies: { mqtt: '^5.0.0' }, maintainers: ['stranger'] },
                'theirs-old': { latest: '1.0.0', dependencies: core, maintainers: ['stranger'], deprecated: 'gone' },
                'nobody2mqtt': { latest: '1.0.0', dependencies: core, maintainers: [] },
            },
        };
        const names = (l) => l.map((p) => p.name);

        test('found by the keyword, listed apart from the installable ones', async () => {
            catalog.setFetch(registry(OTHERS));
            const r = await catalog.catalog(['hobbyquaker'], { now: 1000 });
            expect(names(r.packages)).toEqual(['cul2mqtt', 'lgtv2mqtt']);
            expect(names(r.others)).toEqual(['denon2mqtt', 'tado2mqtt']);
            expect(r.others[1]).toMatchObject({ publisher: 'stranger', coreRange: '^0.8.0', version: '0.1.0' });
            expect(r.errors).toEqual([{ package: 'gone2mqtt', error: expect.stringMatching(/404/) }]);
        });

        test('a package one of whose maintainers is trusted is no stranger, whatever the search says', async () => {
            catalog.setFetch(registry({ ...OTHERS, search: { ...OTHERS.search, colleague: [] } }));
            const r = await catalog.catalog(['colleague'], { now: 1000 });
            expect(r.packages).toEqual([expect.objectContaining({ name: 'denon2mqtt', publisher: 'colleague' })]);
            expect(names(r.others)).toContain('tado2mqtt');
        });

        test('trusted() moves the known ones over at once, the sweep behind it finds the rest', async () => {
            catalog.setFetch(registry(OTHERS));
            await catalog.catalog(['hobbyquaker']);
            catalog.trusted(['hobbyquaker', 'stranger']);
            let r = await catalog.catalog(['hobbyquaker', 'stranger']);
            expect(r.refreshing).toBe(true);
            expect(names(r.packages)).toEqual(['cul2mqtt', 'denon2mqtt', 'lgtv2mqtt', 'tado2mqtt']);
            expect(r.others).toEqual([]);
            r = await catalog.catalog(['hobbyquaker', 'stranger'], { wait: true });
            expect(names(r.packages)).toContain('nokeyword2mqtt');
        });

        test('what a stranger wrote into the package cannot become a script link or break the page', async () => {
            const evil = (o) => ({ latest: '1.0.0', dependencies: core, maintainers: ['stranger'], ...o });
            catalog.setFetch(
                registry({
                    ...OTHERS,
                    keyword: ['a2mqtt', 'b2mqtt', 'c2mqtt'],
                    packages: {
                        ...OTHERS.packages,
                        a2mqtt: evil({ repository: 'javascript:alert(1)//github.com/x/y', homepage: 'javascript:alert(1)', mqttInterfaces: { needs: 'network' } }),
                        b2mqtt: evil({ repository: { url: 'javascript:alert(1)' }, description: { x: 1 }, mqttInterfaces: { needs: ['network', 'network', { a: 1 }] } }),
                        c2mqtt: evil({ repository: { url: 'https://gitlab.com/x/y.git' }, homepage: 'https://example.org/' }),
                    },
                }),
            );
            const [a, b, c] = (await catalog.catalog(['hobbyquaker'], { now: 1000 })).others;
            expect(a).toMatchObject({ repository: 'https://github.com/x/y', homepage: null, mqttInterfaces: { needs: [] } });
            expect(b).toMatchObject({ repository: null, description: '', mqttInterfaces: { needs: ['network'] } });
            expect(c).toMatchObject({ repository: 'https://gitlab.com/x/y', homepage: 'https://example.org/' });
        });

        test('a sweep for the old list that ends later does not undo the trust', async () => {
            catalog.setFetch(registry(OTHERS));
            await catalog.catalog(['hobbyquaker']);
            const old = catalog.catalog(['hobbyquaker'], { force: true, wait: true });
            catalog.trusted(['hobbyquaker', 'stranger']);
            await old;
            const r = await catalog.catalog(['hobbyquaker', 'stranger']);
            expect(names(r.packages)).toContain('tado2mqtt');
        });

        test('when only that search fails, the last known ones stay', async () => {
            catalog.setFetch(registry(OTHERS));
            await catalog.catalog(['hobbyquaker'], { now: 1000 });
            catalog.setFetch(registry({ ...OTHERS, keyword: null }));
            const r = await catalog.catalog(['hobbyquaker'], { now: 2000, force: true, wait: true });
            expect(names(r.others)).toEqual(['denon2mqtt', 'tado2mqtt']);
            expect(r.errors).toEqual([{ search: 'other authors', error: expect.stringMatching(/500/) }]);
        });

        test('a cached list from before is shown and asked for again', async () => {
            const fs = require('fs');
            const file = require('path').join(fs.mkdtempSync(require('path').join(require('os').tmpdir(), 'she-cat-')), 'catalog.json');
            fs.writeFileSync(file, JSON.stringify({ key: 'hobbyquaker', ts: Date.now(), result: { packages: [{ name: 'cul2mqtt' }], errors: [] } }));
            catalog.init({ file });
            catalog.setFetch(registry(OTHERS));
            const first = await catalog.catalog(['hobbyquaker']);
            expect(first).toMatchObject({ cached: true, refreshing: true });
            expect(names((await catalog.catalog(['hobbyquaker'], { wait: true })).others)).toEqual(['denon2mqtt', 'tado2mqtt']);
        });
    });
});
