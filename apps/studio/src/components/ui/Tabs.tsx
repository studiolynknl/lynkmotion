import { useRef, type KeyboardEvent, type ReactNode } from 'react';
import './ui.css';

export interface TabOption<T extends string> { value: T; label: string; testId?: string }

const tabId = (base: string, v: string) => `${base}-tab-${v}`;
const panelId = (base: string, v: string) => `${base}-panel-${v}`;

/**
 * Tabs as WAI-ARIA describes them: a `tablist` of `tab`s, each with `aria-selected` and `aria-controls`
 * pointing at its `tabpanel`. Only the chosen tab is in the Tab order (roving tabindex); Left and Right
 * move to the previous and next tab (wrapping), Home and End to the first and last, and a tab is chosen
 * as soon as it has focus. Looks like a SegmentedControl: `fill-selected` on the chosen tab, never lime.
 * `idBase` (from useId) ties the tabs to their panels; render the panels with TabPanel.
 */
export function Tabs<T extends string>({ label, idBase, options, value, onChange, testId }: {
  label: string; idBase: string; options: TabOption<T>[]; value: T; onChange(v: T): void; testId?: string;
}) {
  const list = useRef<HTMLDivElement>(null);
  const onKeyDown = (e: KeyboardEvent<HTMLButtonElement>, index: number) => {
    const n = options.length;
    let next: number | null = null;
    if (e.key === 'ArrowRight') next = (index + 1) % n;
    else if (e.key === 'ArrowLeft') next = (index - 1 + n) % n;
    else if (e.key === 'Home') next = 0;
    else if (e.key === 'End') next = n - 1;
    if (next === null) return;
    e.preventDefault();
    onChange(options[next].value);
    list.current?.querySelectorAll<HTMLElement>('[role=tab]')[next]?.focus();
  };
  return (
    <div ref={list} role="tablist" aria-label={label} className="ui-tabs" data-testid={testId}>
      {options.map((o, i) => {
        const on = o.value === value;
        return (
          <button
            key={o.value} type="button" role="tab" id={tabId(idBase, o.value)} aria-selected={on} aria-controls={panelId(idBase, o.value)}
            tabIndex={on ? 0 : -1} className="ui-tab" data-testid={o.testId}
            onClick={() => onChange(o.value)} onKeyDown={(e) => onKeyDown(e, i)}
          >
            {o.label}
          </button>
        );
      })}
    </div>
  );
}

/**
 * The panel of one tab, labelled by it. Every panel stays in the page so each tab's `aria-controls`
 * points at something; the ones not chosen are hidden. The panel takes focus itself (tabindex 0), as
 * the pattern asks when its first content is not a control.
 */
export function TabPanel({ idBase, value, selected, children, className, testId }: {
  idBase: string; value: string; selected: boolean; children: ReactNode; className?: string; testId?: string;
}) {
  return (
    <div
      role="tabpanel" id={panelId(idBase, value)} aria-labelledby={tabId(idBase, value)} hidden={!selected}
      tabIndex={0} className={`ui-tabpanel ${className ?? ''}`} data-testid={testId}
    >
      {children}
    </div>
  );
}
