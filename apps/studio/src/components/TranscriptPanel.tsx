import { memo, useCallback, useMemo, useRef, useState } from 'react';
import { groupSentences, timelineWords, toShortTime } from '@lynkmotion/core';
import { usePlayheadValue, useStudio } from '../lib/store.ts';
import { useStrings } from '../strings/index.ts';
import { Icon } from './Icon.tsx';

type TimelineWord = ReturnType<typeof timelineWords>[number];

/** The highlight follows playback this many times per second. */
const HIGHLIGHT_HZ = 10;

/** Indices of the words under the playhead, as "3" or "3,4" ("" for none). */
function activeAt(words: readonly TimelineWord[], t: number): string {
  let key = '';
  for (let i = 0; i < words.length; i++) if (t >= words[i].start && t < words[i].end) key += (key ? ',' : '') + i;
  return key;
}

/** One word. Memoized: the highlight moving on renders only the two words it moves between. */
const Word = memo(function Word({ w, index, active, selected, onPick, onEdit }: {
  w: TimelineWord; index: number; active: boolean; selected: boolean;
  onPick: (index: number, start: number, shift: boolean) => void; onEdit: (key: string) => void;
}) {
  return (
    <span className={`word ${active ? 'active' : ''} ${selected ? 'sel' : ''}`} data-word-id={w.id}
      onClick={(e) => onPick(index, w.start, e.shiftKey)}
      onDoubleClick={() => onEdit(w.id + w.clipId)}
      title={`${toShortTime(w.start)} · ${w.id}`}>
      {w.text}{' '}
    </span>
  );
});

/**
 * The words spoken on the timeline, in timeline order. Editing text here is
 * editing the video: select words and cut them, or correct a misheard word.
 */
export function TranscriptPanel() {
  const s = useStrings(); const T = s.transcript;
  const project = useStudio((s) => s.project)!;
  const transcripts = useStudio((s) => s.transcripts);
  const apply = useStudio((s) => s.apply);
  const words = useMemo(() => timelineWords(project, transcripts), [project, transcripts]);
  const sentences = useMemo(() => groupSentences(words), [words]);
  const [sel, setSel] = useState<{ a: number; b: number } | null>(null);
  const [editing, setEditing] = useState<string | null>(null);
  const index = useMemo(() => new Map(words.map((w, i) => [w.id + w.clipId, i])), [words]);
  const activeKey = usePlayheadValue((t) => activeAt(words, t), HIGHLIGHT_HZ);
  const active = useMemo(() => new Set(activeKey ? activeKey.split(',').map(Number) : []), [activeKey]);
  const selRef = useRef(sel);
  selRef.current = sel;
  const onPick = useCallback((i: number, start: number, shift: boolean) => {
    const cur = selRef.current;
    if (shift && cur) setSel({ a: cur.a, b: i });
    else { setSel({ a: i, b: i }); useStudio.getState().setTime(start); }
  }, []);
  const onEdit = useCallback((key: string) => { setSel(null); setEditing(key); }, []);

  if (!words.length) {
    return <div className="panel-empty">{T.empty} {Object.keys(transcripts).length ? T.notOnTimeline : T.pressTranscribe}</div>;
  }
  const lo = sel ? Math.min(sel.a, sel.b) : -1;
  const hi = sel ? Math.max(sel.a, sel.b) : -1;
  const selectedIds = sel ? words.slice(lo, hi + 1).map((w) => w.id) : [];

  return (
    <div className="transcript" data-testid="transcript">
      <div className="transcript-bar">
        <span className="hint">{sel ? T.selected(selectedIds.length) : T.hint}</span>
        <button type="button" className="btn small" disabled={!sel} data-testid="cut-words"
          onClick={async () => { if (sel) { const r = await apply([{ op: 'timeline.removeWords', wordIds: selectedIds }]); if (r.ok) setSel(null); } }}>
          <Icon name="scissors" size={16} /> {T.cut}
        </button>
      </div>
      <div className="transcript-body">
        {sentences.map((s) => (
          <p key={s[0].id + s[0].clipId}>
            <span className="ts tabular" onClick={() => useStudio.getState().setTime(s[0].start)}>{toShortTime(s[0].start)}</span>
            {s.map((w) => {
              const i = index.get(w.id + w.clipId)!;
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
              return <Word key={key} w={w} index={i} active={active.has(i)} selected={i >= lo && i <= hi} onPick={onPick} onEdit={onEdit} />;
            })}
          </p>
        ))}
      </div>
    </div>
  );
}
