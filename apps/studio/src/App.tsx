import { useEffect } from 'react';
import { LynkMark } from './components/brand/LynkMark.tsx';
import { TopBar } from './components/shell/TopBar.tsx';
import { ExportDialog } from './components/ExportDialog.tsx';
import { Icon } from './components/Icon.tsx';
import { Inspector } from './components/Inspector.tsx';
import { LeftPanel } from './components/LeftPanel.tsx';
import { Timeline } from './components/Timeline.tsx';
import { TranscriptPanel } from './components/TranscriptPanel.tsx';
import { Viewer } from './components/Viewer.tsx';
import { installShortcuts } from './lib/shortcuts.ts';
import { startSync, useStudio } from './lib/store.ts';
import { useStrings } from './strings/index.ts';

function ErrorToast() {
  const s = useStrings();
  const error = useStudio((s) => s.error);
  useEffect(() => {
    if (!error) return;
    const t = setTimeout(() => useStudio.setState({ error: null }), 8000);
    return () => clearTimeout(t);
  }, [error]);
  if (!error) return null;
  return (
    <div className="toast error" role="alert" data-testid="error-toast">
      <div><strong>{'code' in error && error.code ? `${s.errors.op}: ${error.code}` : s.errors.op}</strong></div>
      <div>{error.message}</div>
      {'hint' in error && error.hint && <div className="hint">{error.hint}</div>}
      <button className="icon-btn" onClick={() => useStudio.setState({ error: null })} aria-label={s.common.dismiss}><Icon name="close" size={14} /></button>
    </div>
  );
}

function RightPanel() {
  const s = useStrings();
  const tab = useStudio((s) => s.rightTab);
  return (
    <aside className="right">
      <nav className="tabs">
        {(['inspector', 'transcript'] as const).map((t) => (
          <button key={t} className={`tab ${tab === t ? 'on' : ''}`} onClick={() => useStudio.setState({ rightTab: t })} data-testid={`tab-${t}`}>{s.tabs[t]}</button>
        ))}
      </nav>
      <div className="panel-scroll">{tab === 'inspector' ? <Inspector /> : <TranscriptPanel />}</div>
    </aside>
  );
}

export function App() {
  const s = useStrings();
  const loaded = useStudio((s) => s.loaded);
  const connected = useStudio((s) => s.connected);
  const exportOpen = useStudio((s) => s.exportOpen);
  useEffect(() => startSync(), []);
  useEffect(() => installShortcuts(), []);
  if (!loaded) return <div className="splash"><LynkMark size={40} breathing decorative /><span>{s.connecting}</span></div>;
  return (
    <div className="app">
      <TopBar />
      <div className="workspace">
        <LeftPanel />
        <Viewer />
        <RightPanel />
      </div>
      <Timeline />
      {!connected && <div className="toast">{s.disconnected}</div>}
      <ErrorToast />
      {exportOpen && <ExportDialog />}
    </div>
  );
}
