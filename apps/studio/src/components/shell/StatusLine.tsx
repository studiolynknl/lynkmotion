import { useEffect, useState } from 'react';
import { EDIT_WINDOW_MS } from '../../lib/stage.ts';
import { statusBy, statusOf } from '../../lib/status.ts';
import { useStudio } from '../../lib/store.ts';
import { useStrings } from '../../strings/index.ts';

function hhmm(ms: number) {
  const d = new Date(ms);
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
}

/**
 * One quiet line about Claude's work: live while it edits (also in the editor when she skipped ahead),
 * where it stopped when a plan stalled, otherwise when it last finished. Text, not a button.
 */
export function StatusLine() {
  const s = useStrings();
  const stage = useStudio((x) => x.stage);
  const lastEdit = useStudio((x) => x.activity[0]?.at ?? null);
  const progress = useStudio((x) => x.progress);
  const progressAt = useStudio((x) => x.progressAt);
  const stoppedAt = useStudio((x) => x.stoppedAt);
  const openedAt = useStudio((x) => x.openedAt);
  const replying = useStudio((x) => x.chatRunning);
  const byAssistant = useStudio((x) => x.activity[0]?.source === 'assistant');
  const workingBy = useStudio((x) => x.workingBy);
  const provider = useStudio((x) => x.chatProvider);
  const name = s.settings.providers[provider].name;
  const [now, setNow] = useState(Date.now);
  // An agent edit keeps the line live for a while: look again when that window closes.
  useEffect(() => {
    if (lastEdit === null) return;
    const left = lastEdit + EDIT_WINDOW_MS - Date.now();
    if (left <= 0) return;
    const t = setTimeout(() => setNow(Date.now()), left + 50);
    return () => clearTimeout(t);
  }, [lastEdit]);
  const input = { stage, lastAgentEditAt: lastEdit, progress, progressAt, stoppedAt, openedAt, replying, lastEditByAssistant: byAssistant, workingBy, now: Math.max(now, Date.now()) };
  const st = statusOf(input);
  // the in-app assistant's work carries the provider's name; another agent keeps the round-2 text
  const mine = statusBy(input, st) === 'assistant';
  const text = st.kind === 'live' ? (mine ? s.status.liveBy(name) : s.status.live)
    : st.kind === 'stopped' ? (mine ? s.chat.planStopped(name, st.step, st.total) : s.stage.working.stopped(st.step, st.total))
    : st.kind === 'doneAt' ? (mine ? s.status.doneAtBy(name, hhmm(st.at)) : s.status.doneAt(hhmm(st.at)))
    : s.status.notStarted;
  const live = st.kind === 'live';
  return (
    <div className={`status-line ${live ? 'is-live' : ''}`} data-testid="activity">
      <span className="status-dot" aria-hidden />
      <span>{text}</span>
    </div>
  );
}
