/**
 * The chat with the in-app assistant (R3-03, R3-05A), as data: which reply carries the plan, what its plan
 * shows, and what its "Ongedaan maken" can do now. The components draw this; the store follows the replies.
 */
import type { Progress } from '@lynkmotion/core';
import type { ChatMessage, ChatReply } from './api.ts';

/** The reply whose plan is the assistant's current one: the last that reported progress. -1 for none. */
export function planReplyIndex(chat: readonly ChatMessage[], progress: Progress | null): number {
  if (progress?.source !== 'assistant') return -1;
  for (let i = chat.length - 1; i >= 0; i--) {
    const m = chat[i];
    if (m.role === 'assistant' && (m.plan || m.tools.some((t) => t.name === 'report_progress'))) return i;
  }
  return -1;
}

/**
 * How a reply's plan ends up: live while the reply runs, done when the plan says so, and otherwise stopped
 * where it was (she stopped it, it failed, or it ended without finishing the plan).
 */
export function replyPlan(reply: ChatReply, progress: Progress): { finished: boolean; stoppedAt: { step: number; total: number } | null } {
  if (progress.done) return { finished: true, stoppedAt: null };
  if (reply.pending && !progress.stopped) return { finished: false, stoppedAt: null };
  const total = progress.steps.length;
  return { finished: false, stoppedAt: { step: Math.min(progress.current + 1, total), total } };
}

/**
 * What a reply's "Ongedaan maken" is now. `none`: no button (it changed nothing, or still runs). `ready`:
 * it undoes the reply in one step. `later`: something changed after it. `mixed`: someone else edited
 * while it ran, so its undo would take their edit too. `undone`: done already.
 */
export type ReplyUndo = 'none' | 'ready' | 'later' | 'mixed' | 'undone';

export function replyUndo(reply: ChatReply, revision: number | null): ReplyUndo {
  if (reply.pending || !reply.changed) return 'none';
  if (reply.undone) return 'undone';
  if (reply.mixed) return 'mixed';
  return revision === reply.revisionAfter ? 'ready' : 'later';
}

/** Whether the chat should end in suggestions: after a reply that has finished without an error, and none runs. */
export function showSuggestions(chat: readonly ChatMessage[]): boolean {
  const last = chat.at(-1);
  return !!last && last.role === 'assistant' && !last.pending && !last.error;
}
