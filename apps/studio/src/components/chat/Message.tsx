import { useState } from 'react';
import type { Progress } from '@lynkmotion/core';
import type { ChatMessage, ChatReply } from '../../lib/api.ts';
import { replyPlan, replyUndo } from '../../lib/chat.ts';
import { useStudio } from '../../lib/store.ts';
import { useStrings } from '../../strings/index.ts';
import { Icon } from '../Icon.tsx';
import { ProgressCard } from '../stage/ProgressCard.tsx';

/**
 * One message of the chat (R3-03, R3-05A). Hers is a bubble on the right. A reply carries the provider's
 * name as the speaker, its text, its plan as the progress card (`plan`, only on the reply whose plan is
 * the current one), how it ended (stopped, or an error in plain words), and "Ongedaan maken" when it
 * changed the project.
 */
export function Message({ m, plan }: { m: ChatMessage; plan: Progress | null }) {
  const s = useStrings();
  if (m.role === 'user') {
    return (
      <div className="chat-msg is-user">
        <span className="ui-offscreen">{s.chat.you}</span>
        <p className="chat-bubble t-body-sm" data-testid="chat-message-user">{m.text}</p>
      </div>
    );
  }
  return <Reply reply={m} plan={plan} />;
}

function Reply({ reply, plan }: { reply: ChatReply; plan: Progress | null }) {
  const s = useStrings();
  const name = s.settings.providers[reply.provider].name;
  const paragraphs = reply.text.split(/\n{2,}/).map((p) => p.trim()).filter(Boolean);
  const shown = plan ? replyPlan(reply, plan) : null;
  return (
    <div className="chat-msg is-reply" data-testid="chat-reply">
      <span className="chat-speaker t-caption" data-testid="chat-speaker">{name}</span>
      {paragraphs.map((p, i) => <p key={i} className="chat-text t-body-sm">{p}</p>)}
      {reply.pending && !paragraphs.length && !plan && <p className="chat-note t-label">{s.chat.thinking(name)}</p>}
      {plan && shown && <ProgressCard progress={plan} finished={shown.finished} stoppedAt={shown.stoppedAt} inChat name={name} />}
      {reply.error ? <ReplyError reply={reply} name={name} /> : reply.stopped && <p className="chat-note t-label" data-testid="chat-stopped">{s.chat.stopped}</p>}
      <Undo reply={reply} />
    </div>
  );
}

/**
 * Why the reply ended early, in her language. A failed one can show what the provider said behind a
 * "Details" toggle: the server already redacted it, and only the live reply has it. A key problem links to Settings.
 */
function ReplyError({ reply, name }: { reply: ChatReply; name: string }) {
  const s = useStrings();
  const code = reply.error!;
  const key = code === 'missing' || code === 'invalid';
  const openSettings = () => useStudio.setState({
    dialog: 'settings', exportOpen: false,
    settingsReason: { kind: code === 'missing' ? 'needKey' : 'keyProblem', provider: reply.provider },
  });
  const [open, setOpen] = useState(false);
  const d = code === 'failed' ? reply.details : undefined;
  const detailsId = `chat-details-${reply.replyId || 'live'}`;
  return (
    <div className="chat-error t-body-sm" data-testid="chat-error">
      <Icon name="alert" size={18} />
      <div className="chat-error-body">
        <p>
          {s.chat.errors[code](name)}
          {key && <> <button type="button" className="link-btn chat-error-link t-body-sm" onClick={openSettings}>{s.chat.openSettings}</button></>}
          {d && <> <button type="button" className="link-btn chat-error-link t-body-sm" onClick={() => setOpen((o) => !o)} aria-expanded={open} aria-controls={detailsId} data-testid="chat-details-toggle">{s.chat.details}</button></>}
        </p>
        {d && open && (
          <p className="chat-error-details t-caption" id={detailsId} data-testid="chat-details">
            {[d.status, d.type].filter((x) => x !== undefined).join(' ')}{d.status !== undefined || d.type ? ': ' : ''}{d.message}
          </p>
        )}
      </div>
    </div>
  );
}

/** "Ongedaan maken": the reply's changes in one step, only while it is the latest change; otherwise why not. */
function Undo({ reply }: { reply: ChatReply }) {
  const s = useStrings();
  const revision = useStudio((x) => x.project?.revision ?? null);
  const undoReply = useStudio((x) => x.undoReply);
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  const state = replyUndo(reply, revision);
  if (state === 'none') return null;
  if (state === 'undone') return <p className="chat-note chat-undone t-label" data-testid="chat-undone"><Icon name="check" size={16} />{s.chat.undone}</p>;
  const reason = state === 'later' ? s.chat.later : state === 'mixed' ? s.chat.mixed : failed ? s.chat.undoFailed : null;
  const reasonId = `undo-reason-${reply.replyId}`;
  const undo = async () => {
    setBusy(true);
    setFailed(false);
    const r = await undoReply(reply.replyId);
    setBusy(false);
    // refused because something changed since: the state says so; anything else gets its own line
    if (!r.ok && r.code !== 'changed-since') setFailed(true);
  };
  return (
    <div className="chat-undo">
      <button
        type="button" className="chat-undo-btn t-label" onClick={() => void undo()} disabled={state !== 'ready' || busy}
        aria-describedby={reason ? reasonId : undefined} aria-busy={busy || undefined}
      >
        <Icon name="undo" size={18} />{busy ? s.chat.undoing : s.chat.undo}
      </button>
      {reason && <p className="chat-note t-label" id={reasonId} data-testid="chat-undo-reason">{reason}</p>}
    </div>
  );
}
