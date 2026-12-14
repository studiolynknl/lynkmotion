import { useEffect, useState } from 'react';
import { useStudio } from '../lib/store.ts';
import { useStrings } from '../strings/index.ts';
import { Icon } from './Icon.tsx';

function ratio(w: number, h: number) {
  const g = (a: number, b: number): number => (b ? g(b, a % b) : a);
  const d = g(w, h);
  return `${w / d}:${h / d}`;
}

/** Shows edits that came from agents (MCP/CLI) so people see who changed what. */
function AgentActivity() {
  const s = useStrings();
  const activity = useStudio((s) => s.activity);
  const [now, setNow] = useState(Date.now());
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(t);
  }, []);
  const last = activity[0];
  if (!last) return null;
  const fresh = now - last.at < 4000;
  const ago = Math.max(1, Math.round((now - last.at) / 1000));
  return (
    <div className={`activity ${fresh ? 'fresh' : ''}`} title={activity.map((a) => s.activity.entry(a.source, a.kind, a.revision)).join('\n')} data-testid="activity">
      <Icon name="agent" size={14} />
      <span>{s.activity.by(last.source)}</span>
      <span className="mono dim">{ago < 60 ? `${ago}s` : `${Math.round(ago / 60)}m`}</span>
    </div>
  );
}

export function Header() {
  const s = useStrings();
  const project = useStudio((s) => s.project)!;
  const canUndo = useStudio((s) => s.canUndo);
  const canRedo = useStudio((s) => s.canRedo);
  const undo = useStudio((s) => s.undo);
  const redo = useStudio((s) => s.redo);
  const busy = useStudio((s) => s.busy);
  const set = useStudio((s) => s.set);
  const { width, height, fps } = project.settings;
  return (
    <header className="header">
      <div className="brand">
        <span className="logo" aria-hidden>LM</span>
        <span className="brand-name">{s.appName}</span>
        <span className="sep">/</span>
        <span className="project-name" data-testid="project-name">{project.name}</span>
      </div>
      <div className="header-mid">
        <button className="icon-btn" onClick={() => void undo()} disabled={!canUndo} title={`${s.undo} (⌘Z)`}><Icon name="undo" /></button>
        <button className="icon-btn" onClick={() => void redo()} disabled={!canRedo} title={`${s.redo} (⇧⌘Z)`}><Icon name="redo" /></button>
        <span className="format mono">{ratio(width, height)} · {width}×{height} · {fps} fps</span>
        {busy && <span className="busy"><span className="spinner" />{busy}</span>}
        <AgentActivity />
      </div>
      <button className="btn primary" onClick={() => set({ exportOpen: true })} data-testid="export-open">{s.exportButton}</button>
    </header>
  );
}
