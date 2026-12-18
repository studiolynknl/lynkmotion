/**
 * One chat reply of the in-app assistant: the model and the project's tools, turn after turn, until the
 * model is done, she stops it, the provider refuses, or 30 tool rounds have run. It runs in the studio
 * server's process. Edits carry the source `assistant`, so the studio counts them as agent activity, and
 * the model's plan goes through report_progress like any agent's.
 */
import { newId } from '@lynkmotion/core';
import type { ChangeEvent, ProjectStore } from '@lynkmotion/engine';
import type { RenderHost } from '../actions.ts';
import { ASSISTANT_IMAGE_WIDTH, assistantTools, runTool, type ToolContext, type ToolDef } from '../tools.ts';
import { boundHistory, capResult, fitMessages, replaceOlderReads, RESULT_CHARS } from './budget.ts';
import { KEY_STATUSES, ProviderError, type ErrorDetails, type ProviderErrorCode } from './keys.ts';
import { redactFor } from './redact.ts';
import { systemPrompt, type Lang } from './prompt.ts';
import type { ChatMessage, Provider, ToolOutcome, TurnResult } from './providers.ts';

/** The most tool rounds of one reply; after that the reply ends with code 'limit' and she can ask to go on. */
export const MAX_TOOL_ROUNDS = 30;

/** The same failing tool call this many times in a row ends the reply with code 'stuck'. */
export const STUCK_REPEATS = 3;

/** Why a reply ended early: the key's status, the limits (rounds or tokens), a refusal, a model stuck on one failing call, or another refusal of the request. */
export type ChatErrorCode = ProviderErrorCode | 'limit' | 'refusal' | 'stuck';

/** Every ChatErrorCode. The studio keeps the same list (CHAT_ERRORS in apps/studio/src/lib/api.ts); a test holds them in step. */
// a locked key never reaches the server process (it has no key then), so no reply ends with it
export const CHAT_ERROR_CODES: readonly ChatErrorCode[] = [...KEY_STATUSES.filter((s) => s !== 'ok' && s !== 'locked'), 'failed', 'limit', 'refusal', 'stuck'];

export type ChatEvent =
  | { type: 'text'; delta: string }
  | { type: 'tool'; name: string; status: 'start' | 'done' | 'error' }
  /** The plan changed (report_progress); the plan itself reaches the studio as a 'progress' event. */
  | { type: 'progress' }
  /**
   * The reply ended (always the last event). `changed`: the project is not at the revision it was at
   * before. `stopped`: she stopped it (or closed the project). `mixed`: someone else edited the project
   * while it ran, so undoing it would undo their edit too.
   */
  | { type: 'done'; replyId: string; revisionBefore: number; revisionAfter: number; changed: boolean; stopped?: true; mixed?: true }
  /** `details`: only for `failed`, redacted; it reaches the page and nothing else (never the chat file). */
  | { type: 'error'; code: ChatErrorCode; details?: ErrorDetails };

export interface ReplyOptions {
  store: ProjectStore;
  provider: Provider;
  /** What she typed. */
  text: string;
  /** Her stop (or the project closing): the reply ends after the running tool returns; an export is cancelled. */
  signal: AbortSignal;
  /** The conversation before this message. */
  history?: ChatMessage[];
  /** The app's language, for the replies. */
  lang?: Lang;
  /** The studio server's render routes, so stills render in its process. */
  host?: RenderHost;
  maxRounds?: number;
  /** How often a long tool reports the plan again (default 10 s). */
  heartbeatMs?: number;
  /** The reply's id, when the caller made it (the chat stores the reply under it). */
  replyId?: string;
}

/** A tool call as one string: its name and its input as JSON with the keys sorted at every depth. */
function callKey(name: string, input: unknown): string {
  const sorted = (v: unknown): unknown => {
    if (Array.isArray(v)) return v.map(sorted);
    if (v && typeof v === 'object') return Object.fromEntries(Object.entries(v).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)).map(([k, x]) => [k, sorted(x)]));
    return v;
  };
  return `${name}\n${JSON.stringify(sorted(input)) ?? ''}`;
}

const STUCK_NOTE = 'This call did not run: the same step had failed three times in a row.';
const STOPPED_NOTE = 'She stopped this reply before the tool ran.';

export async function* runReply(opts: ReplyOptions): AsyncIterable<ChatEvent> {
  const { store, provider, signal } = opts;
  const replyId = opts.replyId ?? newId('r');
  const maxRounds = opts.maxRounds ?? MAX_TOOL_ROUNDS;
  const tools: ToolDef[] = assistantTools();
  const system = systemPrompt(opts.lang);
  // the earlier conversation within its budget, and what she wrote now (see budget.ts)
  const messages: ChatMessage[] = [...boundHistory(opts.history ?? []), { role: 'user', text: opts.text }];
  const ctx: ToolContext = {
    source: 'assistant',
    open: async () => store,
    host: opts.host,
    signal,
    maxImageWidth: ASSISTANT_IMAGE_WIDTH,
    maxTextChars: RESULT_CHARS,
    heartbeatMs: opts.heartbeatMs,
  };

  const revisionBefore = store.project.revision;
  const edits = watchEdits(store);

  let error: ChatErrorCode | null = null;
  let details: ErrorDetails | undefined;
  // the failing call repeated now, and how many times in a row (a success or a different call resets it)
  let lastFailed: string | null = null;
  let repeats = 0;
  let stopped = false;
  let rounds = 0;
  try {
    for (;;) {
      if (signal.aborted) {
        stopped = true;
        break;
      }
      // checked before the request: a request after the last round would be paid for and its calls thrown away
      if (rounds >= maxRounds) {
        error = 'limit';
        break;
      }
      let r: TurnResult;
      // the oldest results make way while the reply has grown past its budget
      fitMessages(messages);
      try {
        r = await provider.turn({ system, tools, messages, signal });
      } catch (e) {
        if (signal.aborted) stopped = true;
        else if (e instanceof ProviderError) {
          error = e.code;
          details = e.details;
        } else {
          error = 'failed';
          // the loop's own failure: its message may carry a provider's text
          details = { message: redactFor(provider, e instanceof Error ? e.message : String(e)) };
        }
        break;
      }
      messages.push({ role: 'assistant', text: r.text, calls: r.calls, raw: r.raw });
      if (r.text) yield { type: 'text', delta: r.text };
      if (r.stop === 'limit' || r.stop === 'refusal') {
        error = r.stop;
        break;
      }
      if (r.stop !== 'tools' || !r.calls.length) break;
      rounds++;
      // every call gets a result in the next message, also when it did not run
      const results: ToolOutcome[] = [];
      for (const c of r.calls) {
        const t = tools.find((x) => x.name === c.name);
        if (signal.aborted) {
          results.push({ callId: c.id, text: STOPPED_NOTE, isError: true });
          continue;
        }
        // three identical failures already ran in this round: the rest of it does not run
        if (repeats >= STUCK_REPEATS) {
          results.push({ callId: c.id, text: STUCK_NOTE, isError: true });
          continue;
        }
        yield { type: 'tool', name: c.name, status: 'start' };
        // a tool she sees starting runs to its end (an export is cancelled by the signal)
        const out = t ? await runTool(t, ctx, c.input) : { text: `Error: there is no tool called ${c.name}.`, isError: true };
        results.push({ callId: c.id, ...capResult(out) });
        yield { type: 'tool', name: c.name, status: out.isError ? 'error' : 'done' };
        if (out.isError) {
          const k = callKey(c.name, c.input);
          repeats = k === lastFailed ? repeats + 1 : 1;
          lastFailed = k;
        } else {
          lastFailed = null;
          repeats = 0;
        }
        if (c.name === 'report_progress' && !out.isError) yield { type: 'progress' };
      }
      messages.push({ role: 'tool', results });
      if (repeats >= STUCK_REPEATS) {
        error = 'stuck';
        break;
      }
      // a later round that repeats a read (same tool, same arguments) replaces its older result, now stale
      replaceOlderReads(messages);
      if (signal.aborted) {
        stopped = true;
        break;
      }
    }
  } finally {
    edits.off();
  }

  // The plan of a reply that did not finish ends as stopped; one that finished without saying so, as
  // done on its last step and as stopped with steps left (see finishPlan).
  try {
    if (stopped || error) {
      if (store.progress?.source === 'assistant') store.stopProgress();
    } else {
      finishPlan(store);
    }
  } catch { /* the project was closed meanwhile: the next open stops a plan left open (see chat-store.ts) */ }

  const revisionAfter = store.project.revision;
  const mixed = edits.mixed();
  if (error) yield { type: 'error', code: error, ...(error === 'failed' && details ? { details } : {}) };
  yield {
    type: 'done', replyId, revisionBefore, revisionAfter, changed: revisionAfter !== revisionBefore,
    ...(stopped ? { stopped: true as const } : {}), ...(mixed ? { mixed: true as const } : {}),
  };
}

/**
 * Whether someone else edited the project since this call: a change by another source, or a revision
 * that moved by more than the assistant's own step (an edit from another process taken in on the way).
 * Then undoing the reply would undo their edit too. `mixed()` also counts a revision that moved after
 * the watch stopped.
 */
export function watchEdits(store: ProjectStore): { mixed(): boolean; off(): void } {
  let mixed = false;
  let last = store.project.revision;
  const onChange = (ev: ChangeEvent) => {
    if (ev.revision === last) return; // a transcript saved: not part of the undo history
    if (ev.source !== 'assistant' || ev.revision !== last + 1) mixed = true;
    last = ev.revision;
  };
  store.on('change', onChange);
  return {
    mixed: () => mixed || store.project.revision !== last,
    off: () => store.off('change', onChange),
  };
}

/**
 * An open plan of the assistant's, at the end of a reply that finished. On its last step: done. With
 * steps left, the model stopped to ask her something (or did not say how far it got): stopped where it
 * was, so the card says "gestopt bij stap 2 van 5", never "klaar". Her answer can go on with the plan.
 */
function finishPlan(store: ProjectStore) {
  store.syncProgress();
  const p = store.progress;
  if (!p || p.source !== 'assistant' || p.done || p.stopped) return;
  if (p.current < p.steps.length - 1) {
    store.stopProgress();
    return;
  }
  const { source, ...rest } = p;
  store.setProgress({ ...rest, current: rest.steps.length, done: true }, source);
}
