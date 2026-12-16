/**
 * How much the in-app assistant sends the model. The Review Focus: on a project with three 6,000-word
 * transcripts, one request stays under 60k tokens. Tokens are estimated the same way here and in the
 * tests: characters / 4.
 *
 * Four bounds keep it there:
 * - one tool result holds at most RESULT_CHARS (get_context stops its spoken text at a sentence and says
 *   how to ask for the rest with a range; any other result is cut with a note);
 * - a newer result of a reading tool (get_context, get_project) replaces the older ones of the same reply
 *   with a one-line note, since the project may have changed in between;
 * - the earlier conversation is at most HISTORY_CHARS, newest first;
 * - before each request, the oldest results make way (a one-line note each) while the messages of the
 *   reply are over MESSAGES_CHARS.
 */
import type { ChatMessage, ToolCall, ToolOutcome } from './providers.ts';

/** The estimate of characters per token, here and in the tests. */
export const CHARS_PER_TOKEN = 4;

/** Roughly how many tokens `text` (or that many characters) is: characters / CHARS_PER_TOKEN. */
export const estimateTokens = (text: string | number) => Math.ceil((typeof text === 'string' ? text.length : text) / CHARS_PER_TOKEN);

/** The most tokens one request to the model may hold (system prompt, tools and messages). */
export const REQUEST_TOKENS = 60_000;

/** The most characters one tool result may hold for the assistant (about 10k tokens). */
export const RESULT_CHARS = 40_000;

/**
 * The most characters the messages of a request may hold (about 40k tokens). The rest of REQUEST_TOKENS
 * is for the system prompt and the tools (about 2.5k tokens) and the wire format around the messages.
 */
export const MESSAGES_CHARS = 160_000;

/** The earlier conversation the model sees again: at most this many characters (about 6k tokens). */
export const HISTORY_CHARS = 24_000;

/** One earlier message at most this long; a longer one is shortened. */
export const HISTORY_MESSAGE_CHARS = 4_000;

/**
 * An image as the estimate counts it. Providers count an image by its pixels, not its bytes: a preview
 * at most 540 px wide is under 1,600 tokens.
 */
const IMAGE_CHARS = 1_600 * CHARS_PER_TOKEN;

/** The tools that read the project: a newer result of one replaces its older results. */
const READS = new Set(['get_context', 'get_project']);

/** The earlier conversation, newest first, within HISTORY_CHARS; it starts with one of her messages. */
export function boundHistory(history: ChatMessage[]): ChatMessage[] {
  const kept: ChatMessage[] = [];
  let room = HISTORY_CHARS;
  for (let i = history.length - 1; i >= 0; i--) {
    const m = history[i];
    if (m.role === 'tool') break; // the replies before it are stored as text; a lone result cannot be sent
    const text = m.text.length > HISTORY_MESSAGE_CHARS ? `${m.text.slice(0, HISTORY_MESSAGE_CHARS - 20)}\n[… shortened]` : m.text;
    if (text.length > room) break;
    room -= text.length;
    // a shortened reply goes as its text: the provider's own record of it would be the whole of it
    kept.unshift(m.role === 'user' ? { role: 'user', text } : { role: 'assistant', text, calls: [], ...(text === m.text && !m.calls.length && m.raw ? { raw: m.raw } : {}) });
  }
  while (kept.length && kept[0].role !== 'user') kept.shift();
  return kept;
}

/** A tool result for the model, cut to RESULT_CHARS with a note on how to ask for less. */
export function capResult<T extends { text?: string }>(out: T): T {
  if (!out.text || out.text.length <= RESULT_CHARS) return out;
  const n = out.text.length - RESULT_CHARS;
  const note = `\n[… ${n} more characters of this result left out. Ask for less: get_context with from and to, for example.]`;
  return { ...out, text: out.text.slice(0, RESULT_CHARS - note.length) + note };
}

/** The name of the tool each call of `messages` ran, by call id. */
function callNames(messages: ChatMessage[]): Map<string, string> {
  const names = new Map<string, string>();
  for (const m of messages) if (m.role === 'assistant') for (const c of m.calls) names.set(c.id, c.name);
  return names;
}

/** A result in place of the one left out. */
const leftOut = (r: ToolOutcome, text: string): ToolOutcome => ({ callId: r.callId, text, ...(r.isError ? { isError: true } : {}) });

const replacedNote = (name: string) =>
  `[An older ${name} result, left out: a newer one follows.${name === 'get_context' ? ' Call get_context with from and to for any part you need.' : ''}]`;

/** JSON with its keys sorted, so the same arguments in another order give the same text. */
function stable(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(stable).join(',')}]`;
  if (v && typeof v === 'object') {
    return `{${Object.keys(v).sort().filter((k) => (v as Record<string, unknown>)[k] !== undefined).map((k) => `${JSON.stringify(k)}:${stable((v as Record<string, unknown>)[k])}`).join(',')}}`;
  }
  return JSON.stringify(v ?? null);
}

/** What a read asked for: get_context by its range and words, any other read by all its arguments. */
function readKey(name: string, input: unknown): string {
  const a = (input && typeof input === 'object' ? input : {}) as Record<string, unknown>;
  return `${name} ${name === 'get_context' ? stable([a.from ?? null, a.to ?? null, !!a.words]) : stable(a)}`;
}

/**
 * A read's result becomes a one-line note once a later round repeats the same read (the same tool with
 * the same arguments, see readKey): the newer one supersedes it. Reads of other ranges stay, and so do
 * results from the same round as the newer one. A result that failed replaces nothing.
 */
export function replaceOlderReads(messages: ChatMessage[]): void {
  const calls = new Map<string, ToolCall>();
  for (const m of messages) if (m.role === 'assistant') for (const c of m.calls) calls.set(c.id, c);
  const keyOf = (r: ToolOutcome) => {
    const c = calls.get(r.callId);
    return c && READS.has(c.name) ? readKey(c.name, c.input) : undefined;
  };
  // the index of the newest tool message with a successful result for each read
  const newest = new Map<string, number>();
  messages.forEach((m, i) => {
    if (m.role !== 'tool') return;
    for (const r of m.results) {
      const key = keyOf(r);
      if (key && !r.isError) newest.set(key, i);
    }
  });
  messages.forEach((m, i) => {
    if (m.role !== 'tool') return;
    m.results = m.results.map((r) => {
      const key = keyOf(r);
      if (!key || r.isError || (newest.get(key) ?? -1) <= i) return r;
      const note = replacedNote(calls.get(r.callId)!.name);
      return r.text === note ? r : leftOut(r, note);
    });
  });
}

/** How many characters a message counts for. */
function size(m: ChatMessage): number {
  if (m.role === 'user') return m.text.length;
  if (m.role === 'assistant') return m.raw ? JSON.stringify(m.raw.content ?? '').length : m.text.length + JSON.stringify(m.calls).length;
  return m.results.reduce((n, r) => n + (r.text?.length ?? 0) + (r.images?.length ?? 0) * IMAGE_CHARS, 0);
}

/**
 * Before a request: while the messages are over `budget`, the oldest tool results become a one-line
 * note (the newest results stay as they are).
 */
export function fitMessages(messages: ChatMessage[], budget = MESSAGES_CHARS): void {
  let total = messages.reduce((n, m) => n + size(m), 0);
  if (total <= budget) return;
  const names = callNames(messages);
  const last = messages.findLastIndex((m) => m.role === 'tool');
  for (let i = 0; i < last && total > budget; i++) {
    const m = messages[i];
    if (m.role !== 'tool') continue;
    const before = size(m);
    m.results = m.results.map((r) => {
      const name = names.get(r.callId) ?? 'the tool';
      const note = `[An older ${name} result, left out to keep the conversation short. Call ${name} again if you need it.]`;
      return (r.text?.length ?? 0) + (r.images?.length ?? 0) * IMAGE_CHARS > note.length ? leftOut(r, note) : r;
    });
    total -= before - size(m);
  }
}
