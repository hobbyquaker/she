'use strict';

const aiUsage = require('../../src/web/ai-usage');
const { _internal } = require('../../src/web/ai-api');
const { resolveAndGetAnswer, streamOpenAICompat, callOpenAICompat } = _internal;

const anthropic = { id: 'anthropic', provider: 'anthropic', model: 'claude-opus-5-5' };
const openRouter = { id: 'or', provider: 'openai', baseUrl: 'https://openrouter.ai/api/v1', model: 'anthropic/claude-sonnet-5.5' };

afterEach(() => aiUsage._reset());

describe('ai-usage', () => {
    it('recognises OpenRouter by its host only', () => {
        expect(aiUsage.isOpenRouter(openRouter)).toBe(true);
        expect(aiUsage.isOpenRouter({ baseUrl: 'https://api.openai.com/v1' })).toBe(false);
        expect(aiUsage.isOpenRouter({ baseUrl: 'http://localhost:1234' })).toBe(false);
        expect(aiUsage.isOpenRouter({})).toBe(false);
    });

    it('reads an OpenAI-compatible usage with OpenRouter cache and cost fields', () => {
        const u = aiUsage.openAiUsage({
            prompt_tokens: 1000,
            completion_tokens: 50,
            prompt_tokens_details: { cached_tokens: 700, cache_write_tokens: 200 },
            cost: 0.0123,
        });
        expect(u).toEqual({ prompt_tokens: 100, completion_tokens: 50, cache_read_tokens: 700, cache_write_tokens: 200, cost: 0.0123 });
        expect(aiUsage.openAiUsage({ prompt_tokens: 12, completion_tokens: 3 })).toEqual({ prompt_tokens: 12, completion_tokens: 3 });
        expect(aiUsage.openAiUsage(undefined)).toBeUndefined();
    });

    it('sums usages, and a cost only while every part has one', () => {
        const a = { prompt_tokens: 10, completion_tokens: 5, cache_read_tokens: 100, cost: 0.01 };
        const b = { prompt_tokens: 20, completion_tokens: 7, cache_write_tokens: 40, cost: 0.02 };
        expect(aiUsage.addUsage(a, b)).toEqual({ prompt_tokens: 30, completion_tokens: 12, cache_read_tokens: 100, cache_write_tokens: 40, cost: 0.03 });
        expect(aiUsage.addUsage(a, { prompt_tokens: 1, completion_tokens: 1 }).cost).toBeUndefined();
        expect(aiUsage.addUsage(undefined, b)).toEqual(b);
    });

    it('prices Anthropic models from the list, cache reads and writes included', () => {
        // opus 5.5: $4 in, $20 out, $0.20 cache read, cache write 1.25 × $4
        const u = { prompt_tokens: 1_000_000, completion_tokens: 100_000, cache_read_tokens: 1_000_000, cache_write_tokens: 1_000_000 };
        const { cost, approx } = aiUsage.costOf(anthropic, 'claude-opus-5-5', u);
        expect(approx).toBe(true);
        expect(cost).toBeCloseTo(4 + 2 + 0.2 + 5, 6);
        expect(aiUsage.costOf(anthropic, 'claude-unknown-9', u)).toEqual({});
    });

    it('takes a reported cost as exact and a model list price as estimate', () => {
        expect(aiUsage.costOf(openRouter, openRouter.model, { prompt_tokens: 1, completion_tokens: 1, cost: 0.5 })).toEqual({ cost: 0.5, approx: false });
        const est = aiUsage.costOf(openRouter, openRouter.model, { prompt_tokens: 1_000_000, completion_tokens: 0 }, { in: 3, out: 15 });
        expect(est).toEqual({ cost: 3, approx: true });
        expect(aiUsage.costOf({ provider: 'ollama' }, 'llama', { prompt_tokens: 5, completion_tokens: 5 })).toEqual({});
    });

    it('knows context windows from the model list, Anthropic ones without it', () => {
        expect(aiUsage.contextWindow(anthropic, 'claude-opus-5-5')).toBe(1_000_000);
        expect(aiUsage.contextWindow(anthropic, 'claude-haiku-4-5')).toBe(200_000);
        expect(aiUsage.contextWindow(openRouter, openRouter.model)).toBeUndefined();
        aiUsage.rememberModel(openRouter, openRouter.model, aiUsage.factsFromOpenAiModel({ context_length: 400000, pricing: { prompt: '0.000002', completion: '0.00001' } }));
        expect(aiUsage.contextWindow(openRouter, openRouter.model)).toBe(400000);
        expect(aiUsage.listPrice(openRouter, openRouter.model)).toEqual({ in: 2, out: 10 });
        // another entry with the same model id does not share the facts
        expect(aiUsage.contextWindow({ ...openRouter, id: 'other' }, openRouter.model)).toBeUndefined();
    });

    it('builds the usage event: summed usage, cost, the last request as the context fill', () => {
        const total = { prompt_tokens: 300, completion_tokens: 40, cache_read_tokens: 5000 };
        const last = { prompt_tokens: 200, completion_tokens: 30, cache_read_tokens: 2500 };
        const ev = aiUsage.usageEvent(anthropic, 'claude-opus-5-5', total, last);
        expect(ev).toMatchObject({ type: 'usage', usage: total, model: 'claude-opus-5-5', approx: true, context: 2730, contextWindow: 1_000_000 });
        expect(ev.cost).toBeCloseTo((300 * 4 + 40 * 20 + 5000 * 0.2) / 1e6, 9);
        expect(aiUsage.usageEvent(anthropic, 'claude-opus-5-5', undefined)).toBeNull();
    });
});

describe('usage through the chat paths', () => {
    const realFetch = global.fetch;
    afterEach(() => {
        global.fetch = realFetch;
    });

    function json(body) {
        return new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });
    }

    it('sums every request of a tool-calling answer and keeps the last one', async () => {
        const replies = [
            json({
                stop_reason: 'tool_use',
                content: [{ type: 'tool_use', id: 't1', name: 'no_such_tool', input: {} }],
                usage: { input_tokens: 100, output_tokens: 10, cache_creation_input_tokens: 4000 },
            }),
            json({ stop_reason: 'end_turn', content: [{ type: 'text', text: 'Done.' }], usage: { input_tokens: 150, output_tokens: 20, cache_read_input_tokens: 4000 } }),
        ];
        global.fetch = jest.fn(async () => replies.shift());
        const r = await resolveAndGetAnswer({ ...anthropic, apiKey: 'k' }, [{ role: 'user', content: 'hi' }], {}, undefined);
        expect(r.message).toBe('Done.');
        expect(r.usage).toEqual({ prompt_tokens: 250, completion_tokens: 30, cache_read_tokens: 4000, cache_write_tokens: 4000 });
        expect(r.last).toEqual({ prompt_tokens: 150, completion_tokens: 20, cache_read_tokens: 4000 });
    });

    it('reads OpenRouter usage and cost from a non-streamed answer', async () => {
        global.fetch = jest.fn(async () =>
            json({ choices: [{ message: { content: 'ok' } }], usage: { prompt_tokens: 50, completion_tokens: 5, prompt_tokens_details: { cached_tokens: 20 }, cost: 0.001 } }),
        );
        const r = await callOpenAICompat(openRouter, [{ role: 'user', content: 'hi' }]);
        expect(r.usage).toEqual({ prompt_tokens: 30, completion_tokens: 5, cache_read_tokens: 20, cost: 0.001 });
    });

    it('asks a stream for its usage and reads the last chunk', async () => {
        const sse = [
            'data: {"choices":[{"delta":{"content":"Hel"}}]}',
            'data: {"choices":[{"delta":{"content":"lo"}}]}',
            'data: {"choices":[],"usage":{"prompt_tokens":40,"completion_tokens":2,"cost":0.0004}}',
            'data: [DONE]',
            '',
        ].join('\n\n');
        global.fetch = jest.fn(async () => new Response(sse, { status: 200, headers: { 'content-type': 'text/event-stream' } }));
        let text = '';
        const r = await streamOpenAICompat(openRouter, [{ role: 'user', content: 'hi' }], (t) => (text += t));
        expect(text).toBe('Hello');
        expect(r.usage).toEqual({ prompt_tokens: 40, completion_tokens: 2, cost: 0.0004 });
        expect(JSON.parse(global.fetch.mock.calls[0][1].body).stream_options).toEqual({ include_usage: true });
    });
});
