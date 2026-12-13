'use strict';

/**
 * Find Home Assistant instances on the network, for the settings page.
 *
 * HA announces itself over mDNS/zeroconf as `_home-assistant._tcp.local` with TXT records (location_name, version,
 * uuid, internal_url, external_url, base_url). Where multicast does not reach (she in a container on a bridge
 * network), the usual names are tried: homeassistant.local, homeassistant (a container name), localhost — an
 * instance answers `/manifest.json` with its name. The probes count only when mDNS found nothing.
 */

const SERVICE = '_home-assistant._tcp.local';

function txtRecords(data) {
    const out = {};
    for (const b of Array.isArray(data) ? data : [data]) {
        const s = Buffer.isBuffer(b) ? b.toString('utf8') : String(b ?? '');
        const i = s.indexOf('=');
        if (i > 0) out[s.slice(0, i)] = s.slice(i + 1);
    }
    return out;
}

function cleanUrl(u) {
    try {
        const x = new URL(u);
        if (!['http:', 'https:'].includes(x.protocol)) return null;
        return x.origin + x.pathname.replace(/\/+$/, '');
    } catch {
        return null;
    }
}

/**
 * The instances that answer an mDNS query within the time, from the answers' records.
 * @param {{ timeoutMs?: number, mdnsFactory?: () => any }} [opts]
 * @returns {Promise<Array<{ url: string, name: string|null, version: string|null, uuid: string|null, urls: string[], source: 'mdns' }>>}
 */
function browseMdns({ timeoutMs = 2500, mdnsFactory } = {}) {
    return new Promise((resolve) => {
        let mdns;
        try {
            mdns = (mdnsFactory || (() => require('multicast-dns')()))();
        } catch {
            resolve([]);
            return;
        }
        const ptr = new Set();
        const srv = new Map(); // instance → { target, port }
        const txt = new Map(); // instance → records
        const addr = new Map(); // host → [ip]
        const onRecord = (r) => {
            if (!r || !r.name) return;
            if (r.type === 'PTR' && r.name === SERVICE) ptr.add(r.data);
            else if (r.type === 'SRV') srv.set(r.name, { target: r.data?.target, port: r.data?.port });
            else if (r.type === 'TXT') txt.set(r.name, txtRecords(r.data));
            else if (r.type === 'A') addr.set(r.name, [...(addr.get(r.name) || []), r.data]);
        };
        mdns.on('response', (res) => {
            for (const r of [...(res.answers || []), ...(res.additionals || [])]) onRecord(r);
        });
        mdns.on('error', () => {});
        try {
            mdns.query({ questions: [{ name: SERVICE, type: 'PTR' }] });
        } catch {
            /* no multicast here */
        }
        setTimeout(() => {
            try {
                mdns.destroy();
            } catch {
                /* closed */
            }
            const out = [];
            for (const inst of new Set([...ptr, ...srv.keys(), ...txt.keys()])) {
                if (!inst.endsWith(SERVICE)) continue;
                const t = txt.get(inst) || {};
                const s = srv.get(inst);
                const urls = [t.internal_url, t.base_url, t.external_url].map(cleanUrl).filter(Boolean);
                const ip = s?.target ? (addr.get(s.target) || [])[0] : undefined;
                if (ip && s?.port) urls.push(`http://${ip}:${s.port}`);
                if (s?.target && s?.port) urls.push(`http://${s.target.replace(/\.$/, '')}:${s.port}`);
                const unique = [...new Set(urls)];
                if (!unique.length) continue;
                const label = inst.slice(0, -SERVICE.length - 1);
                out.push({ url: unique[0], urls: unique, name: t.location_name || label || null, version: t.version || null, uuid: t.uuid || null, source: 'mdns' });
            }
            resolve(out);
        }, timeoutMs);
    });
}

const PROBE_URLS = ['http://homeassistant.local:8123', 'http://homeassistant:8123', 'http://localhost:8123'];

/** whether an HA answers at the URL (its web manifest names it) */
async function probeUrl(url, { fetchImpl = fetch, probeTimeoutMs = 1500 } = {}) {
    try {
        const res = await fetchImpl(url + '/manifest.json', { signal: AbortSignal.timeout(probeTimeoutMs), redirect: 'manual' });
        if (!res.ok) return null;
        const json = await res.json();
        if (!/home assistant/i.test(String(json?.name || ''))) return null;
        return { url, urls: [url], name: null, version: null, uuid: null, source: 'probe' };
    } catch {
        return null;
    }
}

/**
 * The instances mDNS found; the probes' only where mDNS found none (a probed name usually reaches an announced
 * instance under another address, and a probe cannot tell).
 * @param {{ timeoutMs?: number, mdnsFactory?: () => any, fetchImpl?: Function, probeUrls?: string[] }} [opts]
 */
async function discover(opts = {}) {
    const [mdns, probes] = await Promise.all([browseMdns(opts), Promise.all((opts.probeUrls || PROBE_URLS).map((u) => probeUrl(u, opts)))]);
    return mdns.length ? mdns : probes.filter(Boolean);
}

module.exports = { discover, browseMdns, probeUrl, txtRecords, PROBE_URLS, SERVICE };
