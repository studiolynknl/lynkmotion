import type { Progress } from '@lynkmotion/core';
import { progressView } from '../../lib/progressView.ts';
import { useStrings } from '../../strings/index.ts';
import { LynkMark } from '../brand/LynkMark.tsx';
import { Icon } from '../Icon.tsx';

/**
 * What she sees while Claude edits (screen 03): the breathing Lus, a heading, the step she is on, a 4 px
 * progress bar with the time estimate, and the steps of Claude's announced plan. Without a plan the bar
 * is indeterminate: the app cannot measure progress on its own. In the handover the card leaves in its
 * final state: `finished` (done, a full still bar) or `stoppedAt` (where a stalled plan stopped).
 * The content comes from lib/progressView.ts.
 */
export function ProgressCard({ progress, finished = false, stoppedAt = null }: {
  progress: Progress | null;
  finished?: boolean;
  stoppedAt?: { step: number; total: number } | null;
}) {
  const s = useStrings();
  const w = s.stage.working;
  const v = progressView(w, progress, { finished, stoppedAt });
  return (
    <section className="progress-card glass" aria-label={v.title} data-testid="progress-card">
      <div className="progress-head">
        <LynkMark size={28} breathing={v.breathing} decorative />
        <div>
          <h2 className="t-heading progress-title">{v.title}</h2>
          <div className="t-body-sm progress-sub tabular" aria-live="polite">{v.sub}</div>
        </div>
      </div>
      <div
        className="progress-meter" role="progressbar" aria-label={w.progress}
        aria-valuemin={0} aria-valuemax={100} aria-valuenow={v.pct ?? undefined} aria-valuetext={v.sub ?? undefined}
      >
        <div className={`progress-track ${v.indeterminate ? 'is-indeterminate' : ''}`}>
          <div className="progress-fill" style={v.pct === null ? undefined : { width: `${v.pct}%` }} />
        </div>
        {(v.eta || (v.pct !== null && progress)) && (
          <div className="progress-numbers t-label tabular">
            <span>{v.eta}</span>
            {v.pct !== null && progress && <span>{v.pct}%</span>}
          </div>
        )}
      </div>
      {progress && (
        <ol className="progress-steps" aria-label={w.steps}>
          {progress.steps.map((step, i) => {
            const state = v.steps[i];
            return (
              <li key={i} className={`progress-step is-${state}`} aria-current={state === 'current' || state === 'stopped' ? 'step' : undefined}>
                <span className="progress-mark" aria-hidden>{state === 'done' && <Icon name="check" size={18} />}</span>
                <span>{step}</span>
              </li>
            );
          })}
        </ol>
      )}
    </section>
  );
}
