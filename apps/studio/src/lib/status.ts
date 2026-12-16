import type { Progress } from '@lynkmotion/core';
import { EDIT_WINDOW_MS, effectiveProgress, type Stage } from './stage.ts';

export type Status =
  | { kind: 'live' }
  | { kind: 'stopped'; step: number; total: number }
  | { kind: 'doneAt'; at: number }
  | { kind: 'notStarted' };

export interface StatusInput {
  stage: Stage;
  /** Newest agent (non-studio) edit, null when none. */
  lastAgentEditAt: number | null;
  progress: Progress | null;
  progressAt: number | null;
  stoppedAt: { step: number; total: number } | null;
  now: number;
  /** When the studio opened; a plan already stale by then counts as stopped (see effectiveProgress). */
  openedAt?: number | null;
  /** A reply from the in-app assistant is running. */
  replying?: boolean;
  /** The newest agent edit came from the in-app assistant; once its reply ended, that edit does not keep the line live. */
  lastEditByAssistant?: boolean;
}

/**
 * What the status line in the top bar says. Live while Claude works, also in the editor when she skipped
 * ahead and the plan is still open or agent edits keep arriving; where Claude stopped; otherwise when it
 * last finished.
 */
export function statusOf(input: StatusInput): Status {
  const i = typeof input.openedAt === 'number'
    ? { ...input, progress: effectiveProgress(input.progress, input.progressAt, input.lastAgentEditAt, input.openedAt) }
    : input;
  if (i.stage === 'working' || i.replying) return { kind: 'live' };
  if (i.stoppedAt) return { kind: 'stopped', step: i.stoppedAt.step, total: i.stoppedAt.total };
  if (i.progress && !i.progress.done && i.progress.stopped) {
    const total = i.progress.steps.length;
    return { kind: 'stopped', step: Math.min(i.progress.current + 1, total), total };
  }
  if (i.progress && !i.progress.done) return { kind: 'live' };
  const finished = i.progress?.done && i.progressAt ? i.progressAt : null;
  // A plan marked done after the last edit means Claude has finished, however recent that edit was.
  const doneSinceEdit = finished !== null && (i.lastAgentEditAt === null || finished >= i.lastAgentEditAt);
  const replyEnded = i.lastEditByAssistant === true && !i.replying;
  if (!doneSinceEdit && !replyEnded && i.lastAgentEditAt !== null && i.now - i.lastAgentEditAt < EDIT_WINDOW_MS) return { kind: 'live' };
  const last = Math.max(i.lastAgentEditAt ?? -Infinity, finished ?? -Infinity);
  return Number.isFinite(last) ? { kind: 'doneAt', at: last } : { kind: 'notStarted' };
}
