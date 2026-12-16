import type { Progress } from '@lynkmotion/core';

/**
 * The journey: waiting -> working -> handover -> editing.
 *
 * Only this direction exists. Once she is in `editing` she stays there: later
 * agent edits show live in the editor and the status line says the agent is
 * busy, but the screen never jumps back to `working`.
 */
export type Stage = 'waiting' | 'working' | 'handover' | 'editing';

/** An agent edit without a plan counts as "working" for this long. */
export const EDIT_WINDOW_MS = 30_000;
/** A plan with no progress update and no agent edit for this long counts as stopped. */
export const STALL_WINDOW_MS = 120_000;

export interface StageInput {
  /** Any clip on any track. */
  hasClips: boolean;
  progress: Progress | null;
  /** Newest agent (non-studio) edit seen since the studio opened. */
  lastAgentEditAt: number | null;
  /** `progressAt` from hello, `at` from progress events. 0 or null = unknown (older than every window). */
  lastProgressAt: number | null;
  /** When the studio loaded (hello received). */
  openedAt: number;
  now: number;
  /** She pressed "Toch zelf bewerken". */
  skipped: boolean;
  /** The stage from the previous evaluation, null on the first evaluation after load. */
  previous: Stage | null;
  /** The stoppedAt from the previous evaluation; it stays while in handover/editing. */
  previousStoppedAt?: { step: number; total: number } | null;
  /**
   * A reply of the in-app assistant is running (her message from "Wat wil je maken?" or the chat). It
   * counts as the agent at work from the moment she sent it, before its first plan or edit.
   */
  replying?: boolean;
}

export interface StageResult {
  stage: Stage;
  /** Set when a plan stopped before it was done; `step` is 1-based. */
  stoppedAt?: { step: number; total: number };
}

function stopped(p: Progress): { step: number; total: number } {
  const total = p.steps.length;
  return { step: Math.min(p.current + 1, total), total };
}

/**
 * stoppedAt is sticky once set: it clears only when the agent is clearly active
 * again (a fresh plan that is not done) or the plan finished. The stage itself
 * never moves back.
 */
function keep(i: StageInput, plan: Progress | null, stalled: boolean): { stoppedAt?: { step: number; total: number } } {
  if (plan) return stalled ? { stoppedAt: stopped(plan) } : {};
  if (i.progress?.done) return {};
  return i.previousStoppedAt ? { stoppedAt: i.previousStoppedAt } : {};
}

/** The newest sign of the agent: a progress report (0/null = unknown) or an agent edit since the studio opened. */
function lastSignalAt(lastProgressAt: number | null, lastAgentEditAt: number | null, openedAt: number): number {
  const progressAt = lastProgressAt && lastProgressAt > 0 ? lastProgressAt : null;
  const agentEditAt = lastAgentEditAt !== null && lastAgentEditAt >= openedAt ? lastAgentEditAt : null;
  return Math.max(progressAt ?? -Infinity, agentEditAt ?? -Infinity);
}

/**
 * A plan that was already stale when she opened the studio, with no sign of the agent since, stopped in
 * an earlier session before it was done: it counts as stopped, so the editor opens and the status line
 * says where it stopped ("Claude is gestopt bij stap 2 van 4"), never that it finished.
 */
export function effectiveProgress(progress: Progress | null, lastProgressAt: number | null, lastAgentEditAt: number | null, openedAt: number): Progress | null {
  if (!progress || progress.done || progress.stopped) return progress;
  const last = lastSignalAt(lastProgressAt, lastAgentEditAt, openedAt);
  const staleAtOpen = !Number.isFinite(last) || openedAt - last >= STALL_WINDOW_MS;
  return staleAtOpen ? { ...progress, stopped: true } : progress;
}

export function deriveStage(input: StageInput): StageResult {
  let progress = effectiveProgress(input.progress, input.lastProgressAt, input.lastAgentEditAt, input.openedAt);
  // A running reply has not announced its plan yet: a plan that stopped before is not its plan.
  if (input.replying && progress && !progress.done && progress.stopped) progress = null;
  const i = { ...input, progress };
  const { now } = i;
  const plan = progress && !progress.done ? progress : null;
  const agentEditAt = i.lastAgentEditAt !== null && i.lastAgentEditAt >= i.openedAt ? i.lastAgentEditAt : null;
  // a running reply is a sign of the agent right now
  const lastSignal = i.replying ? now : lastSignalAt(i.lastProgressAt, i.lastAgentEditAt, i.openedAt);
  // a plan that ended as stopped (she stopped the assistant, or its reply failed) is stopped at once
  const stalled = !!progress?.stopped || !Number.isFinite(lastSignal) || now - lastSignal >= STALL_WINDOW_MS;
  const stoppedAt = plan ? stopped(plan) : undefined;

  // Skipping goes straight to the editor, no handover.
  if (i.skipped || i.previous === 'editing') return { stage: 'editing', ...keep(i, plan, stalled) };

  // The handover lasts until the UI calls finishHandover().
  if (i.previous === 'handover') return { stage: 'handover', ...keep(i, plan, stalled) };

  // First evaluation after load: never replay the handover for work that already happened.
  if (i.previous === null) {
    if (i.replying && !plan) return { stage: 'working' };
    if (plan) {
      if (!stalled) return { stage: 'working' };
      return i.hasClips ? { stage: 'editing', stoppedAt } : { stage: 'waiting' };
    }
    if (progress?.done) return { stage: i.hasClips ? 'editing' : 'waiting' };
    if (agentEditAt !== null && now - agentEditAt < EDIT_WINDOW_MS) return { stage: 'working' };
    return { stage: i.hasClips ? 'editing' : 'waiting' };
  }

  // previous is 'waiting' or 'working'.
  const wasWorking = i.previous === 'working';
  if (plan) {
    if (!stalled) return { stage: 'working' };
    return wasWorking ? { stage: 'handover', stoppedAt } : { stage: i.hasClips ? 'editing' : 'waiting', ...(i.hasClips ? { stoppedAt } : {}) };
  }
  if (i.replying) return { stage: 'working' };
  if (progress?.done) {
    // Finished plan: hand over if we watched it work, otherwise just open the editor.
    if (wasWorking || agentEditAt !== null) return { stage: 'handover' };
    return { stage: i.hasClips ? 'editing' : 'waiting' };
  }
  // No plan (never announced, or cleared): working while edits keep arriving.
  if (agentEditAt !== null && now - agentEditAt < EDIT_WINDOW_MS) return { stage: 'working' };
  if (wasWorking) return { stage: 'handover' };
  // Waiting, and no agent has worked: an existing project (or one she filled herself) opens in the editor.
  return { stage: i.hasClips ? 'editing' : 'waiting' };
}
