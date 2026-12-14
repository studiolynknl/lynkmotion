import { useStudio } from '../../lib/store.ts';
import { useStrings } from '../../strings/index.ts';

function hhmm(ms: number) {
  const d = new Date(ms);
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
}

/** One quiet line about Claude's work: live while it edits, otherwise when it last finished. Text, not a button. */
export function StatusLine() {
  const s = useStrings();
  const stage = useStudio((x) => x.stage);
  const activity = useStudio((x) => x.activity);
  const working = stage === 'working';
  const last = activity[0];
  const text = working ? s.status.live : last ? s.status.doneAt(hhmm(last.at)) : s.status.notStarted;
  return (
    <div className={`status-line ${working ? 'is-live' : ''}`} data-testid="activity">
      <span className="status-dot" aria-hidden />
      <span>{text}</span>
    </div>
  );
}
