import { useLayoutEffect, useMemo, useRef, useState } from 'react';
import { planReplyIndex, showSuggestions } from '../../lib/chat.ts';
import { useChatLayout } from '../../lib/chatLayout.ts';
import { activityRows, chatMode, mergeTimeline, railLabel } from '../../lib/aiApps.ts';
import { useStudio } from '../../lib/store.ts';
import { getLang, useStrings } from '../../strings/index.ts';
import { Icon } from '../Icon.tsx';
import { ActivityRow } from './ActivityRow.tsx';
import { Composer } from './Composer.tsx';
import { ConnectedHeader } from './ConnectedHeader.tsx';
import { Message } from './Message.tsx';
import './chat.css';

/** How close to the end of the conversation counts as "at the end": new messages then scroll into view. */
const STICK_PX = 48;

/**
 * The chat with the in-app assistant: the provider's name and what it does, the conversation, suggestions
 * after the last reply, and the composer.
 * - `working` (R3-03): beside her video while the assistant edits; it leaves with the handover.
 * - `editing` (R3-05A): a glass panel between the tool rail and the stage, opened from the rail. Where it
 *   does not fit next to the inspector it floats over the stage (lib/chatLayout.ts).
 * While a reply runs the composer is off and a round stop button stops it; its edits stay. In the editor
 * the send button is white: Exporteren is the editor's one lime action.
 */
export function ChatPanel({ mode, onClose, leaving = false }: {
  mode: 'working' | 'editing';
  onClose(): void;
  /** The working stage's panel during the handover: the editor's panel is there already, so this one is hidden from assistive tech and focus. */
  leaving?: boolean;
}) {
  const s = useStrings();
  const chat = useStudio((x) => x.chat);
  const progress = useStudio((x) => x.progress);
  const running = useStudio((x) => x.chatRunning);
  const draft = useStudio((x) => x.chatDraft);
  const provider = useStudio((x) => x.chatProvider);
  const sendChat = useStudio((x) => x.sendChat);
  const stopChat = useStudio((x) => x.stopChat);
  const aspect = useStudio((x) => (x.project ? x.project.settings.width / x.project.settings.height : 9 / 16));
  const layout = useChatLayout(aspect);
  const apps = useStudio((x) => x.aiApps);
  const aiActivity = useStudio((x) => x.aiActivity);
  const keyStatus = useStudio((x) => x.keyStatus);
  // Unknown counts as a key: the panel stays as it was until the backend has answered.
  const hasKey = keyStatus !== 'missing';
  const kind = chatMode(hasKey, apps);
  const name = railLabel(hasKey, provider, apps, s);
  const rows = useMemo(() => activityRows(aiActivity), [aiActivity]);
  const [sending, setSending] = useState(false);
  const [problem, setProblem] = useState<'busy' | 'tooLong' | 'failed' | null>(null);
  const field = useRef<HTMLTextAreaElement>(null);
  const log = useRef<HTMLDivElement>(null);
  const atEnd = useRef(true);
  const setDraft = (v: string) => useStudio.setState({ chatDraft: v });

  // New text keeps the conversation at its end, unless she scrolled up to read.
  useLayoutEffect(() => {
    const el = log.current;
    if (el && atEnd.current) el.scrollTop = el.scrollHeight;
  }, [chat, progress, rows]);

  const send = async () => {
    const text = draft.trim();
    if (!text || sending || running) return;
    setSending(true);
    setProblem(null);
    const r = await sendChat(text, getLang());
    setSending(false);
    if (r.ok) {
      if (useStudio.getState().chatDraft.trim() === text) setDraft('');
      atEnd.current = true;
    } else {
      setProblem(r.code === 'BUSY' ? 'busy' : r.code === 'TOO_LONG' ? 'tooLong' : 'failed');
    }
  };

  /** A suggestion fills an empty composer, or is added to what she wrote; it never sends. */
  const suggest = (chip: string) => {
    const now = draft.trimEnd();
    const next = !now ? chip : `${now}${/[.!?]$/.test(now) ? '' : '.'} ${chip}`;
    setDraft(next);
    setProblem(null);
    field.current?.focus();
    requestAnimationFrame(() => field.current?.setSelectionRange(next.length, next.length));
  };

  const planAt = planReplyIndex(chat, progress);
  const floating = mode === 'editing' && layout.floating;
  const start = s.stage.start;
  return (
    <aside
      className={`chat-panel glass is-${mode} ${floating ? 'is-floating' : ''}`} aria-label={s.chat.label(name)} data-testid="chat-panel"
      data-floating={floating} {...(mode === 'editing' ? { 'data-panel': 'chat' } : { 'data-handover': 'card' })}
      {...(leaving ? { inert: true, 'aria-hidden': true } : {})}
    >
      <header className="chat-head">
        <div className="chat-head-text">
          <h2 className="chat-title t-heading" data-testid="chat-title">{name}</h2>
          <p className="chat-subtitle t-caption" data-testid="chat-subtitle">{mode === 'working' ? s.chat.working : s.chat.editing}</p>
        </div>
        <button type="button" className="icon-btn chat-close" onClick={onClose} aria-label={s.chat.close} title={s.chat.close}>
          <Icon name="close" size={18} />
        </button>
      </header>
      {kind === 'setup' ? (
        <div className="chat-setup" data-testid="chat-setup">
          <h3 className="chat-setup-title t-heading">{s.chat.ai.setupTitle}</h3>
          <p className="chat-setup-sub t-body-sm">{s.chat.ai.setupSub}</p>
          <div className="chat-setup-actions">
            <button type="button" className="btn primary" onClick={() => useStudio.setState({ dialog: 'connect', exportOpen: false, settingsReason: null })} data-testid="chat-connect">{s.chat.ai.connect}</button>
            <button type="button" className="link-btn t-body-sm" onClick={() => useStudio.setState({ dialog: 'settings', exportOpen: false, settingsReason: { kind: 'needKey', provider } })} data-testid="chat-use-key">{s.chat.ai.useKey}</button>
          </div>
        </div>
      ) : (
        <>
          {kind === 'connected' && <ConnectedHeader apps={apps} />}
          <div
            className="chat-log" ref={log} role="log" aria-live="polite" aria-label={s.chat.log} tabIndex={0}
            onScroll={(e) => { const el = e.currentTarget; atEnd.current = el.scrollHeight - el.scrollTop - el.clientHeight < STICK_PX; }}
          >
            <div className="chat-log-inner">
              {kind === 'connected'
                ? rows.map((row) => <ActivityRow key={row.id} row={row} />)
                : kind === 'chat'
                  ? chat.map((m, i) => (
                    <Message key={m.role === 'assistant' && m.replyId ? m.replyId : `m${i}`} m={m} plan={i === planAt ? progress : null} />
                  ))
                  : mergeTimeline(chat, rows).map((item) => item.kind === 'activity'
                    ? <ActivityRow key={`a${item.row.id}`} row={item.row} by={apps.find((a) => a.app === item.row.app)?.label ?? item.row.name} />
                    : <Message key={item.message.role === 'assistant' && item.message.replyId ? item.message.replyId : `m${item.index}`} m={item.message} plan={item.index === planAt ? progress : null} />)}
            </div>
          </div>
          <div className="chat-foot">
            {kind === 'connected' ? (
              <p className="chat-connected-note t-body-sm" data-testid="chat-connected-note">{s.chat.ai.composer(name)}</p>
            ) : (
              <>
                {kind === 'chat+connected' && <ConnectedHeader apps={apps} compact />}
                {showSuggestions(chat) && !running && (
                  <div className="chat-chips" role="group" aria-label={s.chat.suggestions} data-testid="chat-chips">
                    {Object.values(s.chat.chips).map((chip) => (
                      <button key={chip} type="button" className="chat-chip t-label" onClick={() => suggest(chip)}>{chip}</button>
                    ))}
                  </div>
                )}
                <Composer
                  value={draft} onChange={(v) => { setDraft(v); setProblem(null); }} onSend={() => void send()} inputRef={field}
                  label={start.message(name)} placeholder={s.chat.placeholder(name)} sendLabel={s.chat.send} sending={sending}
                  disabled={running} tone="white" round rows={2} testId="chat-composer"
                  stop={running ? { label: s.chat.stop, onStop: () => void stopChat() } : undefined}
                  note={running ? s.chat.busy(name) : problem && <span role="alert">{problem === 'busy' ? start.busy(name) : start[problem]}</span>}
                />
              </>
            )}
          </div>
        </>
      )}
    </aside>
  );
}
