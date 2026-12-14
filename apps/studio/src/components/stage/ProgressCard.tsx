import type { Progress } from '@lynkmotion/core';
import { useStrings } from '../../strings/index.ts';
import { LynkMark } from '../brand/LynkMark.tsx';
import { Icon } from '../Icon.tsx';

/**
 * What she sees while Claude edits (screen 03): the breathing Lus, a heading, the step she is on, a 4 px
 * progress bar with the time estimate, and the steps of Claude's announced plan. Without a plan the bar
 * is indeterminate: the app cannot measure progress on its own. `finished` shows the done state the
 * handover starts from.
 */
export function ProgressCard({ progress, finished = false }: { progress: Progress | null; finished?: boolean }) {
  const s = useStrings();
  const w = s.stage.working;
  const total = progress?.steps.length ?? 0;
  const done = progress ? (finished || progress.done ? total : Math.min(progress.current, total)) : 0;
  const pct = progress ? Math.round((done / total) * 100) : null;
  const allDone = finished || !!progress?.done;
  const title = allDone ? w.doneTitle : w.title;
  const sub = progress
    ? allDone ? w.allDone(total) : w.step(Math.min(progress.current + 1, total), total)
    : allDone ? null : w.unknownEta;
  const eta = !allDone && progress?.etaSeconds !== undefined ? w.eta(Math.max(1, Math.round(progress.etaSeconds / 60))) : null;
  return (
    <section className="progress-card glass" aria-label={title} data-testid="progress-card">
      <div className="progress-head">
        <LynkMark size={28} breathing={!allDone} decorative />
        <div>
          <h2 className="t-heading progress-title">{title}</h2>
          <div className="t-body-sm progress-sub tabular" aria-live="polite">{sub}</div>
        </div>
      </div>
      <div
        className="progress-meter" role="progressbar" aria-label={w.progress}
        aria-valuemin={0} aria-valuemax={100} aria-valuenow={pct ?? undefined} aria-valuetext={sub ?? undefined}
      >
        <div className={`progress-track ${pct === null ? 'is-indeterminate' : ''}`}>
          <div className="progress-fill" style={pct === null ? undefined : { width: `${pct}%` }} />
        </div>
        {(eta || pct !== null) && (
          <div className="progress-numbers t-label tabular">
            <span>{eta}</span>
            {pct !== null && <span>{pct}%</span>}
          </div>
        )}
      </div>
      {progress && (
        <ol className="progress-steps" aria-label={w.steps}>
          {progress.steps.map((step, i) => {
            const state = i < done ? 'done' : i === done && !allDone ? 'current' : 'todo';
            return (
              <li key={i} className={`progress-step is-${state}`} aria-current={state === 'current' ? 'step' : undefined}>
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
