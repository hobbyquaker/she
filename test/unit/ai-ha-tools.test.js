'use strict';

const { executeTool, TOOL_DEFINITIONS, HA_TOOLS } = require('../../src/web/ai-tools');
const { buildSystemPromptParts, houseSection, featureParts } = require('../../src/web/ai-context');
const { _tools } = require('../../src/web/ai-api');
const haApi = require('../../src/web/ha-api');

function haStore(records) {
    const m = new Map(records.map((r) => [`ha::${r.entity_id}`, r]));
    return { keys: (p) => [...m.keys()].filter((k) => k.startsWith(p)), get: (k) => m.get(k) };
}

const store = haStore([
    {
        entity_id: 'light.kitchen',
        state: 'on',
        attributes: { friendly_name: 'Kitchen ceiling', brightness: 200 },
        last_changed: '2026-12-13T10:00:00.000Z',
        last_updated: '2026-12-13T10:00:00.000Z',
    },
    { entity_id: 'light.hall', state: 'off', attributes: { friendly_name: 'Hall' }, last_changed: '2026-12-13T09:00:00.000Z', last_updated: '2026-12-13T09:00:00.000Z' },
    {
        entity_id: 'sensor.kitchen_temperature',
        state: '21.5',
        attributes: { friendly_name: 'Kitchen temperature', unit_of_measurement: '°C' },
        last_changed: '2026-12-13T10:05:00.000Z',
        last_updated: '2026-12-13T10:05:00.000Z',
    },
]);
const ha = { status: () => 'ready' };

describe('HA entity tools', () => {
    it('are defined', () => {
        const names = TOOL_DEFINITIONS.map((t) => t.function.name);
        for (const n of HA_TOOLS) expect(names).toContain(n);
    });

    it('search by words over id and name, by domain and by state', async () => {
        let out = await executeTool('search_ha_entities', { query: 'kitchen' }, { store, ha });
        expect(out).toMatch(/^2 entities matched/);
        expect(out).toContain('sensor.kitchen_temperature: "21.5" °C — Kitchen temperature');
        out = await executeTool('search_ha_entities', { domain: 'light', state: 'off' }, { store, ha });
        expect(out).toMatch(/^1 entity matched/);
        expect(out).toContain('light.hall: "off" — Hall');
        out = await executeTool('search_ha_entities', { query: 'kitchen ceiling' }, { store, ha });
        expect(out).toContain('light.kitchen');
        expect(out).not.toContain('sensor.kitchen');
    });

    it('pages a long result', async () => {
        const out = await executeTool('search_ha_entities', { limit: 1 }, { store, ha });
        expect(out).toMatch(/2 more: call again with offset 1/);
    });

    it('marks values of a connection that is not ready', async () => {
        const out = await executeTool('search_ha_entities', { domain: 'light' }, { store, ha: { status: () => 'stale' } });
        expect(out).toMatch(/connection stale/);
    });

    it('get the full records of several entities', async () => {
        const out = await executeTool('get_ha_entity', { entity_ids: ['light.kitchen', 'light.nope'] }, { store, ha });
        expect(out).toContain('"brightness":200');
        expect(out).toContain('light.nope: not found');
    });

    it('answer that HA is not connected without the connection', async () => {
        expect(await executeTool('get_ha_entity', { entity_id: 'light.kitchen' }, { store })).toMatch(/not connected/);
    });

    it('are offered only with the connection', () => {
        const names = (ctx) => _tools.toolsFor({ provider: 'anthropic' }, ctx).map((t) => t.name);
        expect(names({})).not.toContain('search_ha_entities');
        expect(names({ ha })).toEqual(expect.arrayContaining(['search_ha_entities', 'get_ha_entity']));
    });
});

describe('the prompt without and with HA', () => {
    const parts = (ha) => buildSystemPromptParts({ tools: true }, null, null, null, null, [], { toolsOffered: true, ha }).staticText;

    it('leaves the she.ha reference and the HA tool guidance out while HA is not configured', () => {
        const off = parts(false);
        expect(off).not.toMatch(/she\.ha\./);
        expect(off).not.toMatch(/search_ha_entities/);
        expect(off).not.toMatch(/<!--/);
        const on = parts(true);
        expect(on).toMatch(/she\.ha\.callService/);
        expect(on).toMatch(/search_ha_entities/);
        expect(on).not.toMatch(/<!--/);
    });

    it('does the same in the compact reference', () => {
        const compact = (ha) => buildSystemPromptParts({}, null, null, null, null, [], { profile: 'compact', toolsOffered: false, ha }).staticText;
        expect(compact(false)).not.toMatch(/she\.ha\./);
        expect(compact(true)).toMatch(/she\.ha\.getState/);
    });

    it('keeps unmarked text and drops only the marked parts', () => {
        expect(featureParts('a\n<!-- if:ha -->\nx\n<!-- /if:ha -->\nb', { ha: false })).toBe('a\nb');
        expect(featureParts('a\n<!-- if:ha -->\nx\n<!-- /if:ha -->\nb', { ha: true })).toBe('a\nx\nb');
    });

    it('names the HA connection in the house section only when there is one', () => {
        const withHa = houseSection(null, null, [], [], {
            status: 'ready',
            count: 1145,
            domains: [
                ['sensor', 600],
                ['light', 40],
            ],
        });
        expect(withHa).toMatch(/Home Assistant is connected directly \(she\.ha, status ready\): about 1100 entities; domains sensor \(600\), light \(40\)/);
        expect(houseSection(null, null, [], [], null)).toBe('');
    });

    it('ha-api exposes no hub before init', () => {
        expect(haApi.hub()).toBeNull();
    });
});
