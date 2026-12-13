// The usage line of the AI chat: tokens and cost of a conversation, and how full the model's context is.
import type { AiMessage, AiUsageEvent } from './api.js';

/** a number of tokens, short: 950, 12.3k, 1.2M */
export function fmtTokens(n: number): string {
    if (n < 1000) return String(Math.round(n));
    if (n < 1_000_000) return `${(n / 1000).toFixed(n < 10_000 ? 1 : 0)}k`;
    return `${(n / 1_000_000).toFixed(1)}M`;
}

/** a cost in US dollars; "≈" when it was computed from a price list, not reported by the provider */
export function fmtCost(dollars: number, approx?: boolean): string {
    return `${approx ? '≈ ' : ''}$${dollars.toFixed(dollars < 0.1 ? 3 : 2)}`;
}

export interface ConversationUsage {
    /** answers that reported a usage */
    answers: number;
    input: number;
    output: number;
    cacheRead: number;
    cacheWrite: number;
    /** the summed cost, when every answer had one */
    cost?: number;
    /** some cost came from a price list */
    approx: boolean;
    /** the usage of the newest answer that has one: how full its context was */
    last?: AiUsageEvent;
}

/** the usage of a conversation, summed over its answers */
export function conversationUsage(messages: AiMessage[]): ConversationUsage {
    const r: ConversationUsage = { answers: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0, approx: false };
    let cost: number | undefined = 0;
    for (const m of messages) {
        const u = m.role === 'assistant' ? m.usage : undefined;
        if (!u?.usage) continue;
        r.answers++;
        r.input += u.usage.prompt_tokens || 0;
        r.output += u.usage.completion_tokens || 0;
        r.cacheRead += u.usage.cache_read_tokens || 0;
        r.cacheWrite += u.usage.cache_write_tokens || 0;
        if (cost !== undefined && typeof u.cost === 'number') cost += u.cost;
        else cost = undefined;
        if (u.approx) r.approx = true;
        r.last = u;
    }
    if (r.answers && cost !== undefined) r.cost = cost;
    return r;
}

export function totalTokens(u: ConversationUsage): number {
    return u.input + u.output + u.cacheRead + u.cacheWrite;
}

/** the tooltip of the usage line */
export function usageTitle(u: ConversationUsage): string {
    const lines = [
        `This conversation, ${u.answers} answer${u.answers === 1 ? '' : 's'}:`,
        `  input ${u.input.toLocaleString()} tokens`,
        `  output ${u.output.toLocaleString()} tokens`,
    ];
    if (u.cacheRead) lines.push(`  cache read ${u.cacheRead.toLocaleString()} tokens`);
    if (u.cacheWrite) lines.push(`  cache write ${u.cacheWrite.toLocaleString()} tokens`);
    if (u.cost !== undefined) lines.push(`  cost ${fmtCost(u.cost, u.approx)}${u.approx ? ' (estimated from the list prices)' : ''}`);
    else lines.push('  cost: not reported by this provider');
    return lines.join('\n');
}

/** how full the newest answer's context was, 0–100, or null when the window is not known */
export function contextPercent(u: ConversationUsage): number | null {
    const l = u.last;
    if (!l?.context || !l.contextWindow) return null;
    return Math.min(100, Math.round((l.context / l.contextWindow) * 100));
}
