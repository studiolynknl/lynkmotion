import { useEffect, useId, useLayoutEffect, useRef, type KeyboardEvent, type ReactNode } from 'react';
import { useStrings } from '../../strings/index.ts';
import { Icon } from '../Icon.tsx';
import './ui.css';

const FOCUSABLE = 'button:not([disabled]), [href], input:not([disabled]):not([type=hidden]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';

function focusables(root: HTMLElement): HTMLElement[] {
  return [...root.querySelectorAll<HTMLElement>(FOCUSABLE)].filter((el) => el.tabIndex >= 0 && !el.hidden && el.getClientRects().length > 0);
}

/**
 * A modal over the editor (export, Claude koppelen, Instellingen): scrim, a solid panel with a title,
 * a subtitle, a close button, the content and the actions (secondary first, then the one primary).
 * Focus moves in on open (an element marked `data-autofocus`, else the first control in the content,
 * else the primary action), Tab stays inside, Escape and the scrim close it, and focus goes back to
 * whatever had it before.
 */
export function Dialog({ title, subtitle, onClose, actions, width = 640, children, testId }: {
  title: string; subtitle?: string; onClose(): void; actions: ReactNode; width?: 600 | 640; children: ReactNode; testId?: string;
}) {
  const s = useStrings();
  const id = useId();
  const panel = useRef<HTMLDivElement>(null);
  const close = useRef(onClose);
  close.current = onClose;
  const leaving = useRef(false);

  useLayoutEffect(() => {
    const opener = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const root = panel.current;
    if (root) {
      const first = root.querySelector<HTMLElement>('[data-autofocus]')
        ?? focusables(root.querySelector('.ui-dialog-body') ?? root)[0]
        ?? focusables(root.querySelector('.ui-dialog-actions') ?? root).find((el) => el.classList.contains('primary'))
        ?? focusables(root)[0];
      (first ?? root).focus();
    }
    return () => {
      leaving.current = true;
      if (opener?.isConnected) opener.focus();
    };
  }, []);

  // Focus that lands outside (a click on the page behind, a control that disappeared) comes back in.
  useEffect(() => {
    const onFocus = (e: FocusEvent) => {
      const root = panel.current;
      if (leaving.current || !root?.isConnected) return;
      if (e.target instanceof Node && !root.contains(e.target)) (focusables(root)[0] ?? root).focus();
    };
    // Focus lost to the page (the focused control went away): Escape still closes, Tab comes back in.
    const onKey = (e: globalThis.KeyboardEvent) => {
      const root = panel.current;
      if (leaving.current || !root?.isConnected || (e.target instanceof Node && root.contains(e.target))) return;
      if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); close.current(); }
      else if (e.key === 'Tab') { e.preventDefault(); (focusables(root)[0] ?? root).focus(); }
    };
    document.addEventListener('focusin', onFocus);
    document.addEventListener('keydown', onKey, true);
    return () => {
      document.removeEventListener('focusin', onFocus);
      document.removeEventListener('keydown', onKey, true);
    };
  }, []);

  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    // Keys inside the dialog never reach the editor's shortcuts.
    e.stopPropagation();
    if (e.key === 'Escape') { e.preventDefault(); close.current(); return; }
    if (e.key !== 'Tab' || !panel.current) return;
    const list = focusables(panel.current);
    if (!list.length) { e.preventDefault(); return; }
    const i = list.indexOf(document.activeElement as HTMLElement);
    if (e.shiftKey && i <= 0) { e.preventDefault(); list[list.length - 1].focus(); }
    else if (!e.shiftKey && i === list.length - 1) { e.preventDefault(); list[0].focus(); }
  };

  return (
    <div className="ui-scrim" onMouseDown={(e) => { if (e.target === e.currentTarget) close.current(); }}>
      <div
        ref={panel} className="ui-dialog" style={{ width }} role="dialog" aria-modal="true" aria-labelledby={`${id}-title`}
        aria-describedby={subtitle ? `${id}-sub` : undefined} tabIndex={-1} onKeyDown={onKeyDown} data-testid={testId}
      >
        <header className="ui-dialog-head">
          <div className="ui-dialog-titles">
            <h2 id={`${id}-title`} className="t-title">{title}</h2>
            {subtitle && <p id={`${id}-sub`} className="t-body ui-dialog-sub">{subtitle}</p>}
          </div>
          <button type="button" className="ui-dialog-close" onClick={() => close.current()} aria-label={s.common.close} title={s.common.close}><Icon name="close" size={20} /></button>
        </header>
        <div className="ui-dialog-body">{children}</div>
        <footer className="ui-dialog-actions">{actions}</footer>
      </div>
    </div>
  );
}

/** An overline section title inside a dialog. */
export function DialogSection({ title, id, children }: { title: string; id?: string; children: ReactNode }) {
  return (
    <section className="ui-dialog-section">
      <h3 className="t-overline ui-dialog-overline" id={id}>{title}</h3>
      {children}
    </section>
  );
}
