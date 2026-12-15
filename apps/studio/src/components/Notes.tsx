import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { toShortTime, type Marker } from '@lynkmotion/core';
import { usePlayheadValue, useStudio } from '../lib/store.ts';
import { useStrings } from '../strings/index.ts';
import { Icon } from './Icon.tsx';

/** A note shows in the viewer while the playhead is this close (seconds). */
export const NOTE_WINDOW = 0.5;

export function useNotes(): Marker[] {
  const markers = useStudio((s) => s.project?.markers);
  return (markers ?? []).filter((m) => m.kind === 'note').sort((a, b) => a.t - b.t);
}

/** m:ss, tabular. */
export function noteTime(t: number): string {
  const sec = Math.floor(t);
  return `${Math.floor(sec / 60)}:${String(sec % 60).padStart(2, '0')}`;
}

/** The first note within reach of the playhead, if any. */
export function noteAt(notes: Marker[], time: number): Marker | undefined {
  return notes.find((n) => Math.abs(n.t - time) <= NOTE_WINDOW);
}

/** Saves a note at `t`; empty text saves nothing. */
export function saveNote(t: number, text: string) {
  const label = text.trim();
  if (!label) return;
  void useStudio.getState().apply([{ op: 'marker.add', t, label, kind: 'note' }]);
}

/**
 * The inline editor for a new note: a small glass popover above the playhead, drawn in a portal
 * (the timeline clips its children). Enter saves, Escape cancels, empty text cancels.
 */
export function NoteEditor() {
  const s = useStrings();
  const draft = useStudio((st) => st.noteDraft);
  const [text, setText] = useState('');
  const [pos, setPos] = useState<{ x: number; y: number } | null>(null);
  const ref = useRef<HTMLInputElement>(null);
  const close = () => useStudio.setState({ noteDraft: null });

  useLayoutEffect(() => {
    if (draft === null) return;
    setText('');
    const head = document.querySelector('[data-testid=playhead]')?.getBoundingClientRect();
    const tl = document.querySelector('[data-testid=timeline]')?.getBoundingClientRect();
    const x = head ? head.left : (tl?.left ?? 0) + 24;
    const y = tl?.top ?? head?.top ?? 0;
    setPos({ x: Math.max(8, Math.min(x - 24, window.innerWidth - 288)), y });
  }, [draft]);
  useEffect(() => { if (draft !== null && pos) ref.current?.focus(); }, [draft, pos]);
  // A click elsewhere closes an empty editor; with text in it the popover stays, so nothing she typed is lost.
  const textRef = useRef(text);
  textRef.current = text;
  useEffect(() => {
    if (draft === null) return;
    const onDown = (e: PointerEvent) => {
      if ((e.target as Element | null)?.closest('[data-testid=note-popover]')) return;
      if (!textRef.current.trim()) useStudio.setState({ noteDraft: null });
    };
    document.addEventListener('pointerdown', onDown, true);
    return () => document.removeEventListener('pointerdown', onDown, true);
  }, [draft]);

  if (draft === null || !pos) return null;
  return createPortal(
    <div className="note-popover glass" role="dialog" aria-label={s.notes.label} style={{ left: pos.x, top: pos.y }} data-testid="note-popover">
      <span className="note-overline t-overline">{s.notes.label}</span>
      <input
        ref={ref} className="note-field" type="text" value={text} placeholder={s.notes.placeholder} aria-label={s.notes.field} data-testid="note-field"
        onChange={(e) => setText(e.target.value)}
        onKeyDown={(e) => {
          if (e.nativeEvent.isComposing) return;
          if (e.key === 'Enter') { e.preventDefault(); e.stopPropagation(); saveNote(draft, text); close(); }
          else if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); close(); }
        }}
      />
      <div className="note-actions">
        <button type="button" className="btn ghost small" data-testid="note-cancel" onClick={close}>{s.notes.cancel}</button>
        <button type="button" className="btn small" data-testid="note-save" onClick={() => { saveNote(draft, text); close(); }}>{s.notes.save}</button>
      </div>
    </div>,
    document.body,
  );
}

/** The rail tool "Notities": add at the playhead, then every note with jump and delete. */
export function NotesPanel() {
  const s = useStrings();
  const notes = useNotes();
  return (
    <div className="notes-panel">
      <button type="button" className="btn wide" data-testid="panel-add-note" onClick={() => useStudio.getState().startNote()}>
        <Icon name="note" size={16} /><span>{s.notes.add}</span>
      </button>
      {notes.length === 0 && <p className="panel-empty">{s.notes.empty}</p>}
      <ul className="note-list">
        {notes.map((n) => (
          <li key={n.id} className="note-row" data-testid="note-row">
            <span className="note-time tabular">{noteTime(n.t)}</span>
            <span className="note-text">{n.label}</span>
            <button type="button" className="icon-btn" title={s.notes.jump} aria-label={s.notes.jump} data-testid="note-jump" onClick={() => useStudio.getState().setTime(n.t)}><Icon name="play" size={16} /></button>
            <button type="button" className="icon-btn" title={s.notes.remove} aria-label={s.notes.remove} data-testid="note-delete" onClick={() => void useStudio.getState().apply([{ op: 'marker.remove', id: n.id }])}><Icon name="trash" size={16} /></button>
          </li>
        ))}
      </ul>
    </div>
  );
}

/** The note bubble and card at the top right of the video, while the playhead is on a note. */
export function NoteBubble({ right, top }: { right: number; top: number }) {
  const s = useStrings();
  const notes = useNotes();
  // Checked on every playhead change, but it renders only when the note under the playhead changes.
  const id = usePlayheadValue((t) => noteAt(notes, t)?.id, 0);
  const n = id === undefined ? undefined : notes.find((x) => x.id === id);
  if (!n) return null;
  return (
    <div className="note-stage" style={{ right, top }} data-testid="note-bubble" title={toShortTime(n.t)}>
      <div className="note-card glass" data-testid="note-card">
        <span className="note-overline t-overline">{s.notes.label}</span>
        <span className="note-card-text">{n.label}</span>
      </div>
      <span className="note-dot" aria-hidden><Icon name="note" size={16} /></span>
    </div>
  );
}
