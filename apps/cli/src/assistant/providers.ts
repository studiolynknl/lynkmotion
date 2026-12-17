/**
 * The in-app assistant's model providers: Claude (Anthropic) and ChatGPT (OpenAI), behind one
 * interface. The conversation is kept in the app's own neutral format (`ChatMessage`); each provider
 * maps it to its SDK's types. Model calls run in the studio server's process only, never in the page.
 */
import type { z } from 'zod';
import { claudeProvider } from './anthropic.ts';
import { chatgptProvider } from './openai.ts';
import type { KeyStatus, ProviderId } from './keys.ts';

export type { KeyStatus, ProviderId } from './keys.ts';

/** A tool the model may call. Task 10's tool table adds `run`; a provider only needs these. */
export interface ToolDef {
  name: string;
  description: string;
  /** The tool's input, as a zod schema (sent as JSON Schema). */
  input: z.ZodType;
}

export interface ToolCall {
  /** The provider's id for the call; its result answers with the same id. */
  id: string;
  name: string;
  input: unknown;
}

/** What a tool returned, for the model. */
export interface ToolOutcome {
  callId: string;
  text?: string;
  images?: { png: Buffer }[];
  isError?: boolean;
}

/**
 * A provider's own record of a reply, kept unchanged and unread so the next turn can send it back as it
 * came (Claude's thinking blocks, ChatGPT's reasoning items). Only the provider that made it reads it.
 */
export interface RawReply {
  provider: ProviderId;
  content: unknown;
}

export type ChatMessage =
  | { role: 'user'; text: string }
  | { role: 'assistant'; text: string; calls: ToolCall[]; raw?: RawReply }
  /** The results of the calls of the assistant message before it, in the same order. */
  | { role: 'tool'; results: ToolOutcome[] };

export type StopReason = 'end' | 'tools' | 'limit' | 'refusal';

export interface TurnRequest {
  system: string;
  tools: ToolDef[];
  messages: ChatMessage[];
  signal: AbortSignal;
}

export interface TurnResult {
  text: string;
  /** The calls to run: only when `stop` is `tools` (never a call cut off by the limit or a refusal). */
  calls: ToolCall[];
  stop: StopReason;
  /**
   * The reply as the provider sent it, to store in the assistant message for the next turn. It can
   * hold calls that are not in `calls` (cut off or refused): those are never sent back, since only
   * calls whose results follow in a `tool` message go to the provider again.
   */
  raw: RawReply;
}

export interface Provider {
  id: ProviderId;
  name: string;
  /**
   * One request to the model. Fails with a ProviderError (by code only) when the provider refuses it,
   * and with the signal's AbortError when it is aborted.
   */
  turn(req: TurnRequest): Promise<TurnResult>;
  /**
   * `text` without this provider's key and anything shaped like one (see redact.ts): in full for what the
   * page shows, or with `log` only the key and key shapes, uncut, for a log line. Optional: a scripted
   * provider holds no key. Use redactFor.
   */
  redact?(text: string, log?: boolean): string;
  /** Whether the key works: one free request (the model's details), no tokens used. */
  check(): Promise<KeyStatus>;
}

export interface ProviderOptions {
  key?: string;
  /** The API's address (tests point it at a fake); the provider's own by default, never the environment's. */
  baseURL?: string;
  /** Retries of a request that may succeed later (the SDK's default is 2). */
  maxRetries?: number;
}

export function createProvider(id: ProviderId, opts: ProviderOptions): Provider {
  return id === 'claude' ? claudeProvider(opts) : chatgptProvider(opts);
}
