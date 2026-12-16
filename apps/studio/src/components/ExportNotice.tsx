import { useStudio } from '../lib/store.ts';
import { useStrings } from '../strings/index.ts';
import { Icon } from './Icon.tsx';

/**
 * An export that finished while its dialog was closed: a quiet notice (not a dialog, it takes no focus)
 * with Bekijken, which opens the result. Dismissing it forgets the job.
 */
export function ExportNotice() {
  const s = useStrings(); const E = s.export;
  const status = useStudio((x) => (x.exportJob && !x.exportOpen ? x.jobs[x.exportJob]?.status ?? null : null));
  if (status !== 'done' && status !== 'error') return null;
  return (
    <div className="toast export-notice" role="status" data-testid="export-notice">
      <span className="export-notice-text">{status === 'done' ? E.readyNotice : E.failedNotice}</span>
      <button type="button" className="btn small" onClick={() => useStudio.setState({ exportOpen: true })}>{E.view}</button>
      <button type="button" className="icon-btn" onClick={() => useStudio.setState({ exportJob: null })} aria-label={s.common.dismiss}><Icon name="close" size={18} /></button>
    </div>
  );
}
