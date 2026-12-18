import { useEffect, useRef, useState, type ReactNode } from 'react';
import { Icon } from './Icon.tsx';
import { useStrings } from '../strings/index.ts';

export function Section({ title, children, right }: { title: string; children: ReactNode; right?: ReactNode }) {
  return (
    <section className="insp-section">
      <header><h3>{title}</h3>{right}</header>
      <div className="insp-grid">{children}</div>
    </section>
  );
}

export function Row({ label, children, wide }: { label: string; children: ReactNode; wide?: boolean }) {
  return (
    <label className={`row ${wide ? 'wide' : ''}`}>
      <span className="row-label">{label}</span>
      <span className="row-control">{children}</span>
    </label>
  );
}

/**
 * Number input that commits on Enter/blur and can be scrubbed by dragging its
 * label-side handle (the usual editor gesture).
 */
export function NumberField({ value, onCommit, step = 1, min, max, precision = 2, suffix, testId }: {
  value: number; onCommit: (v: number) => void; step?: number; min?: number; max?: number; precision?: number; suffix?: string; testId?: string;
}) {
  const s = useStrings();
  const [text, setText] = useState(fmt(value, precision));
  const focused = useRef(false);
  /** Set only by typing: a blur commits what she typed, never a stale copy of a value that changed meanwhile. */
  const dirty = useRef(false);
  useEffect(() => { if (!focused.current) setText(fmt(value, precision)); }, [value, precision]);
  const clamp = (v: number) => Math.min(max ?? Infinity, Math.max(min ?? -Infinity, v));
  const commit = () => {
    const typed = dirty.current;
    dirty.current = false;
    const v = Number(text);
    if (typed && Number.isFinite(v) && Math.abs(v - value) > 1e-9) onCommit(clamp(v));
    else setText(fmt(value, precision));
  };
  /**
   * The drag of the scrub handle. The handle captures the pointer, so its own handlers see the whole drag
   * and none outlive the field; a cancelled drag (pen, touch, the system) is discarded.
   */
  const drag = useRef<{ pointer: number; x0: number; v0: number; last: number } | null>(null);
  const scrub = {
    onPointerDown: (e: React.PointerEvent) => {
      try { e.currentTarget.setPointerCapture(e.pointerId); } catch { /* not an active pointer: the drag still works over the handle */ }
      drag.current = { pointer: e.pointerId, x0: e.clientX, v0: value, last: value };
    },
    onPointerMove: (e: React.PointerEvent) => {
      const d = drag.current;
      if (!d || d.pointer !== e.pointerId) return;
      d.last = clamp(Math.round((d.v0 + ((e.clientX - d.x0) / 4) * step) / step) * step);
      setText(fmt(d.last, precision));
    },
    onPointerUp: (e: React.PointerEvent) => {
      const d = drag.current;
      if (!d || d.pointer !== e.pointerId) return;
      drag.current = null;
      if (Math.abs(d.last - d.v0) > 1e-9) onCommit(d.last);
    },
    onPointerCancel: (e: React.PointerEvent) => {
      if (drag.current?.pointer !== e.pointerId) return;
      drag.current = null;
      setText(fmt(value, precision));
    },
  };
  return (
    <span className="num">
      <span className="scrub" {...scrub} title={s.fields.scrub} />
      <input value={text} inputMode="decimal" data-testid={testId}
        onFocus={() => { focused.current = true; }}
        onBlur={() => { focused.current = false; commit(); }}
        onChange={(e) => { dirty.current = true; setText(e.target.value); }}
        onKeyDown={(e) => {
          if (e.key === 'Enter') (e.target as HTMLInputElement).blur();
          if (e.key === 'ArrowUp' || e.key === 'ArrowDown') {
            e.preventDefault();
            const next = clamp(value + (e.key === 'ArrowUp' ? 1 : -1) * step * (e.shiftKey ? 10 : 1));
            // the field shows the step at once; the value itself comes back with the broadcast
            dirty.current = false;
            setText(fmt(next, precision));
            onCommit(next);
          }
          e.stopPropagation();
        }} />
      {suffix && <span className="suffix">{suffix}</span>}
    </span>
  );
}

function fmt(v: number, p: number) {
  return Number.isFinite(v) ? String(Number(v.toFixed(p))) : '';
}

export function TextField({ value, onCommit, multiline, testId, placeholder }: { value: string; onCommit: (v: string) => void; multiline?: boolean; testId?: string; placeholder?: string }) {
  const [text, setText] = useState(value);
  const focused = useRef(false);
  /** Set only by typing: a blur without typing shows the latest value instead of committing a stale one. */
  const dirty = useRef(false);
  useEffect(() => { if (!focused.current) setText(value); }, [value]);
  const props = {
    value: text, placeholder, 'data-testid': testId,
    onFocus: () => { focused.current = true; },
    onBlur: () => {
      focused.current = false;
      const typed = dirty.current;
      dirty.current = false;
      if (typed && text !== value) onCommit(text);
      else setText(value);
    },
    onChange: (e: React.ChangeEvent<HTMLInputElement | HTMLTextAreaElement>) => { dirty.current = true; setText(e.target.value); },
    onKeyDown: (e: React.KeyboardEvent) => {
      e.stopPropagation();
      if (e.key === 'Enter' && (!multiline || e.metaKey || e.ctrlKey)) (e.target as HTMLElement).blur();
      if (e.key === 'Escape') { dirty.current = false; setText(value); (e.target as HTMLElement).blur(); }
    },
  };
  return multiline ? <textarea rows={3} {...props} /> : <input {...props} />;
}

export function Select<T extends string>({ value, options, onChange, testId }: { value: T | ''; options: readonly (T | { value: T; label: string })[]; onChange: (v: T) => void; testId?: string }) {
  return (
    <select value={value} onChange={(e) => onChange(e.target.value as T)} data-testid={testId} onKeyDown={(e) => e.stopPropagation()}>
      {value === '' && <option value="">–</option>}
      {options.map((o) => {
        const v = typeof o === 'string' ? o : o.value;
        const l = typeof o === 'string' ? o : o.label;
        return <option key={v} value={v}>{l}</option>;
      })}
    </select>
  );
}

export function ColorField({ value, onChange }: { value: string; onChange: (v: string) => void }) {
  const hex = /^#[0-9a-f]{6}/i.test(value) ? value.slice(0, 7) : '#ffffff';
  return (
    <span className="color">
      <input type="color" value={hex} onChange={(e) => onChange(e.target.value)} />
      <TextField value={value} onCommit={onChange} />
    </span>
  );
}

export function Toggle({ value, onChange, label, testId }: { value: boolean; onChange: (v: boolean) => void; label?: string; testId?: string }) {
  return (
    <button type="button" role="switch" className={`toggle ${value ? 'on' : ''}`} data-testid={testId} onClick={() => onChange(!value)} aria-checked={value}>
      <span className="knob" />{label && <span>{label}</span>}
    </button>
  );
}

export function KeyframeButton({ active, has, onClick }: { active: boolean; has: boolean; onClick: () => void }) {
  const s = useStrings();
  return (
    <button type="button" className={`kf-btn ${active ? 'active' : has ? 'has' : ''}`} onClick={onClick} aria-pressed={active}
      title={active ? s.fields.removeKeyframe : s.fields.addKeyframe} aria-label={active ? s.fields.removeKeyframe : s.fields.addKeyframe}>
      <Icon name="diamond" size={12} />
    </button>
  );
}
