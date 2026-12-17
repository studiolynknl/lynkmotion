import { rowText, type ActivityRow as Row } from '../../lib/aiApps.ts';
import { useStrings } from '../../strings/index.ts';
import { Icon } from '../Icon.tsx';

/**
 * One thing a connected AI app did in the project ("3 bewerkingen toegepast"). A call that is still
 * running pulses quietly; a failed one says so in words, not only by its icon. `by` names the app when
 * rows sit between her own messages.
 */
export function ActivityRow({ row, by }: { row: Row; by?: string }) {
  const s = useStrings();
  const running = row.status === 'start';
  return (
    <p className={`activity-row t-body-sm ${running ? 'is-running' : ''} ${row.status === 'error' ? 'is-error' : ''}`} data-testid="activity-row" data-status={row.status}>
      <Icon name={row.status === 'error' ? 'alert' : running ? 'wand' : 'check'} size={16} />
      <span className="activity-text">{rowText(row, s)}</span>
      {by && <span className="activity-by t-label">{by}</span>}
    </p>
  );
}
