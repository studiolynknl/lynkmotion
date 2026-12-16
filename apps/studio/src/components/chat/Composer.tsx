import type { KeyboardEvent, ReactNode, Ref } from 'react';
import { Icon } from '../Icon.tsx';
import './chat.css';

/**
 * Where she writes to the assistant: a text field and one send button, used on "Wat wil je maken?"
 * (R3-02) and in the chat (R3-03, R3-05A). Enter sends, Shift+Enter starts a new line; Enter that
 * confirms a word in an input method (Japanese, Chinese, accents on some keyboards) does neither.
 *
 * The send button is the screen's primary action (lime) where nothing else is, and white where another
 * action is (in the editor, Exporteren). It is off while the field is empty or a message is on its way.
 */
export function Composer({
  value, onChange, onSend, label, placeholder, sendLabel, sending = false, disabled = false, tone = 'primary',
  note, rows = 3, inputRef, testId,
}: {
  value: string;
  onChange(value: string): void;
  onSend(): void;
  /** The field's accessible name ("Bericht aan Claude"). */
  label: string;
  placeholder: string;
  sendLabel: string;
  /** A message is on its way: the field stays editable, sending waits. */
  sending?: boolean;
  disabled?: boolean;
  tone?: 'primary' | 'white';
  /** A quiet line left of the send button (a status or why sending failed). */
  note?: ReactNode;
  rows?: number;
  inputRef?: Ref<HTMLTextAreaElement>;
  testId?: string;
}) {
  const canSend = !!value.trim() && !sending && !disabled;
  const onKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key !== 'Enter' || e.shiftKey) return;
    // an input method is still composing: this Enter picks a word, it does not send
    if (e.nativeEvent.isComposing || e.keyCode === 229) return;
    e.preventDefault();
    if (canSend) onSend();
  };
  return (
    <div className={`composer ${disabled ? 'is-disabled' : ''}`} data-testid={testId}>
      <textarea
        ref={inputRef} className="composer-input t-body" rows={rows} value={value} placeholder={placeholder} aria-label={label}
        disabled={disabled} onChange={(e) => onChange(e.target.value)} onKeyDown={onKeyDown}
      />
      <div className="composer-foot">
        <div className="composer-note t-caption">{note}</div>
        <button
          type="button" className={`btn composer-send ${tone === 'primary' ? 'primary' : 'is-white'}`}
          onClick={onSend} disabled={!canSend} aria-busy={sending || undefined}
        >
          <Icon name="send" size={18} />{sendLabel}
        </button>
      </div>
    </div>
  );
}
