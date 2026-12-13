'use strict';

/**
 * AI Assistant REST API — Express router mounted at /she/ai
 *
 * Proxies chat requests to a configured LLM provider (Ollama, LM Studio,
 * OpenAI, or Anthropic), assembling context (MQTT state, sheDB doc IDs,
 * Matter devices, she API reference) server-side based on per-request flags.
 *
 * Routes:
 *   GET  /she/ai/config        → { configured, provider, model, baseUrl }
 *   POST /she/ai/chat          → { message, usage? }           (non-streaming)
 *   POST /she/ai/chat/stream   → SSE  data: {"token":"..."}    (streaming)
 *                                     data: [DONE]
 *
 * Call init(store) once after the state store is created.
 */

const express = require('express');
const fs = require('fs');
const crypto = require('crypto');
const path = require('path');

const { buildSystemPrompt, buildSystemPromptParts, houseSection, profileFor, stripThinking, thinkFilter } = require('./ai-context');
const { TOOL_DEFINITIONS, TOOL_DEFINITIONS_ANTHROPIC, HA_TOOLS, executeTool } = require('./ai-tools');
const aiUsage = require('./ai-usage');
const { STORAGE_ROOT } = require('../lib/storage');
const memory = require('./ai-memory');
const drafts = require('./ai-drafts');

const router = express.Router();
let _store = null;

/**
 * @param {import('../lib/state-store')} store
 */
let _log = console;

let _introspect = null;

/**
 * @param {object} store
 * @param {{ error: Function, warn: Function }} [log] — the daemon's logger; console until init
 * @param {object} [introspect] — read-only views of the daemon (scripts, stats, health, services, devices)
 */
function init(store, log, introspect) {
    _introspect = introspect || null;
    memory.init(path.join(STORAGE_ROOT, 'ai'), (t) => {
        try {
            return require('../lib/secrets').redact(t);
        } catch {
            return t;
        }
    });
    setNotesProvider(() => memory.list());
    drafts.init(path.join(STORAGE_ROOT, 'ai', 'drafts'));
    if (log) _log = log;
    _store = store;
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/**
 * Read the ai config section from config.json.
 * Returns null if unavailable.
 * @param {string|undefined} configPath
 * @returns {{ provider?: string, baseUrl?: string, model?: string, apiKey?: string }|null}
 */
function readAiConfig(configPath, providerId) {
    if (!configPath) return null;
    let raw;
    try {
        raw = JSON.parse(fs.readFileSync(configPath, 'utf8')).ai || null;
    } catch {
        return null;
    }
    return resolveAi(raw, providerId);
}

const ENTRY_KEYS = ['provider', 'baseUrl', 'model', 'apiKey'];

/**
 * The provider entries of an `ai` config section (roadmap I14). Two shapes are read:
 *   { provider, model, baseUrl, apiKey, …settings }                       — one entry, id = provider
 *   { providers: [{ id, label, provider, model, baseUrl, apiKey }], default, …settings }
 * Settings (toolResultChars, fetchAllow, elasticIndex) live on the section and apply to every entry.
 * @returns {{ providers: Array<object>, defaultId: string|null, settings: object }}
 */
function normalizeAiConfig(raw) {
    if (!raw || typeof raw !== 'object') return { providers: [], defaultId: null, settings: {} };
    const settings = {};
    for (const k of Object.keys(raw)) if (!ENTRY_KEYS.includes(k) && k !== 'providers' && k !== 'default') settings[k] = raw[k];
    let providers = [];
    if (Array.isArray(raw.providers)) {
        providers = raw.providers
            .filter((e) => e && typeof e === 'object' && e.provider)
            .map((e, i) => ({
                id: String(e.id || e.provider + (i ? '-' + i : '')),
                label: String(e.label || e.id || e.provider),
                provider: e.provider,
                baseUrl: e.baseUrl || '',
                model: e.model || '',
                apiKey: e.apiKey || '',
            }));
    } else if (raw.provider) {
        providers = [
            { id: String(raw.provider), label: String(raw.provider), provider: raw.provider, baseUrl: raw.baseUrl || '', model: raw.model || '', apiKey: raw.apiKey || '' },
        ];
    }
    const defaultId = providers.some((e) => e.id === raw.default) ? raw.default : providers[0]?.id || null;
    return { providers, defaultId, settings };
}

/**
 * One entry merged with the settings, in the shape the provider adapters take; the default entry when no id is
 * given; `null` when nothing is configured; `{ unknown: id }` when the id names no entry.
 */
function resolveAi(raw, providerId) {
    const { providers, defaultId, settings } = normalizeAiConfig(raw);
    if (!providers.length) return null;
    const id = providerId || defaultId;
    const entry = providers.find((e) => e.id === id);
    if (!entry) return { unknown: String(providerId) };
    return { ...settings, ...entry, providers: providers.map(({ apiKey: _k, ...pub }) => pub), defaultId };
}

// ---------------------------------------------------------------------------
// Provider adapters — non-streaming
// ---------------------------------------------------------------------------

/**
 * The URL of an OpenAI-compatible endpoint. A base URL that already ends in a version segment (`/v1`, `/v1beta`)
 * or in `/openai` (Groq `…/openai/v1`, Gemini `…/v1beta/openai`, a self-hosted `http://host:8080/v1`) gets the
 * path directly, any other (`http://localhost:1234`) gets `/v1` first. Without a base URL, provider `openai` is
 * OpenAI itself and anything else a local Ollama.
 * @param {{ provider?: string, baseUrl?: string }} config
 * @param {string} path  e.g. '/chat/completions'
 */
function openAiUrl(config, path) {
    const fallback = config.provider === 'openai' ? 'https://api.openai.com/v1' : 'http://localhost:11434';
    const base = (config.baseUrl || fallback).replace(/\/+$/, '');
    return (/\/(v\d+[a-z0-9]*|openai)$/i.test(base) ? base : base + '/v1') + path;
}

/** The base URL of Ollama's native API (/api/…): a trailing /v1 typed for the OpenAI-compatible calls is dropped */
function ollamaBase(ai) {
    return (ai.baseUrl || 'http://localhost:11434').replace(/\/+$/, '').replace(/\/v1$/i, '');
}

/**
 * @param {{ baseUrl?: string, model: string, apiKey?: string }} config
 * @param {Array<{role:string,content:string}>} messages
 * @param {Array|undefined} [tools]  — OpenAI tool definitions; omit to disable tool calling
 * @param {{ signal?: AbortSignal, maxTokens?: number }} [opts]  — a cancel signal and an answer cap for short, budgeted calls
 * @returns {{ message?: string, usage?: object, toolCalls?: Array, assistantMsg?: object }}
 */
async function callOpenAICompat(config, messages, tools, opts = {}) {
    const url = openAiUrl(config, '/chat/completions');
    const headers = { 'Content-Type': 'application/json' };
    if (config.apiKey) headers['Authorization'] = `Bearer ${config.apiKey}`;

    const body = { model: config.model, messages: plainMessages(messages), stream: false };
    if (tools?.length) body.tools = tools;
    if (opts.maxTokens) body.max_tokens = opts.maxTokens;

    const res = await fetch(url, {
        method: 'POST',
        headers,
        body: JSON.stringify(body),
        signal: opts.signal,
    });

    if (!res.ok) {
        const text = await res.text().catch(() => '');
        throw new Error(`LLM API error ${res.status}: ${text.slice(0, 300)}`);
    }

    const json = await res.json();
    const choice = json.choices?.[0];
    const usage = aiUsage.openAiUsage(json.usage);

    // Detect tool call response — some models return finish_reason 'stop' even with tool calls
    if (choice?.message?.tool_calls?.length) {
        return { toolCalls: choice.message.tool_calls, assistantMsg: choice.message, usage };
    }

    const message = stripThinking(choice?.message?.content ?? choice?.text ?? '');
    return { message, usage };
}

/**
 * @param {{ model: string, apiKey?: string }} config
 * @param {Array<{role:string,content:string}>} messages  — first may be role:'system'
 * @param {Array|undefined} [tools]  — Anthropic tool definitions; omit to disable tool calling
 * @param {{ signal?: AbortSignal, maxTokens?: number }} [opts]  — a cancel signal and an answer cap for short, budgeted calls
 * @returns {{ message?: string, usage?: object, toolCalls?: Array, assistantMsg?: Array }}
 */
async function callAnthropic(config, messages, tools, opts = {}) {
    const systemMsg = messages.find((m) => m.role === 'system');
    const userMessages = messages.filter((m) => m.role !== 'system');

    const headers = {
        'Content-Type': 'application/json',
        'x-api-key': config.apiKey || '',
        'anthropic-version': '2023-06-01',
    };

    const body = {
        model: config.model,
        system: anthropicSystem(systemMsg),
        messages: userMessages,
        // thinking tokens count against this on the current models; 4096 cut answers short
        max_tokens: opts.maxTokens || 16384,
    };
    if (tools?.length) body.tools = tools;

    const res = await fetch('https://api.anthropic.com/v1/messages', {
        method: 'POST',
        headers,
        body: JSON.stringify(body),
        signal: opts.signal,
    });

    if (!res.ok) {
        const text = await res.text().catch(() => '');
        throw new Error(`Anthropic API error ${res.status}: ${text.slice(0, 300)}`);
    }

    const json = await res.json();
    const usage = json.usage ? anthropicUsage(json.usage) : undefined;

    // Detect tool use response
    if (json.stop_reason === 'tool_use') {
        const toolCalls = (json.content || []).filter((b) => b.type === 'tool_use');
        return { toolCalls, assistantMsg: json.content, usage };
    }

    // an answer without any text block (e.g. only a thinking block) is reported, not shown as nothing:
    // the caller nudges once and otherwise turns `detail` into the error
    const message = answerText(json.content);
    const detail = message ? undefined : `stop_reason ${json.stop_reason}, content blocks: ${(json.content || []).map((b) => b.type).join(',') || 'none'}`;
    return { message, usage, detail, assistantMsg: json.content };
}

/**
 * The system message with its static part marked (roadmap I22): Anthropic gets it as two blocks with a cache
 * breakpoint after the static one; other providers get the joined text.
 */
function systemMessage(context, currentScript, currentView, currentDoc, extraFiles, ai, toolsOffered) {
    const profile = profileFor(ai);
    const house = houseSectionFor();
    const opts = { profile, house, toolsOffered, ha: !!haTools(), budgetChars: Number(ai?.promptBudgetChars) || undefined };
    const { staticText, dynamicText, dropped } = buildSystemPromptParts(context, currentScript ?? null, currentView ?? null, currentDoc ?? null, _store, extraFiles || [], opts);
    _log.debug(
        `ai chat: profile ${profile}, prompt ${Math.round((staticText.length + dynamicText.length) / 100) / 10}k chars (static ${Math.round(staticText.length / 100) / 10}k)${dropped.length ? ', left out ' + dropped.join(', ') : ''}`,
    );
    return { role: 'system', content: dynamicText ? staticText + '\n\n' + dynamicText : staticText, staticText, dynamicText };
}

/**
 * The Home Assistant connection for the tools, while HA is configured (switched on, even when it is offline);
 * null otherwise, and then neither the tools nor the she.ha reference reach the model.
 */
function haTools() {
    const hub = require('./ha-api').hub();
    return hub?.configured ? { status: () => hub.status() } : null;
}

/** what the house section says about HA: status, entity count, domains — from the cache keys, no copies */
function haSummary() {
    const ha = haTools();
    if (!ha || !_store?.keys) return null;
    const domains = new Map();
    let count = 0;
    for (const key of _store.keys('ha::')) {
        count++;
        const d = key.slice(4).split('.')[0];
        domains.set(d, (domains.get(d) || 0) + 1);
    }
    return { status: ha.status(), count, domains: [...domains] };
}

/** the derived house section from the daemon's state; empty outside the daemon (tests) */
let _notesProvider = () => [];
function setNotesProvider(fn) {
    _notesProvider = fn;
}
function houseSectionFor() {
    try {
        const cfg = _introspect?.config ? _introspect.config() : null;
        const instances = _introspect?.instances ? _introspect.instances() : [];
        return houseSection(cfg, _store?.mqttEntries ? _store.mqttEntries() : null, instances, _notesProvider() || [], haSummary());
    } catch (e) {
        _log.warn('ai chat: house section: ' + e.message);
        return '';
    }
}

/**
 * Headers for Ollama's native API (/api/tags, /api/show, /api/version, /api/ps). Ollama itself has no auth, but
 * one behind a reverse proxy or a compatible server may want the key like the OpenAI-compatible calls send it.
 * @param {{ apiKey?: string }} ai
 * @param {boolean} [json]
 */
function ollamaHeaders(ai, json = false) {
    const headers = json ? { 'Content-Type': 'application/json' } : {};
    if (ai?.apiKey) headers['Authorization'] = `Bearer ${ai.apiKey}`;
    return headers;
}

// Tool support of a local model (compact profile): Ollama says it in /api/show; others are assumed to support
// tools and get the retry-without-tools of the resolver when they do not.
const _toolSupport = new Map(); // `${baseUrl}|${model}` → { ok, at }
async function providerSupportsTools(ai) {
    if (!ai || ai.provider !== 'ollama') return true;
    const base = ollamaBase(ai);
    const key = base + '|' + ai.model;
    const cached = _toolSupport.get(key);
    if (cached && Date.now() - cached.at < 10 * 60 * 1000) return cached.ok;
    let ok = true;
    try {
        const r = await fetch(`${base}/api/show`, {
            method: 'POST',
            headers: ollamaHeaders(ai, true),
            body: JSON.stringify({ model: ai.model }),
            signal: AbortSignal.timeout(5000),
        });
        if (r.ok) {
            const json = await r.json();
            if (Array.isArray(json.capabilities)) ok = json.capabilities.includes('tools');
        }
    } catch {
        /* unknown: offer the tools */
    }
    _toolSupport.set(key, { ok, at: Date.now() });
    return ok;
}

/** Anthropic's `system`: the static part as a cached block, the dynamic part after it */
function anthropicSystem(systemMsg) {
    if (!systemMsg) return '';
    if (!systemMsg.staticText) return systemMsg.content || '';
    const blocks = [{ type: 'text', text: systemMsg.staticText, cache_control: { type: 'ephemeral' } }];
    if (systemMsg.dynamicText) blocks.push({ type: 'text', text: systemMsg.dynamicText });
    return blocks;
}

/** role and content only, for the OpenAI-compatible endpoints (the system message carries more) */
function plainMessages(messages) {
    return messages.map((m) => (m.role === 'system' ? { role: 'system', content: m.content } : m));
}

/**
 * What a provider may see of a conversation: role and content only. The chat page stores more on its messages
 * (tool events, timestamps) and Anthropic rejects unknown fields; empty messages are left out too (Anthropic
 * rejects empty text, and the chat saved empty answers before B-13).
 * @param {Array<{role:string,content:any}>} messages
 */
function providerMessages(messages) {
    return messages
        .filter((m) => m && typeof m.role === 'string')
        .map((m) => ({ role: m.role, content: m.content }))
        .filter((m) => (typeof m.content === 'string' ? m.content.trim() !== '' : Array.isArray(m.content) ? m.content.length > 0 : m.content != null));
}

/** the token counts the journal shows, cache reads included */
function anthropicUsage(u) {
    const usage = { prompt_tokens: u.input_tokens, completion_tokens: u.output_tokens };
    if (u.cache_read_input_tokens) usage.cache_read_tokens = u.cache_read_input_tokens;
    if (u.cache_creation_input_tokens) usage.cache_write_tokens = u.cache_creation_input_tokens;
    return usage;
}

/**
 * The text of an Anthropic answer: every text block joined, other block types (thinking, tool_use) ignored.
 * @param {Array<{type:string,text?:string}>|undefined} content
 */
function answerText(content) {
    if (!Array.isArray(content)) return '';
    return content
        .filter((b) => b && b.type === 'text' && typeof b.text === 'string')
        .map((b) => b.text)
        .join('');
}

// ---------------------------------------------------------------------------
// Tool-calling resolver
// ---------------------------------------------------------------------------

/**
 * Run the tool-calling loop: call the LLM, execute any tool calls, repeat
 * until the model produces a plain text answer (no more tool calls).
 *
 * Emits { type:'tool_call', name, args } and { type:'tool_result', name, content }
 * events via onEvent (used for SSE feedback to the client).
 *
 * @param {{ provider: string, baseUrl?: string, model: string, apiKey?: string }} ai
 * @param {Array} messages  — initial message list (system prompt already included)
 * @param {{ store: any, scriptDir: string|null }} toolContext
 * @param {((event: object) => void)|undefined} onEvent
 * @returns {Promise<{ message: string, usage?: object }>}
 */
/** run a tool; a result of { text, event } sends the event to the chat and hands the text to the model */
/**
 * The tool calls of one round, executed concurrently (roadmap I31): the model is invited to ask for every
 * independent tool in the same turn, and a slow history query must not delay a topic lookup. The call events go
 * out first, in the model's order; each result event goes out as its tool finishes; the contents come back in
 * the model's order, so the tool_result blocks keep their ids.
 */
async function runToolCalls(calls, ctx, onEvent) {
    for (const c of calls) onEvent?.({ type: 'tool_call', name: c.name, args: c.args });
    return Promise.all(
        calls.map(async (c) => {
            const content = await runToolForChat(c.name, c.args, ctx, onEvent);
            onEvent?.({ type: 'tool_result', name: c.name, content });
            return content;
        }),
    );
}

async function runToolForChat(name, args, ctx, onEvent) {
    const out = await executeTool(name, args, ctx);
    if (out && typeof out === 'object') {
        if (out.event) onEvent?.(out.event);
        return String(out.text ?? '');
    }
    return String(out ?? '');
}

/** which tools a request may offer: the ones whose backing the context carries */
function toolAllowed(name, ctx) {
    if (HA_TOOLS.has(name)) return !!ctx.ha;
    if (name === 'remember' || name === 'forget') return !!ctx.memory;
    if (name === 'propose_script') return !!(ctx.drafts && ctx.scriptDir);
    if (name === 'publish_mqtt') return !!(ctx.publish && ctx.publish.mode !== 'off' && ctx.publish.send);
    return true;
}

function toolsFor(ai, ctx) {
    const isAnthropic = ai.provider === 'anthropic';
    return (isAnthropic ? TOOL_DEFINITIONS_ANTHROPIC : TOOL_DEFINITIONS).filter((t) => toolAllowed(isAnthropic ? t.name : t.function.name, ctx || {}));
}

async function resolveAndGetAnswer(ai, messages, toolContext, onEvent) {
    const isAnthropic = ai.provider === 'anthropic';
    const tools = toolsFor(ai, toolContext);
    // every request of the answer counts: the tool rounds, a nudge, the fallback; the last one says how full the context was
    let usage;
    let last;
    const call = async (msgs, withTools) => {
        const r = isAnthropic ? await callAnthropic(ai, msgs, withTools) : await callOpenAICompat(ai, msgs, withTools);
        usage = aiUsage.addUsage(usage, r.usage);
        if (r.usage) last = r.usage;
        return r;
    };
    let msgs = messages;
    let toolsUsed = false;
    // The tools stay on offer in every round (up to MAX_TOOL_ROUNDS): a search that was cut short can be refined,
    // and a history with tool_use blocks is only valid when the tools are defined. The round cap ends a model that
    // keeps calling tools; an empty final answer is nudged once below.
    const MAX_TOOL_ROUNDS = 8;

    for (let round = 0; round < MAX_TOOL_ROUNDS; round++) {
        let result;
        try {
            result = await call(msgs, tools);
        } catch (e) {
            if (round === 0) {
                // Model may not support tool calling — retry without tools
                result = await call(msgs);
            } else {
                throw e;
            }
        }

        // No tool calls → we have the final answer
        if (!result.toolCalls?.length) {
            if (!result.message) {
                // An answer without text (a thinking block only, or nothing): ask once for the answer itself.
                const nudgeMsgs = [
                    ...msgs,
                    {
                        role: 'user',
                        content: toolsUsed
                            ? 'Based on the information retrieved above, please now provide your complete response.'
                            : 'Please provide your complete response as text.',
                    },
                ];
                const nudged = await call(nudgeMsgs, toolsUsed ? tools : undefined);
                return { message: nudged.message ?? '', usage, last, detail: nudged.message ? undefined : nudged.detail || result.detail };
            }
            return { message: result.message ?? '', usage, last };
        }

        // Execute tool calls and append results to message history
        toolsUsed = true;
        if (isAnthropic) {
            // the assistant turn goes back unchanged: the current models bind their thinking blocks to the turn
            msgs = [...msgs, { role: 'assistant', content: result.assistantMsg }];
            const contents = await runToolCalls(
                result.toolCalls.map((tc) => ({ name: tc.name, args: tc.input || {} })),
                toolContext,
                onEvent,
            );
            const toolResultBlocks = result.toolCalls.map((tc, i) => ({ type: 'tool_result', tool_use_id: tc.id, content: contents[i] }));
            msgs = [...msgs, { role: 'user', content: toolResultBlocks }];
        } else {
            // Strip any draft content alongside tool_calls — if kept, the model reproduces
            // the (hallucinated) draft in round 1 instead of using the tool results.
            const assistantEntry = { ...result.assistantMsg, role: 'assistant' };
            if (assistantEntry.content && assistantEntry.tool_calls?.length) assistantEntry.content = null;
            msgs = [...msgs, assistantEntry];
            const calls = result.toolCalls.map((tc) => {
                let args;
                try {
                    args = JSON.parse(tc.function.arguments || '{}');
                } catch {
                    args = {};
                }
                return { name: tc.function.name, args };
            });
            const contents = await runToolCalls(calls, toolContext, onEvent);
            msgs = [...msgs, ...result.toolCalls.map((tc, i) => ({ role: 'tool', tool_call_id: tc.id, content: contents[i] }))];
        }
    }

    // The round cap was reached: ask for the answer with what was gathered (the tools stay defined - the history
    // holds tool_use blocks - but the request asks for text).
    const finalMsgs = [...msgs, { role: 'user', content: 'Please answer now with the information gathered so far; do not call any more tools.' }];
    const fallback = await call(finalMsgs, tools);
    return { message: fallback.message ?? '', usage, last, detail: fallback.message ? undefined : fallback.detail };
}

// ---------------------------------------------------------------------------
// Provider adapters — streaming
// ---------------------------------------------------------------------------

/**
 * Parse an SSE ReadableStream, calling onToken for each non-null extracted value.
 * @param {ReadableStream} body
 * @param {(json:object)=>string|null|undefined} tokenExtractor
 * @param {(token:string)=>void} onToken
 */
async function parseSseStream(body, tokenExtractor, onToken, onEvent) {
    const reader = body.getReader();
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
                    const json = JSON.parse(data);
                    if (onEvent) onEvent(json);
                    const token = tokenExtractor(json);
                    if (token) onToken(token);
                } catch {
                    // skip malformed JSON lines
                }
            }
        }
    } finally {
        reader.releaseLock();
    }
}

/**
 * Stream tokens from an OpenAI-compatible endpoint.
 * Calls onToken(str) for each chunk, resolves when stream ends.
 */
async function streamOpenAICompat(config, messages, onToken) {
    onToken = thinkFilter(onToken); // a thinking model's <think>…</think> never reaches the chat
    const url = openAiUrl(config, '/chat/completions');
    const headers = { 'Content-Type': 'application/json' };
    if (config.apiKey) headers['Authorization'] = `Bearer ${config.apiKey}`;

    const res = await fetch(url, {
        method: 'POST',
        headers,
        // the usage comes as a last chunk without choices (OpenRouter's with the cost)
        body: JSON.stringify({ model: config.model, messages: plainMessages(messages), stream: true, stream_options: { include_usage: true } }),
    });

    if (!res.ok) {
        const text = await res.text().catch(() => '');
        throw new Error(`LLM API error ${res.status}: ${text.slice(0, 300)}`);
    }

    let usage;
    await parseSseStream(
        res.body,
        (json) => json.choices?.[0]?.delta?.content,
        onToken,
        (json) => {
            if (json.usage) usage = aiUsage.openAiUsage(json.usage);
        },
    );
    return { usage };
}

/**
 * Stream tokens from Anthropic Messages API.
 */
async function streamAnthropic(config, messages, onToken) {
    const systemMsg = messages.find((m) => m.role === 'system');
    const userMessages = messages.filter((m) => m.role !== 'system');

    const headers = {
        'Content-Type': 'application/json',
        'x-api-key': config.apiKey || '',
        'anthropic-version': '2023-06-01',
    };

    const res = await fetch('https://api.anthropic.com/v1/messages', {
        method: 'POST',
        headers,
        body: JSON.stringify({
            model: config.model,
            system: anthropicSystem(systemMsg),
            messages: userMessages,
            max_tokens: 16384,
            stream: true,
        }),
    });

    if (!res.ok) {
        const text = await res.text().catch(() => '');
        throw new Error(`Anthropic API error ${res.status}: ${text.slice(0, 300)}`);
    }

    let usage;
    await parseSseStream(
        res.body,
        (json) => json.delta?.text,
        onToken,
        (json) => {
            if (json.type === 'message_start' && json.message?.usage) usage = anthropicUsage(json.message.usage);
            if (json.type === 'message_delta' && json.usage?.output_tokens && usage) usage.completion_tokens = json.usage.output_tokens;
        },
    );
    return { usage };
}

// ---------------------------------------------------------------------------
// Routes
// ---------------------------------------------------------------------------

// GET /she/ai/config
router.get('/config', (req, res) => {
    const ai = readAiConfig(req.app.locals.configPath);
    res.json({
        configured: !!(ai?.provider && ai?.model),
        provider: ai?.provider || '',
        model: ai?.model || '',
        baseUrl: ai?.baseUrl || '',
        // the entries without keys, and which one is the default (roadmap I14)
        default: ai?.defaultId || '',
        providers: ai?.providers || [],
    });
});

// Shown when the Anthropic models endpoint cannot be reached (no key, offline, 401): the current families.
const ANTHROPIC_FALLBACK_MODELS = ['claude-opus-5-5', 'claude-sonnet-5-5', 'claude-haiku-5-5', 'claude-haiku-4-5'];

/**
 * The models the configured Anthropic key may use: GET /v1/models, every page, newest first.
 * On failure the static fallback list with the error, so the chat still offers a choice.
 * @param {{ apiKey?: string }} ai
 * @returns {Promise<{ models: string[], names: Record<string,string>, error?: string }>}
 */
async function listAnthropicModels(ai) {
    const headers = { 'x-api-key': ai.apiKey || '', 'anthropic-version': '2023-06-01' };
    const all = [];
    try {
        let after = null;
        for (let page = 0; page < 20; page++) {
            const url = 'https://api.anthropic.com/v1/models?limit=100' + (after ? '&after_id=' + encodeURIComponent(after) : '');
            const r = await fetch(url, { headers });
            if (!r.ok) {
                const text = await r.text().catch(() => '');
                throw new Error(`Anthropic API error ${r.status}: ${text.slice(0, 200)}`);
            }
            const json = await r.json();
            for (const m of json.data || []) if (m && m.id) all.push(m);
            if (!json.has_more || !json.last_id) break;
            after = json.last_id;
        }
    } catch (e) {
        _log.warn('ai models: ' + e.message);
        return { models: ANTHROPIC_FALLBACK_MODELS.slice(), names: {}, error: e.message };
    }
    all.sort((a, b) => String(b.created_at || '').localeCompare(String(a.created_at || '')));
    const names = {};
    for (const m of all) {
        if (m.display_name) names[m.id] = m.display_name;
        if (m.max_input_tokens) aiUsage.rememberModel(ai, m.id, { context: m.max_input_tokens });
    }
    return { models: all.map((m) => m.id), names };
}

/**
 * GET …/models of an OpenAI-compatible entry; what the list says about context windows and prices (OpenRouter) is
 * remembered for the usage line.
 */
async function fetchOpenAiModels(ai, signal) {
    const h = { 'Content-Type': 'application/json' };
    if (ai.apiKey) h['Authorization'] = `Bearer ${ai.apiKey}`;
    const r = await fetch(openAiUrl(ai, '/models'), { headers: h, signal });
    if (!r.ok) throw new Error(`models list returned ${r.status}`);
    const json = await r.json();
    for (const m of json.data || []) if (m && m.id) aiUsage.rememberModel(ai, m.id, aiUsage.factsFromOpenAiModel(m));
    return json;
}

/**
 * Before the first usage line of an OpenRouter model the chat has not listed yet: read the model list once, so the
 * line can say how full the context is. Failures are left alone (the line goes without it).
 */
const _factsLoaded = new Set();
async function ensureModelFacts(ai, model) {
    if (!aiUsage.isOpenRouter(ai) || aiUsage.contextWindow(ai, model)) return;
    const key = ai.id || ai.provider;
    if (_factsLoaded.has(key)) return;
    _factsLoaded.add(key);
    try {
        await fetchOpenAiModels(ai, AbortSignal.timeout(5000));
    } catch (e) {
        _log.debug('ai models (usage): ' + e.message);
    }
}

/** the usage event of an answer, with what is known of the model's window */
async function answerUsage(ai, usage, last) {
    if (!usage) return null;
    await ensureModelFacts(ai, ai.model);
    return aiUsage.usageEvent(ai, ai.model, usage, last);
}

// GET /she/ai/models — list available models for the configured provider
router.get('/models', async (req, res) => {
    const ai = readAiConfig(req.app.locals.configPath, req.query.provider);
    if (ai?.unknown) return res.status(400).json({ error: `unknown AI provider entry "${ai.unknown}"`, models: [] });
    if (!ai?.provider) return res.json({ models: [] });

    const base = ollamaBase(ai);

    try {
        if (ai.provider === 'ollama') {
            const r = await fetch(`${base}/api/tags`, { headers: ollamaHeaders(ai) });
            if (!r.ok) throw new Error(`Ollama /api/tags returned ${r.status}`);
            const json = await r.json();
            const models = (json.models || [])
                .map((m) => m.name || m.model)
                .filter(Boolean)
                .sort();
            return res.json({ models });
        } else if (ai.provider === 'anthropic') {
            return res.json(await listAnthropicModels(ai));
        } else {
            // OpenAI-compatible (OpenAI, OpenRouter, LM Studio, self-hosted, …) — GET …/models
            const json = await fetchOpenAiModels(ai);
            const models = (json.data || [])
                .map((m) => m.id)
                .filter(Boolean)
                .sort();
            return res.json({ models });
        }
    } catch (e) {
        res.status(500).json({ error: e.message, models: [] });
    }
});

// GET /she/ai/model-info — Ollama-specific: version, model details, running models
// Query param: ?model=<name>  (defaults to configured model)
router.get('/model-info', async (req, res) => {
    const ai = readAiConfig(req.app.locals.configPath, req.query.provider);
    if (ai?.unknown) return res.status(400).json({ error: `unknown AI provider entry "${ai.unknown}"` });
    if (!ai?.provider || !ai?.model) return res.status(400).json({ error: 'Not configured' });
    if (ai.provider !== 'ollama') return res.status(400).json({ error: 'Model info is only available for Ollama' });

    const base = ollamaBase(ai);
    const model = typeof req.query.model === 'string' && req.query.model ? req.query.model : ai.model;

    const [versionRes, showRes, psRes] = await Promise.allSettled([
        fetch(`${base}/api/version`, { headers: ollamaHeaders(ai) }).then((r) => r.json()),
        fetch(`${base}/api/show`, {
            method: 'POST',
            headers: ollamaHeaders(ai, true),
            body: JSON.stringify({ name: model, model }),
        }).then((r) => r.json()),
        fetch(`${base}/api/ps`, { headers: ollamaHeaders(ai) }).then((r) => r.json()),
    ]);

    res.json({
        version: versionRes.status === 'fulfilled' ? versionRes.value.version : null,
        details: showRes.status === 'fulfilled' ? showRes.value.details : null,
        running: psRes.status === 'fulfilled' ? psRes.value.models || [] : null,
        contextLength: (() => {
            if (showRes.status !== 'fulfilled') return null;
            const info = showRes.value.model_info;
            if (!info || typeof info !== 'object') return null;
            const key = Object.keys(info).find((k) => k.endsWith('.context_length'));
            return key ? (info[key] ?? null) : null;
        })(),
    });
});

// POST /she/ai/prompt — return the current system prompt for preview
router.post('/prompt', (req, res) => {
    const { context = {}, currentScript, currentView, currentDoc, extraFiles } = req.body || {};
    try {
        const ai = readAiConfig(req.app.locals.configPath, typeof req.body?.providerOverride === 'string' ? req.body.providerOverride : undefined);
        const prompt = buildSystemPrompt(context, currentScript ?? null, currentView ?? null, currentDoc ?? null, _store, extraFiles || [], {
            profile: profileFor(ai),
            house: houseSectionFor(),
            toolsOffered: !!context.tools,
            ha: !!haTools(),
        });
        res.json({ prompt, profile: profileFor(ai) });
    } catch (e) {
        res.status(500).json({ error: e.message });
    }
});

// POST /she/ai/chat — non-streaming
router.post('/chat', async (req, res) => {
    const { messages = [], currentScript, currentView, currentDoc, context = {}, modelOverride, providerOverride, extraFiles } = req.body || {};
    const ai = readAiConfig(req.app.locals.configPath, typeof providerOverride === 'string' ? providerOverride : undefined);
    if (ai?.unknown) return res.status(400).json({ error: `unknown AI provider entry "${ai.unknown}"` });
    const effectiveModel = modelOverride && typeof modelOverride === 'string' ? modelOverride : ai?.model;
    if (!ai?.provider || !effectiveModel) {
        return res.status(400).json({ error: 'AI provider not configured. Set ai.provider and ai.model in Config.' });
    }

    if (!Array.isArray(messages)) return res.status(400).json({ error: 'messages must be an array' });

    const aiWithModel = { ...ai, model: effectiveModel };
    _log.debug(`ai chat: ${ai.id !== ai.provider ? ai.id + '/' : ''}${ai.provider} ${effectiveModel}${modelOverride || providerOverride ? ' (chosen in the chat)' : ' (config)'}`);
    const useTools = !!context.tools && (await providerSupportsTools(aiWithModel));
    const fullMessages = [systemMessage(context, currentScript, currentView, currentDoc, extraFiles, aiWithModel, useTools), ...providerMessages(messages)];

    try {
        let result;
        if (useTools) {
            const toolContext = {
                store: _store,
                scriptDir: req.app.locals.scriptDir || null,
                resultChars: ai.toolResultChars,
                fetchAllow: ai.fetchAllow,
                elasticIndex: ai.elasticIndex,
                introspect: _introspect,
                memory,
                drafts,
                publish: publishContext(ai, context, null),
                ha: haTools(),
            };
            result = await resolveAndGetAnswer(aiWithModel, fullMessages, toolContext, undefined);
        } else if (ai.provider === 'anthropic') {
            result = await callAnthropic(aiWithModel, fullMessages);
        } else {
            result = await callOpenAICompat(aiWithModel, fullMessages);
        }
        if (!result.message || !String(result.message).trim()) throw new Error('The model returned an empty answer' + (result.detail ? ` (${result.detail})` : ''));
        const ev = await answerUsage(aiWithModel, result.usage, result.last);
        res.json({ message: result.message, usage: result.usage, ...(ev ? { cost: ev.cost, approx: ev.approx, context: ev.context, contextWindow: ev.contextWindow } : {}) });
    } catch (e) {
        _log.error('ai chat: ' + e.message);
        res.status(500).json({ error: e.message });
    }
});

// POST /she/ai/chat/stream — SSE streaming
router.post('/chat/stream', async (req, res) => {
    const { messages = [], currentScript, currentView, currentDoc, context = {}, modelOverride, providerOverride, extraFiles } = req.body || {};
    const ai = readAiConfig(req.app.locals.configPath, typeof providerOverride === 'string' ? providerOverride : undefined);
    if (ai?.unknown) return res.status(400).json({ error: `unknown AI provider entry "${ai.unknown}"` });
    const effectiveModel = modelOverride && typeof modelOverride === 'string' ? modelOverride : ai?.model;
    if (!ai?.provider || !effectiveModel) {
        return res.status(400).json({ error: 'AI provider not configured. Set ai.provider and ai.model in Config.' });
    }

    if (!Array.isArray(messages)) return res.status(400).json({ error: 'messages must be an array' });

    const aiWithModel = { ...ai, model: effectiveModel };
    _log.debug(`ai chat: ${ai.id !== ai.provider ? ai.id + '/' : ''}${ai.provider} ${effectiveModel}${modelOverride || providerOverride ? ' (chosen in the chat)' : ' (config)'}`);

    // Build system prompt BEFORE flushing headers so errors can still return a proper HTTP status
    let system;
    const useTools = !!context.tools && (await providerSupportsTools(aiWithModel));
    try {
        system = systemMessage(context, currentScript, currentView, currentDoc, extraFiles, aiWithModel, useTools);
    } catch (e) {
        return res.status(500).json({ error: `Failed to build system prompt: ${e.message}` });
    }

    res.set({
        'Content-Type': 'text/event-stream',
        'Cache-Control': 'no-cache',
        'Connection': 'keep-alive',
    });
    res.flushHeaders();

    const send = (data) => res.write(`data: ${JSON.stringify(data)}\n\n`);

    const fullMessages = [system, ...providerMessages(messages)];

    try {
        if (useTools) {
            // Tool-calling mode: resolve tools non-streaming (emitting events), then
            // send the final answer as a single token so the client sees it immediately.
            const toolContext = {
                store: _store,
                scriptDir: req.app.locals.scriptDir || null,
                resultChars: ai.toolResultChars,
                fetchAllow: ai.fetchAllow,
                elasticIndex: ai.elasticIndex,
                introspect: _introspect,
                memory,
                drafts,
                publish: publishContext(ai, context, send),
                ha: haTools(),
            };
            const { message, detail, usage, last } = await resolveAndGetAnswer(aiWithModel, fullMessages, toolContext, send);
            if (!message || !message.trim()) throw new Error('The model returned an empty answer' + (detail ? ` (${detail})` : ''));
            if (usage) _log.debug('ai chat: usage ' + JSON.stringify(usage));
            send({ token: message });
            const ev = await answerUsage(aiWithModel, usage, last);
            if (ev) send(ev);
        } else {
            let tokens = 0;
            const onToken = (t) => {
                tokens++;
                send({ token: t });
            };
            const streamed = ai.provider === 'anthropic' ? await streamAnthropic(aiWithModel, fullMessages, onToken) : await streamOpenAICompat(aiWithModel, fullMessages, onToken);
            if (tokens === 0) throw new Error('The model returned an empty answer');
            if (streamed?.usage) _log.debug('ai chat: usage ' + JSON.stringify(streamed.usage));
            const ev = await answerUsage(aiWithModel, streamed?.usage);
            if (ev) send(ev);
        }

        res.write('data: [DONE]\n\n');
        res.end();
    } catch (e) {
        _log.error('ai chat: ' + e.message);
        send({ error: e.message });
        res.end();
    }
});

// ---------------------------------------------------------------------------
// Publish confirmations (roadmap I20, decision D-2): the tool waits for the user's click
// ---------------------------------------------------------------------------

const _pendingPublish = new Map(); // id → resolve(boolean)
const PUBLISH_CONFIRM_MS = 120000;

/** the publish context of a request: mode from the chat, the allow-list from the config, the daemon's send */
function publishContext(ai, context, send) {
    const mode = ['confirm', 'all'].includes(context?.publish) ? context.publish : 'off';
    const sendFn = _introspect?.publish;
    return {
        mode,
        allow: Array.isArray(ai?.publishAllow) ? ai.publishAllow : [],
        send: sendFn
            ? async (topic, payload, opts, broker) => {
                  await sendFn(topic, payload, opts, broker);
                  _log.info(`ai chat: published ${JSON.stringify(payload)} to ${topic}${broker ? ` on broker ${broker}` : ''}${opts?.retain ? ' (retained)' : ''}`);
              }
            : null,
        confirm: (req) =>
            new Promise((resolve) => {
                const id = 'p' + crypto.randomBytes(4).toString('hex');
                // the chat learns how the request ended (a click, or the two minutes passing), so the card never
                // offers a button for a request the daemon has already forgotten
                const timer = setTimeout(() => {
                    _pendingPublish.delete(id);
                    send?.({ type: 'publish_decided', id, decided: 'timeout' });
                    resolve('timeout');
                }, PUBLISH_CONFIRM_MS);
                _pendingPublish.set(id, (ok) => {
                    clearTimeout(timer);
                    _pendingPublish.delete(id);
                    send?.({ type: 'publish_decided', id, decided: ok ? 'published' : 'skipped' });
                    resolve(!!ok);
                });
                send?.({ type: 'publish_request', id, ...req });
            }),
    };
}

router.post('/publish/:id', (req, res) => {
    const resolve = _pendingPublish.get(req.params.id);
    if (!resolve) return res.status(410).json({ error: 'this publish request was already answered or expired (two minutes); ask the assistant again' });
    resolve(req.body?.ok === true);
    res.json({ ok: true });
});

// ---------------------------------------------------------------------------
// Drafts — GET /she/ai/drafts/:id, POST /she/ai/drafts/:id/status (roadmap I16, decision D-1)
// ---------------------------------------------------------------------------

router.get('/drafts/:id', (req, res) => {
    const d = drafts.get(req.params.id);
    if (!d) return res.status(404).json({ error: 'no such draft' });
    res.json(d);
});

router.post('/drafts/:id/status', (req, res) => {
    const status = req.body?.status;
    if (!['applied', 'discarded', 'open'].includes(status)) return res.status(400).json({ error: 'status must be applied, discarded or open' });
    const d = drafts.setStatus(req.params.id, status);
    if (!d) return res.status(404).json({ error: 'no such draft' });
    _log.info(`ai chat: draft ${d.id} for ${d.path} ${status}`);
    res.json({ ok: true, status: d.status });
});

// ---------------------------------------------------------------------------
// Memory — GET/POST /she/ai/memory, PUT/DELETE /she/ai/memory/:id (roadmap I29)
// ---------------------------------------------------------------------------

router.get('/memory', (req, res) => {
    res.json({ notes: memory.list(), max: memory.MAX_NOTES, maxChars: memory.MAX_CHARS });
});

router.post('/memory', (req, res) => {
    const r = memory.add(req.body?.text, 'user');
    if (r.error) return res.status(400).json({ error: r.error });
    res.json(r);
});

router.put('/memory/:id', (req, res) => {
    const r = memory.update(req.params.id, req.body?.text);
    if (r.error) return res.status(r.error.startsWith('no note') ? 404 : 400).json({ error: r.error });
    res.json(r);
});

router.delete('/memory/:id', (req, res) => {
    const r = memory.remove(req.params.id);
    if (r.error) return res.status(404).json({ error: r.error });
    res.json({ ok: true });
});

// ---------------------------------------------------------------------------
// Conversation persistence — GET/PUT/DELETE /she/ai/conversations[/:id]
// ---------------------------------------------------------------------------

const AI_DIR = path.join(STORAGE_ROOT, 'ai');

function ensureAiDir() {
    fs.mkdirSync(AI_DIR, { recursive: true });
}

function convPath(id) {
    // Sanitize: only allow alphanumerics, hyphens, underscores
    if (!/^[a-z0-9_-]{1,64}$/i.test(id)) return null;
    return path.join(AI_DIR, `${id}.json`);
}

// GET /she/ai/conversations — list conversations sorted by updatedAt desc
router.get('/conversations', (req, res) => {
    ensureAiDir();
    let list = [];
    try {
        const files = fs.readdirSync(AI_DIR).filter((f) => f.endsWith('.json'));
        list = files
            .map((f) => {
                try {
                    const data = JSON.parse(fs.readFileSync(path.join(AI_DIR, f), 'utf8'));
                    return { id: data.id, title: data.title || data.id, updatedAt: data.updatedAt || 0 };
                } catch {
                    return null;
                }
            })
            .filter(Boolean);
        list.sort((a, b) => b.updatedAt - a.updatedAt);
    } catch {
        /* empty dir */
    }
    res.json(list);
});

// GET /she/ai/conversations/:id
router.get('/conversations/:id', (req, res) => {
    const p = convPath(req.params.id);
    if (!p) return res.status(400).json({ error: 'invalid id' });
    try {
        const data = JSON.parse(fs.readFileSync(p, 'utf8'));
        res.json(data);
    } catch {
        res.status(404).json({ error: 'not found' });
    }
});

// PUT /she/ai/conversations/:id — { title, messages }
router.put('/conversations/:id', (req, res) => {
    const p = convPath(req.params.id);
    if (!p) return res.status(400).json({ error: 'invalid id' });
    const { title, messages } = req.body || {};
    if (!Array.isArray(messages)) return res.status(400).json({ error: 'messages must be an array' });
    ensureAiDir();
    const data = { id: req.params.id, title: String(title || req.params.id).slice(0, 200), updatedAt: Date.now(), messages };
    fs.writeFileSync(p, JSON.stringify(data), 'utf8');
    res.json({ ok: true });
});

// DELETE /she/ai/conversations/:id
router.delete('/conversations/:id', (req, res) => {
    const p = convPath(req.params.id);
    if (!p) return res.status(400).json({ error: 'invalid id' });
    try {
        fs.unlinkSync(p);
    } catch {
        /* already gone */
    }
    res.json({ ok: true });
});

module.exports = {
    router,
    init,
    setNotesProvider,
    _tools: { toolsFor, toolAllowed },
    _internal: {
        callAnthropic,
        callOpenAICompat,
        streamOpenAICompat,
        streamAnthropic,
        resolveAndGetAnswer,
        answerText,
        readAiConfig,
        normalizeAiConfig,
        resolveAi,
        providerSupportsTools,
        ollamaHeaders,
        openAiUrl,
        ollamaBase,
        houseSectionFor,
        listAnthropicModels,
        ANTHROPIC_FALLBACK_MODELS,
        providerMessages,
        anthropicSystem,
        plainMessages,
        buildSystemPromptParts,
    },
};
