import { useMemo, useState } from 'react';
import { groupSentences, timelineWords, toShortTime } from '@lynkmotion/core';
import { useStudio } from '../lib/store.ts';
import { useStrings } from '../strings/index.ts';
import { Icon } from './Icon.tsx';


/**
 * The words spoken on the timeline, in timeline order. Editing text here is
 * editing the video: select words and cut them, or correct a misheard word.
 */
export function TranscriptPanel() {
  const s = useStrings(); const T = s.transcript;
  const project = useStudio((s) => s.project)!;
  const transcripts = useStudio((s) => s.transcripts);
  const time = useStudio((s) => s.time);
  const apply = useStudio((s) => s.apply);
  const words = useMemo(() => timelineWords(project, transcripts), [project, transcripts]);
  const sentences = useMemo(() => groupSentences(words), [words]);
  const [sel, setSel] = useState<{ a: number; b: number } | null>(null);
  const [editing, setEditing] = useState<string | null>(null);
  const index = useMemo(() => new Map(words.map((w, i) => [w.id + w.clipId, i])), [words]);

  if (!words.length) {
    return <div className="panel-empty">{T.empty} {Object.keys(transcripts).length ? 'The transcribed media is not on the timeline yet.' : 'Open Media and press Transcribe on a clip.'}</div>;
  }
  const lo = sel ? Math.min(sel.a, sel.b) : -1;
  const hi = sel ? Math.max(sel.a, sel.b) : -1;
  const selectedIds = sel ? words.slice(lo, hi + 1).map((w) => w.id) : [];

  return (
    <div className="transcript" data-testid="transcript">
      <div className="transcript-bar">
        <span className="hint">{sel ? T.selected(selectedIds.length) : T.hint}</span>
        <button className="btn small danger" disabled={!sel} data-testid="cut-words"
          onClick={async () => { if (sel) { const r = await apply([{ op: 'timeline.removeWords', wordIds: selectedIds }]); if (r.ok) setSel(null); } }}>
          <Icon name="scissors" size={14} /> {T.cut}
        </button>
      </div>
      <div className="transcript-body">
        {sentences.map((s) => (
          <p key={s[0].id + s[0].clipId}>
            <span className="ts mono" onClick={() => useStudio.getState().setTime(s[0].start)}>{toShortTime(s[0].start)}</span>
            {s.map((w) => {
              const i = index.get(w.id + w.clipId)!;
              const active = time >= w.start && time < w.end;
              const key = w.id + w.clipId;
              if (editing === key) {
                return (
                  <input key={key} className="word-edit" autoFocus defaultValue={w.text} data-testid="word-edit"
                    onKeyDown={(e) => {
                      e.stopPropagation();
                      if (e.key === 'Enter') (e.target as HTMLInputElement).blur();
                      if (e.key === 'Escape') setEditing(null);
                    }}
                    onBlur={async (e) => {
                      const text = e.target.value.trim();
                      setEditing(null);
                      if (text && text !== w.text) await apply([{ op: 'transcript.editWord', mediaId: w.mediaId, wordId: w.id, text }]);
                    }} />
                );
              }
              return (
                <span key={key} className={`word ${active ? 'active' : ''} ${i >= lo && i <= hi ? 'sel' : ''}`} data-word-id={w.id}
                  onClick={(e) => {
                    if (e.shiftKey && sel) setSel({ a: sel.a, b: i });
                    else { setSel({ a: i, b: i }); useStudio.getState().setTime(w.start); }
                  }}
                  onDoubleClick={() => { setSel(null); setEditing(key); }}
                  title={`${toShortTime(w.start)} · ${w.id}`}>
                  {w.text}{' '}
                </span>
              );
            })}
          </p>
        ))}
      </div>
    </div>
  );
}
