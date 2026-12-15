import { radioKey } from './radio.ts';
import './ui.css';

export interface SegmentOption<T extends string> { value: T; label: string; hint?: string; testId?: string }

/**
 * Mutually exclusive options in one track (Klein / Gebalanceerd / Hoog, Nederlands / English):
 * a radio group with arrow keys. The chosen option gets `fill-selected`; never lime. `tall` options
 * carry a hint under the label; `fill` stretches the options over the full width.
 */
export function SegmentedControl<T extends string>({ label, labelledBy, options, value, onChange, tall = false, fill = false, testId }: {
  label?: string; labelledBy?: string; options: SegmentOption<T>[]; value: T; onChange(v: T): void; tall?: boolean; fill?: boolean; testId?: string;
}) {
  return (
    <div
      role="radiogroup" aria-label={labelledBy ? undefined : label} aria-labelledby={labelledBy} data-testid={testId}
      className={`ui-seg ${tall ? 'ui-seg--tall' : ''} ${fill ? 'ui-seg--fill' : ''}`}
      style={{ gridTemplateColumns: `repeat(${options.length}, ${fill ? 'minmax(0, 1fr)' : 'auto'})` }}
    >
      {options.map((o, i) => {
        const on = o.value === value;
        return (
          <button
            key={o.value} type="button" role="radio" aria-checked={on} tabIndex={on ? 0 : -1} className="ui-seg-option" data-testid={o.testId}
            onClick={() => onChange(o.value)}
            onKeyDown={(e) => radioKey(e, i, options.length, (n) => onChange(options[n].value))}
          >
            <span className="ui-seg-label">{o.label}</span>
            {o.hint && <span className="ui-seg-hint">{o.hint}</span>}
          </button>
        );
      })}
    </div>
  );
}
