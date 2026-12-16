/** What both providers share: a tool's input as JSON Schema, and the reason of an aborted request. */
import { z } from 'zod';
import type { ToolDef } from './providers.ts';

/** A tool's input as a JSON Schema object, as both APIs take it. */
export function inputSchema(tool: ToolDef): Record<string, unknown> {
  const { $schema: _drop, ...schema } = z.toJSONSchema(tool.input, { io: 'input' }) as Record<string, unknown>;
  return schema;
}

/** The signal's reason when it aborted the request: the caller sees its own stop, not a provider error. */
export function abortReason(signal: AbortSignal): Error {
  const r = signal.reason as unknown;
  if (r instanceof Error) return r;
  const e = new Error('The request was stopped.');
  e.name = 'AbortError';
  return e;
}
