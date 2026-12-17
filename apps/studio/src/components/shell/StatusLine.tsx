import { useEffect, useState } from 'react';
import { EDIT_WINDOW_MS } from '../../lib/stage.ts';
import { statusBy, statusOf } from '../../lib/status.ts';
import { useStudio } from '../../lib/store.ts';
import { actorName } from '../../lib/aiApps.ts';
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
  const aiApps = useStudio((x) => x.aiApps);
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
  // the line names who did the work: the in-app assistant's provider, or the AI app connected over MCP
  const name = actorName(statusBy(input, st) === 'assistant' ? 'assistant' : 'mcp', aiApps, provider, s);
  const text = st.kind === 'live' ? s.status.live(name)
    : st.kind === 'stopped' ? s.stage.working.stopped(name, st.step, st.total)
    : st.kind === 'doneAt' ? s.status.doneAt(name, hhmm(st.at))
    : s.status.notStarted;
  const live = st.kind === 'live';
  return (
    <div className={`status-line ${live ? 'is-live' : ''}`} data-testid="activity">
      <span className="status-dot" aria-hidden />
      <span>{text}</span>
    </div>
  );
}
