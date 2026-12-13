'use strict';

/**
 * What an AI chat answer cost: tokens, money and how full the model's context was.
 *
 * Usage objects keep the shape the journal has always logged — prompt_tokens (input not read from or written to the
 * cache), completion_tokens, cache_read_tokens, cache_write_tokens — plus `cost` in US dollars where the provider
 * reports it (OpenRouter). A cost is otherwise computed from Anthropic's list prices below and marked approximate.
 */

/** when the price table below was taken from Anthropic's list prices */
const PRICES_DATE = '2026-11-03';

/** per million tokens in US dollars: input, output, cache read; a (5-minute) cache write is 1.25 times the input */
const ANTHROPIC_PRICES = {
    'claude-fable-5-2': [8, 40, 0.2],
    'claude-fable-5-1': [10, 50, 1],
    'claude-fable-5': [10, 50, 1],
    'claude-opus-5-5': [4, 20, 0.2],
    'claude-opus-5': [5, 25, 0.5],
    'claude-opus-4-8': [5, 25, 0.5],
    'claude-opus-4-7': [5, 25, 0.5],
    'claude-opus-4-6': [5, 25, 0.5],
    'claude-sonnet-5-5': [2, 10, 0.1],
    'claude-sonnet-5': [2, 10, 0.2],
    'claude-sonnet-4-6': [3, 15, 0.3],
    'claude-haiku-5-5': [0.1, 0.5, 0.01],
    'claude-haiku-4-5': [1, 5, 0.1],
};

/** context windows of the models in the table, for when the models endpoint could not be read */
const ANTHROPIC_CONTEXT = { 'claude-haiku-4-5': 200000 };
const ANTHROPIC_CONTEXT_DEFAULT = 1000000;

/** an OpenAI-compatible entry that talks to OpenRouter (it reports the cost of every answer) */
function isOpenRouter(ai) {
    try {
        return /(^|\.)openrouter\.ai$/i.test(new URL(String(ai?.baseUrl || '')).hostname);
    } catch {
        return false;
    }
}

function num(v) {
    return typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : 0;
}

/** an OpenAI-compatible usage (OpenRouter's cache and cost fields included) in the journal's shape */
function openAiUsage(u) {
    if (!u || typeof u !== 'object') return undefined;
    const read = num(u.prompt_tokens_details?.cached_tokens);
    const write = num(u.prompt_tokens_details?.cache_write_tokens);
    const usage = { prompt_tokens: Math.max(0, num(u.prompt_tokens) - read - write), completion_tokens: num(u.completion_tokens) };
    if (read) usage.cache_read_tokens = read;
    if (write) usage.cache_write_tokens = write;
    if (typeof u.cost === 'number' && Number.isFinite(u.cost)) usage.cost = u.cost;
    return usage;
}

/** two usages summed; a cost only while both have one */
function addUsage(a, b) {
    if (!a) return b ? { ...b } : undefined;
    if (!b) return { ...a };
    const r = {
        prompt_tokens: num(a.prompt_tokens) + num(b.prompt_tokens),
        completion_tokens: num(a.completion_tokens) + num(b.completion_tokens),
    };
    const read = num(a.cache_read_tokens) + num(b.cache_read_tokens);
    const write = num(a.cache_write_tokens) + num(b.cache_write_tokens);
    if (read) r.cache_read_tokens = read;
    if (write) r.cache_write_tokens = write;
    if (typeof a.cost === 'number' && typeof b.cost === 'number') r.cost = a.cost + b.cost;
    return r;
}

/** the tokens a request carried in: uncached, cache reads and cache writes */
function inputTokens(u) {
    return u ? num(u.prompt_tokens) + num(u.cache_read_tokens) + num(u.cache_write_tokens) : 0;
}

/**
 * What a usage cost: the provider's figure (exact), else Anthropic's list price for its model (approximate), else
 * from a per-token price the provider's model list gave (approximate), else nothing.
 * @param {{ provider?: string }} ai
 * @param {string} model
 * @param {object|undefined} usage
 * @param {{ in: number, out: number }|null} [listPrice]  — per million tokens, from the provider's model list
 * @returns {{ cost?: number, approx?: boolean }}
 */
function costOf(ai, model, usage, listPrice) {
    if (!usage) return {};
    if (typeof usage.cost === 'number') return { cost: usage.cost, approx: false };
    const t = ai?.provider === 'anthropic' ? ANTHROPIC_PRICES[String(model || '').trim()] : null;
    if (t) {
        const [pin, pout, pread] = t;
        const c = (num(usage.prompt_tokens) * pin + num(usage.completion_tokens) * pout + num(usage.cache_read_tokens) * pread + num(usage.cache_write_tokens) * pin * 1.25) / 1e6;
        return { cost: c, approx: true };
    }
    if (listPrice && Number.isFinite(listPrice.in) && Number.isFinite(listPrice.out)) {
        return { cost: (inputTokens(usage) * listPrice.in + num(usage.completion_tokens) * listPrice.out) / 1e6, approx: true };
    }
    return {};
}

// ---------------------------------------------------------------------------
// Model facts from the providers' model lists: context window and list price, per provider entry and model
// ---------------------------------------------------------------------------

const _facts = new Map(); // `${entryId}\n${model}` → { context?: number, price?: { in, out } }

function factsKey(ai, model) {
    return `${ai?.id || ai?.provider || ''}\n${model}`;
}

/** remember what a model list said about a model */
function rememberModel(ai, model, facts) {
    if (!model || !facts) return;
    const prev = _facts.get(factsKey(ai, model)) || {};
    _facts.set(factsKey(ai, model), { ...prev, ...facts });
}

/** OpenRouter's price per token (a decimal string) per million tokens */
function perMillion(s) {
    const f = parseFloat(s);
    return Number.isFinite(f) && f >= 0 ? f * 1e6 : undefined;
}

/** what an OpenAI-compatible model list entry says (OpenRouter's context_length and pricing) */
function factsFromOpenAiModel(m) {
    const facts = {};
    if (num(m?.context_length)) facts.context = m.context_length;
    const pin = perMillion(m?.pricing?.prompt);
    const pout = perMillion(m?.pricing?.completion);
    if (pin !== undefined && pout !== undefined) facts.price = { in: pin, out: pout };
    return facts;
}

/**
 * The model's context window in tokens, or undefined: from the model list when it was read, Anthropic's known
 * windows otherwise.
 */
function contextWindow(ai, model) {
    const f = _facts.get(factsKey(ai, model));
    if (f?.context) return f.context;
    if (ai?.provider === 'anthropic') {
        const id = String(model || '').trim();
        if (ANTHROPIC_CONTEXT[id]) return ANTHROPIC_CONTEXT[id];
        if (ANTHROPIC_PRICES[id]) return ANTHROPIC_CONTEXT_DEFAULT;
    }
    return undefined;
}

/** the list price of a model, per million tokens, or null */
function listPrice(ai, model) {
    return _facts.get(factsKey(ai, model))?.price || null;
}

/**
 * The usage event the chat gets after an answer.
 * @param {{ provider?: string }} ai
 * @param {string} model
 * @param {object|undefined} usage  — summed over the answer's requests
 * @param {object|undefined} last   — the usage of the answer's last request (how full the context was)
 */
function usageEvent(ai, model, usage, last) {
    if (!usage) return null;
    const ev = { type: 'usage', usage, model };
    const { cost, approx } = costOf(ai, model, usage, listPrice(ai, model));
    if (cost !== undefined) {
        ev.cost = cost;
        if (approx) ev.approx = true;
    }
    const ctx = inputTokens(last || usage) + num((last || usage).completion_tokens);
    if (ctx) ev.context = ctx;
    const win = contextWindow(ai, model);
    if (win) ev.contextWindow = win;
    return ev;
}

module.exports = {
    PRICES_DATE,
    ANTHROPIC_PRICES,
    isOpenRouter,
    openAiUsage,
    addUsage,
    inputTokens,
    costOf,
    rememberModel,
    factsFromOpenAiModel,
    contextWindow,
    listPrice,
    usageEvent,
    _reset: () => _facts.clear(),
};
