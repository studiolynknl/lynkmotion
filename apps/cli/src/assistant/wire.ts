/**
 * What both providers share: a tool's input as JSON Schema, the calls of a reply that got their
 * results, and the reason of an aborted request.
 */
import { z } from 'zod';
import type { ChatMessage, ToolDef } from './providers.ts';

/** A tool's input as a JSON Schema object, as both APIs take it. */
export function inputSchema(tool: ToolDef): Record<string, unknown> {
  const { $schema: _drop, ...schema } = z.toJSONSchema(tool.input, { io: 'input' }) as Record<string, unknown>;
  return schema;
}

/**
 * The ids of the calls of the assistant message at `i` that have a result in the message after it. A
 * call without one (a reply cut off by the limit or refused, whose calls never ran) is not sent back:
 * both APIs refuse a call with no result after it, and the conversation could never go on.
 */
export function answeredCalls(messages: ChatMessage[], i: number): Set<string> {
  const next = messages[i + 1];
  return new Set(next?.role === 'tool' ? next.results.map((r) => r.callId) : []);
}

/** The signal's reason when it aborted the request: the caller sees its own stop, not a provider error. */
export function abortReason(signal: AbortSignal): Error {
  const r = signal.reason as unknown;
  if (r instanceof Error) return r;
  const e = new Error('The request was stopped.');
  e.name = 'AbortError';
  return e;
}
