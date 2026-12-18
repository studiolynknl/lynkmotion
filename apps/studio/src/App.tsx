import { Fragment, useCallback, useEffect, useState, type CSSProperties } from 'react';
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
import { Viewer, type VideoFit } from './components/Viewer.tsx';
import { Handover } from './components/stage/Handover.tsx';
import { StartBackdrop, StartScreen } from './components/stage/StartScreen.tsx';
import { WorkingScreen } from './components/stage/WorkingScreen.tsx';
import { ChatPanel } from './components/chat/ChatPanel.tsx';
import { railLabel } from './lib/aiApps.ts';
import { useChatLayout } from './lib/chatLayout.ts';
import { api } from './lib/api.ts';
import { desktop } from './lib/desktop.ts';
import { useReducedMotion } from './lib/motion.ts';
import { installShortcuts } from './lib/shortcuts.ts';
import { blockStrayFileDrops } from './lib/strayDrops.ts';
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
      <div><strong>{'title' in error && error.title ? error.title : 'code' in error && error.code ? `${s.errors.op}: ${error.code}` : s.errors.op}</strong></div>
      <div>{error.message}</div>
      {'hint' in error && error.hint && <div className="hint">{error.hint}</div>}
      <button className="icon-btn" onClick={() => useStudio.setState({ error: null })} aria-label={s.common.dismiss}><Icon name="close" size={18} /></button>
    </div>
  );
}

/**
 * The inspector column: Eigenschappen and Gesproken tekst, as two tabs on one glass panel. It is as tall as
 * her video and level with it, centred next to it (R3-05A); longer content scrolls inside it.
 */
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

/**
 * Rail at the left with its flyout, the chat panel when it is open (R3-05A), the video stage, the inspector
 * column at the right. While the assistant works (the working stage draws its own chat) the chat's column
 * stays empty here, so her video is already where the editor will show it.
 */
function Workspace({ onCanvas }: { onCanvas: (c: HTMLCanvasElement | null) => void }) {
  const s = useStrings();
  const tool = useStudio((x) => x.railTool);
  const chatOpen = useStudio((x) => x.chatOpen);
  const working = useStudio((x) => x.stage === 'working');
  const provider = useStudio((x) => x.chatProvider);
  const apps = useStudio((x) => x.aiApps);
  const keyStatus = useStudio((x) => x.keyStatus);
  const railName = railLabel(keyStatus !== 'missing', provider, apps, s);
  const setChatOpen = useStudio((x) => x.setChatOpen);
  const aspect = useStudio((x) => (x.project ? x.project.settings.width / x.project.settings.height : 9 / 16));
  const layout = useChatLayout(aspect);
  const setTool = (t: typeof tool) => useStudio.setState({ railTool: t });
  const closeChat = () => {
    setChatOpen(false);
    // back to where she opens it again
    requestAnimationFrame(() => document.querySelector<HTMLElement>('[data-testid=rail-chat]')?.focus());
  };
  // the inspector is as tall as her video and level with it (round 3 section 3.6): the viewer reports where the video sits
  const [fit, setFit] = useState<VideoFit | null>(null);
  const onFit = useCallback((f: VideoFit | null) => setFit((prev) => (prev?.top === f?.top && prev?.height === f?.height ? prev : f)), []);
  const cls = ['workspace', chatOpen && 'has-chat', layout.narrow && 'chat-narrow', layout.floating && 'chat-floating', fit && 'video-fitted'].filter(Boolean).join(' ');
  const fitVars = fit ? ({ '--video-top': `${fit.top}px`, '--video-height': `${fit.height}px` } as CSSProperties) : undefined;
  return (
    <div className={cls} style={fitVars}>
      <div className="rail-column" data-panel="rail">
        <ToolRail
          active={tool} onChange={(t) => setTool(tool === t ? null : t)}
          chat={{ open: chatOpen, label: railName, onToggle: () => setChatOpen(!chatOpen) }}
        />
        {tool && <ToolFlyout tool={tool} onClose={() => setTool(null)} />}
      </div>
      {chatOpen && !working && <ChatPanel mode="editing" onClose={closeChat} />}
      {chatOpen && working && !layout.floating && <div className="chat-column" data-panel="chat" aria-hidden />}
      <Viewer onCanvas={onCanvas} onFit={onFit} />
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
  const aiApps = useStudio((s) => s.aiApps);
  const settingsReason = useStudio((s) => s.settingsReason);
  const [frame, setFrame] = useState<HTMLCanvasElement | null>(null);
  const reducedMotion = useReducedMotion();
  useEffect(() => startSync(), []);
  useEffect(() => installShortcuts(), []);
  // a file dropped outside the drop zones must not replace the studio with the file
  useEffect(() => blockStrayFileDrops(), []);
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
      {dialog === 'connect' && <ConnectDialog onClose={closeDialog} connected={{ claude: aiApps.some((a) => a.app === 'claude'), chatgpt: aiApps.some((a) => a.app === 'chatgpt') }} loadConfig={api.agentConfig} />}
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
