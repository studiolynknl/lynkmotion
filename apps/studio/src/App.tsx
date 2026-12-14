import { useEffect } from 'react';
import { Header } from './components/Header.tsx';
import { ExportDialog } from './components/ExportDialog.tsx';
import { Icon } from './components/Icon.tsx';
import { Inspector } from './components/Inspector.tsx';
import { LeftPanel } from './components/LeftPanel.tsx';
import { Timeline } from './components/Timeline.tsx';
import { TranscriptPanel } from './components/TranscriptPanel.tsx';
import { Viewer } from './components/Viewer.tsx';
import { installShortcuts } from './lib/shortcuts.ts';
import { startSync, useStudio } from './lib/store.ts';
import { strings } from './strings.ts';

function ErrorToast() {
  const error = useStudio((s) => s.error);
  useEffect(() => {
    if (!error) return;
    const t = setTimeout(() => useStudio.setState({ error: null }), 8000);
    return () => clearTimeout(t);
  }, [error]);
  if (!error) return null;
  return (
    <div className="toast error" role="alert" data-testid="error-toast">
      <div><strong>{'code' in error && error.code ? `${strings.errors.op}: ${error.code}` : strings.errors.op}</strong></div>
      <div>{error.message}</div>
      {'hint' in error && error.hint && <div className="hint">{error.hint}</div>}
      <button className="icon-btn" onClick={() => useStudio.setState({ error: null })} aria-label={strings.common.dismiss}><Icon name="close" size={14} /></button>
    </div>
  );
}

function RightPanel() {
  const tab = useStudio((s) => s.rightTab);
  return (
    <aside className="right">
      <nav className="tabs">
        {(['inspector', 'transcript'] as const).map((t) => (
          <button key={t} className={`tab ${tab === t ? 'on' : ''}`} onClick={() => useStudio.setState({ rightTab: t })} data-testid={`tab-${t}`}>{strings.tabs[t]}</button>
        ))}
      </nav>
      <div className="panel-scroll">{tab === 'inspector' ? <Inspector /> : <TranscriptPanel />}</div>
    </aside>
  );
}

export function App() {
  const loaded = useStudio((s) => s.loaded);
  const connected = useStudio((s) => s.connected);
  const exportOpen = useStudio((s) => s.exportOpen);
  useEffect(() => startSync(), []);
  useEffect(() => installShortcuts(), []);
  if (!loaded) return <div className="splash"><span className="logo">LM</span><span>{strings.connecting}</span></div>;
  return (
    <div className="app">
      <Header />
      <div className="workspace">
        <LeftPanel />
        <Viewer />
        <RightPanel />
      </div>
      <Timeline />
      {!connected && <div className="toast">{strings.disconnected}</div>}
      <ErrorToast />
      {exportOpen && <ExportDialog />}
    </div>
  );
}
