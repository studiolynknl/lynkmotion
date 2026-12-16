import { z } from 'zod';

/** The longest etaSeconds an agent may report: one day. */
export const MAX_ETA_SECONDS = 86_400;

/**
 * Transient progress an agent reports while it edits: a plan (steps) and the step it is on.
 * It is never stored in project.json and is not part of undo.
 */
export const ProgressSchema = z.object({
  steps: z.array(z.string().min(1).max(80)).min(1).max(12),
  current: z.number().int().min(0),
  done: z.boolean().default(false),
  /** Rough seconds left; at most a day, so a wrong unit cannot show "nog 11574 dagen". */
  etaSeconds: z.number().int().min(0).max(MAX_ETA_SECONDS).optional(),
  /** The work ended before the plan was done (stopped, or a failed reply): shown as stopped, never as busy. */
  stopped: z.boolean().optional(),
  source: z.string(),
});
export type Progress = z.infer<typeof ProgressSchema>;

/** Structured error in the same style as op errors: a code, a message and a hint that says how to fix it. */
export class ProgressError extends Error {
  constructor(public code: 'PROGRESS_STEP_OUT_OF_RANGE' | 'PROGRESS_NO_STEPS' | 'PROGRESS_PLAN_DONE' | 'INVALID', message: string, public hint?: string) {
    super(`${code}: ${message}${hint ? `\nhint: ${hint}` : ''}`);
  }
}
