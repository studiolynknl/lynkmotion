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
 *
 * Inside a reply of the chat (`inChat`, R3-03) the card is the plan only: the bar, the step with the
 * percentage, and the steps; the reply above it says who is working. `inChat.name` names the provider
 * where the plan stopped.
 */
export function ProgressCard({ progress, finished = false, stoppedAt = null, inChat, by }: {
  progress: Progress | null;
  finished?: boolean;
  stoppedAt?: { step: number; total: number } | null;
  inChat?: { name: string };
  /** The in-app assistant's plan with the chat closed: the card names its provider instead of Claude. */
  by?: string;
}) {
  const s = useStrings();
  const w = by ? { ...s.stage.working, title: s.chat.editTitle(by), stopped: (n: number, total: number) => s.chat.planStopped(by, n, total) } : s.stage.working;
  const v = progressView(w, progress, { finished, stoppedAt });
  if (inChat && progress) return <PlanCard progress={progress} v={{ ...v, sub: stoppedAt ? s.chat.planStopped(inChat.name, stoppedAt.step, stoppedAt.total) : v.sub }} />;
  return (
    <section className="progress-card glass" aria-label={v.title} data-testid="progress-card" data-handover="card">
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

/** The plan in a reply of the chat: the bar, "Stap 3 van 6" with the percentage, and the steps. */
function PlanCard({ progress, v }: { progress: Progress; v: ReturnType<typeof progressView> }) {
  const s = useStrings();
  const w = s.stage.working;
  return (
    <section className="progress-card is-in-chat" aria-label={w.progress} data-testid="progress-card">
      <div
        className="progress-meter" role="progressbar" aria-label={w.progress}
        aria-valuemin={0} aria-valuemax={100} aria-valuenow={v.pct ?? undefined} aria-valuetext={v.sub ?? undefined}
      >
        <div className="progress-track">
          <div className="progress-fill" style={{ width: `${v.pct ?? 0}%` }} />
        </div>
        <div className="progress-numbers t-label tabular" aria-live="polite">
          <span>{v.sub}</span>
          <span>{v.pct ?? 0}%</span>
        </div>
      </div>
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
    </section>
  );
}
