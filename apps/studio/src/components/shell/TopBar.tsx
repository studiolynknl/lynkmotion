import type { CSSProperties, ReactNode } from 'react';
import { overallProgress } from '../../lib/exportPlan.ts';
import { desktopPlatform } from '../../lib/platform.ts';
import { useStudio } from '../../lib/store.ts';
import { useStrings } from '../../strings/index.ts';
import { LynkMark } from '../brand/LynkMark.tsx';
import { Wordmark } from '../brand/Wordmark.tsx';
import { Icon } from '../Icon.tsx';
import { StatusLine } from './StatusLine.tsx';
import './shell.css';

function UndoRedo() {
  const s = useStrings();
  const canUndo = useStudio((x) => x.canUndo);
  const canRedo = useStudio((x) => x.canRedo);
  const undo = useStudio((x) => x.undo);
  const redo = useStudio((x) => x.redo);
  const mac = desktopPlatform() === 'darwin' || /Mac/.test(navigator.platform);
  const undoTitle = `${s.common.undo} (${mac ? '⌘Z' : 'Ctrl+Z'})`;
  const redoTitle = `${s.common.redo} (${mac ? '⇧⌘Z' : 'Ctrl+Y'})`;
  return (
    <>
      <button className="topbar-icon-btn" onClick={() => void undo()} disabled={!canUndo} aria-label={undoTitle} title={undoTitle}><Icon name="undo" size={20} /></button>
      <button className="topbar-icon-btn" onClick={() => void redo()} disabled={!canRedo} aria-label={redoTitle} title={redoTitle}><Icon name="redo" size={20} /></button>
    </>
  );
}

/** Exporteren; while an export runs it shows its progress and reopens the export dialog. */
function ExportButton() {
  const s = useStrings();
  const pct = useStudio((x) => {
    const job = x.exportJob ? x.jobs[x.exportJob] : null;
    return job?.status === 'running' ? Math.round(overallProgress(job) * 100) : null;
  });
  return (
    <button
      type="button" className="topbar-export tabular" onClick={() => useStudio.setState({ exportOpen: true })} data-testid="export-open" data-panel="topbar"
      aria-label={pct === null ? undefined : s.export.runningLabel(pct)}
    >
      {pct === null ? s.common.export : s.export.running(pct)}
    </button>
  );
}

function DefaultRight({ editorControls }: { editorControls: boolean }) {
  const s = useStrings();
  const busy = useStudio((x) => x.busy);
  const set = useStudio((x) => x.set);
  return (
    <>
      {busy && <span className="topbar-busy"><span className="spinner" />{busy}</span>}
      <StatusLine />
      <button type="button" className="topbar-icon-btn" onClick={() => set({ dialog: 'settings' })} aria-label={s.common.settings} title={s.common.settings} data-testid="settings-open"><Icon name="settings" size={20} /></button>
      {editorControls && <ExportButton />}
    </>
  );
}

/**
 * The window chrome: logo and wordmark, project name, undo and redo, status, settings and Export.
 * Without `editorControls` (the waiting screen) there is no undo, redo or Export. Undo, redo and Export
 * carry `data-panel="topbar"`: hidden while Claude works, they come in with the handover.
 */
export function TopBar({ center, right, showProject = true, solid = false, editorControls = true }: { center?: ReactNode; right?: ReactNode; showProject?: boolean; solid?: boolean; editorControls?: boolean }) {
  const project = useStudio((x) => x.project);
  const platform = desktopPlatform();
  // room for the native window controls: Windows and Linux overlay on the right, macOS traffic lights on the left
  const style = {
    paddingRight: platform === 'win32' || platform === 'linux' ? 138 : undefined,
    paddingLeft: platform === 'darwin' ? 76 : undefined,
  } as CSSProperties;
  return (
    <header className={`topbar ${solid ? 'topbar--solid' : ''}`} style={style}>
      <div className="topbar-left">
        <LynkMark size={24} decorative />
        <Wordmark />
        {showProject && project && (
          <>
            <span className="topbar-sep" aria-hidden>/</span>
            <span className="topbar-project" data-testid="project-name">{project.name}</span>
          </>
        )}
      </div>
      <div className="topbar-center" data-panel={center === undefined && editorControls ? 'topbar' : undefined}>{center ?? (editorControls && <UndoRedo />)}</div>
      <div className="topbar-right">{right ?? <DefaultRight editorControls={editorControls} />}</div>
    </header>
  );
}
