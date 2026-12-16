import './ui.css';

/** An on/off switch for settings: 48 by 28, on is a `text` track with an `accent-ink` knob. Never lime. */
export function Toggle({ checked, onChange, label, testId }: { checked: boolean; onChange(on: boolean): void; label: string; testId?: string }) {
  return (
    <button type="button" role="switch" aria-checked={checked} aria-label={label} className="ui-toggle" data-testid={testId} onClick={() => onChange(!checked)}>
      <span className="ui-toggle-knob" aria-hidden />
    </button>
  );
}
