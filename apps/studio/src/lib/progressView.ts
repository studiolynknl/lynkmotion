import type { Progress } from '@lynkmotion/core';
import type { Strings } from '../strings/index.ts';

export type StepState = 'done' | 'current' | 'stopped' | 'todo';

export interface ProgressView {
  title: string;
  /** The line under the title; null when there is nothing to say (no empty line). */
  sub: string | null;
  /** 0 to 100, or null for the indeterminate bar. */
  pct: number | null;
  indeterminate: boolean;
  eta: string | null;
  /** The Lus breathes only while Claude is actually working. */
  breathing: boolean;
  steps: StepState[];
}

/**
 * What the progress card shows. While Claude works: the step it is on, or an indeterminate bar without a
 * plan. When it leaves in the handover: done (with or without a plan, a full still bar) or, for a plan
 * that stalled, where Claude stopped, with the bar left where it was.
 */
export function progressView(
  w: Strings['stage']['working'],
  progress: Progress | null,
  o: { finished?: boolean; stoppedAt?: { step: number; total: number } | null; /** The AI app at work (actorName). */ name: string },
): ProgressView {
  const total = progress?.steps.length ?? 0;
  if (o.stoppedAt) {
    const at = progress ? Math.min(progress.current, total) : 0;
    return {
      title: w.title(o.name), sub: w.stopped(o.name, o.stoppedAt.step, o.stoppedAt.total),
      pct: progress ? Math.round((at / total) * 100) : 100, indeterminate: false, eta: null, breathing: false,
      steps: progress ? progress.steps.map((_, i) => (i < at ? 'done' : i === at ? 'stopped' : 'todo')) : [],
    };
  }
  if (o.finished || progress?.done) {
    return {
      title: w.doneTitle, sub: progress ? w.allDone(total) : null, pct: 100, indeterminate: false, eta: null, breathing: false,
      steps: progress ? progress.steps.map(() => 'done') : [],
    };
  }
  if (!progress) {
    return { title: w.title(o.name), sub: w.unknownEta, pct: null, indeterminate: true, eta: null, breathing: true, steps: [] };
  }
  const at = Math.min(progress.current, total);
  return {
    title: w.title(o.name),
    sub: w.step(Math.min(progress.current + 1, total), total),
    pct: Math.round((at / total) * 100),
    indeterminate: false,
    eta: progress.etaSeconds !== undefined ? w.eta(Math.max(1, Math.round(progress.etaSeconds / 60))) : null,
    breathing: true,
    steps: progress.steps.map((_, i) => (i < at ? 'done' : i === at ? 'current' : 'todo')),
  };
}
