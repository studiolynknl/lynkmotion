import { Fragment, useEffect, useState } from 'react';
import { LynkMark } from './components/brand/LynkMark.tsx';
import { Backdrop } from './components/shell/Backdrop.tsx';
import { ToolRail } from './components/shell/ToolRail.tsx';
import { TopBar } from './components/shell/TopBar.tsx';
import { ConnectDialog } from './components/ConnectDialog.tsx';
import { ExportDialog } from './components/ExportDialog.tsx';
import { ExportNotice } from './components/ExportNotice.tsx';
import { Icon } from './components/Icon.tsx';
import { Inspector } from './components/Inspector.tsx';
import { ToolFlyout } from './components/LeftPanel.tsx';
import { Timeline } from './components/Timeline.tsx';
import { TranscriptPanel } from './components/TranscriptPanel.tsx';
import { SettingsDialog } from './components/SettingsDialog.tsx';
import { Viewer } from './components/Viewer.tsx';
import { Handover } from './components/stage/Handover.tsx';
import { StartBackdrop, StartScreen } from './components/stage/StartScreen.tsx';
import { WorkingScreen } from './components/stage/WorkingScreen.tsx';
import { api } from './lib/api.ts';
import { desktop } from './lib/desktop.ts';
import { useReducedMotion } from './lib/motion.ts';
import { installShortcuts } from './lib/shortcuts.ts';
import { startSync, useStudio } from './lib/store.ts';
import { useStrings } from './strings/index.ts';

const closeDialog = () => useStudio.setState({ dialog: null, settingsReason: null });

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
      <button className="icon-btn" onClick={() => useStudio.setState({ error: null })} aria-label={s.common.dismiss}><Icon name="close" size={18} /></button>
    </div>
  );
}

/** The inspector column: Eigenschappen and Gesproken tekst, as two tabs on one glass panel. */
function RightPanel() {
  const s = useStrings();
  const tab = useStudio((s) => s.rightTab);
  return (
    <aside className="inspector-column glass" aria-label={s.tabs[tab]} data-testid="inspector-column" data-panel="inspector">
      <div className="seg tabs" role="tablist">
        {(['inspector', 'transcript'] as const).map((t) => (
          <button key={t} type="button" role="tab" aria-selected={tab === t} className={tab === t ? 'on' : ''}
            onClick={() => useStudio.setState({ rightTab: t })} data-testid={`tab-${t}`}>{s.tabs[t]}</button>
        ))}
      </div>
      <div className="panel-scroll" role="tabpanel">{tab === 'inspector' ? <Inspector /> : <TranscriptPanel />}</div>
    </aside>
  );
}

/** Rail at the left with its flyout, the video stage, the inspector column at the right. */
function Workspace({ onCanvas }: { onCanvas: (c: HTMLCanvasElement | null) => void }) {
  const tool = useStudio((s) => s.railTool);
  const setTool = (t: typeof tool) => useStudio.setState({ railTool: t });
  return (
    <div className="workspace">
      <div className="rail-column" data-panel="rail">
        <ToolRail active={tool} onChange={(t) => setTool(tool === t ? null : t)} />
        {tool && <ToolFlyout tool={tool} onClose={() => setTool(null)} />}
      </div>
      <Viewer onCanvas={onCanvas} />
      <RightPanel />
    </div>
  );
}

/**
 * The studio by journey stage (lib/stage.ts). `waiting`: the empty project, "Wat wil je maken?" (R3-02). `working`,
 * `handover` and `editing` share one editor tree, so the Viewer and its preview engine stay one instance
 * and her video never reloads: while Claude works the editor's panels are hidden and the working screen
 * is drawn over it, the handover animates the panels in around the video, then she edits.
 */
export function App() {
  const s = useStrings();
  const loaded = useStudio((s) => s.loaded);
  const connected = useStudio((s) => s.connected);
  const exportOpen = useStudio((s) => s.exportOpen);
  const stage = useStudio((s) => s.stage);
  const dialog = useStudio((s) => s.dialog);
  const claudeSeen = useStudio((s) => s.claudeSeen);
  const settingsReason = useStudio((s) => s.settingsReason);
  const [frame, setFrame] = useState<HTMLCanvasElement | null>(null);
  const reducedMotion = useReducedMotion();
  useEffect(() => startSync(), []);
  useEffect(() => installShortcuts(), []);
  // Help › Connect in the desktop app opens the dialog here
  useEffect(() => desktop.onOpenConnect(() => useStudio.setState({ dialog: 'connect', exportOpen: false })), []);
  if (!loaded) return <div className="splash"><LynkMark size={40} breathing decorative /><span>{s.connecting}</span></div>;
  // keyed, so an open dialog stays mounted when the stage (and with it the tree around it) changes
  const toasts = (
    <Fragment key="overlays">
      {!connected && <div className="toast">{s.disconnected}</div>}
      <ErrorToast />
      {dialog === 'settings' && (
        <SettingsDialog
          onClose={closeDialog} onConnect={() => useStudio.setState({ dialog: 'connect', settingsReason: null })}
          initialTab={settingsReason ? 'assistant' : 'general'}
          reason={settingsReason ? s.settings.reason[settingsReason.kind](s.settings.providers[settingsReason.provider].name) : undefined}
        />
      )}
      {dialog === 'connect' && <ConnectDialog onClose={closeDialog} connected={claudeSeen} loadConfig={api.agentConfig} />}
    </Fragment>
  );
  if (stage === 'waiting') {
    return (
      <div className="app" data-stage={stage} data-reduced-motion={reducedMotion || undefined}>
        <StartBackdrop />
        <TopBar editorControls={false} />
        <StartScreen />
        {toasts}
      </div>
    );
  }
  const journey = stage === 'working' || stage === 'handover';
  return (
    <div className="app" data-stage={stage} data-reduced-motion={reducedMotion || undefined}>
      <Backdrop source={frame} />
      <TopBar />
      <Workspace onCanvas={setFrame} />
      <div className="timeline-dock" data-panel="timeline"><Timeline /></div>
      {journey && <WorkingScreen handover={stage === 'handover'} />}
      {stage === 'handover' && <Handover />}
      {toasts}
      {exportOpen && stage === 'editing' && !dialog && <ExportDialog frame={frame} />}
      {stage === 'editing' && <ExportNotice />}
    </div>
  );
}
