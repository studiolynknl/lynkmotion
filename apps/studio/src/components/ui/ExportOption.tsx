import type { KeyboardEvent } from 'react';
import { Icon } from '../Icon.tsx';
import './ui.css';

/**
 * A platform card in the export dialog's radio group: the name and a format line. Chosen: `fill-selected`,
 * a 1.5 px `text` outline and a `text` check badge, not lime. Platform names as plain text, no logos.
 */
export function ExportOption({ name, meta, checked, onSelect, onKeyDown, title, testId, autoFocus }: {
  name: string; meta: string; checked: boolean; onSelect(): void; onKeyDown?(e: KeyboardEvent): void; title?: string; testId?: string; autoFocus?: boolean;
}) {
  return (
    <button
      type="button" role="radio" aria-checked={checked} tabIndex={checked ? 0 : -1} className="ui-export-option" title={title}
      onClick={onSelect} onKeyDown={onKeyDown} data-testid={testId} data-autofocus={autoFocus && checked ? '' : undefined}
    >
      <span className="ui-export-option-name">{name}</span>
      <span className="ui-export-option-meta">{meta}</span>
      {checked && <span className="ui-export-option-check" aria-hidden><Icon name="check" size={14} /></span>}
    </button>
  );
}
