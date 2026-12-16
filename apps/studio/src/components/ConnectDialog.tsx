import { useEffect, useRef, useState } from 'react';
import { useStrings } from '../strings/index.ts';
import { Icon } from './Icon.tsx';
import { Dialog } from './ui/Dialog.tsx';

/** Put text on the clipboard: the Clipboard API, else a selected textarea and the copy command. */
async function copyText(text: string, fallback: HTMLTextAreaElement | null): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    if (!fallback) return false;
    const active = document.activeElement as HTMLElement | null;
    fallback.focus();
    fallback.select();
    let ok = false;
    try { ok = document.execCommand('copy'); } catch { ok = false; }
    active?.focus();
    return ok;
  }
}

type AgentConfig = { config: Record<string, unknown> };

/**
 * Screen 10, "Claude koppelen": three steps, a button that copies the MCP config, and a status line
 * that turns to connected once an edit or a progress report has come in over MCP in this session.
 * The config comes from `loadConfig` (the studio server, or the desktop app on its start screen);
 * `connected` null leaves the status line out (the start screen has no project to watch).
 */
export function ConnectDialog({ onClose: close, connected, loadConfig }: {
  onClose(): void; connected: boolean | null; loadConfig(): Promise<AgentConfig | null>;
}) {
  const s = useStrings(); const C = s.connect;
  const [config, setConfig] = useState('');
  const [copied, setCopied] = useState<'yes' | 'failed' | null>(null);
  const area = useRef<HTMLTextAreaElement>(null);

  useEffect(() => {
    let live = true;
    loadConfig().then((c) => { if (live && c) setConfig(JSON.stringify(c.config, null, 2)); }, () => undefined);
    return () => { live = false; };
  }, [loadConfig]);
  useEffect(() => {
    // "Gekopieerd" for about two seconds; after a failure the text stays out to copy by hand
    if (copied !== 'yes') return;
    const t = setTimeout(() => setCopied(null), 2000);
    return () => clearTimeout(t);
  }, [copied]);

  const copy = async () => {
    const text = config || JSON.stringify((await loadConfig())?.config ?? {}, null, 2);
    if (!config) setConfig(text);
    setCopied((await copyText(text, area.current)) ? 'yes' : 'failed');
  };

  return (
    <Dialog
      title={C.title} subtitle={C.subtitle} onClose={close} width={600} testId="connect-dialog"
      actions={<button type="button" className="btn primary" onClick={close}>{C.done}</button>}
    >
      <ol className="ui-steps">
        <li>
          <span className="ui-step-n" aria-hidden>1</span>
          <div className="ui-step-text"><span className="ui-step-title">{C.step1}</span></div>
        </li>
        <li>
          <span className="ui-step-n" aria-hidden>2</span>
          <div className="ui-step-text">
            <span className="ui-step-title">{C.step2}</span>
            <button type="button" className="btn small" onClick={() => void copy()} data-testid="connect-copy">
              <Icon name={copied === 'yes' ? 'check' : 'copy'} size={18} />{copied === 'yes' ? C.copied : C.copy}
            </button>
            {copied === 'failed' && <span className="t-body-sm ui-export-warn" role="alert">{C.copyFailed}</span>}
          </div>
        </li>
        <li>
          <span className="ui-step-n" aria-hidden>3</span>
          <div className="ui-step-text">
            <span className="ui-step-title">{C.step3}</span>
            <span className="t-body-sm ui-export-dim">{C.example}</span>
          </div>
        </li>
      </ol>
      {/* The config itself, for the copy fallback: off screen, and shown to copy by hand when copying failed. */}
      <textarea
        ref={area} className={copied === 'failed' ? 'ui-config' : 'ui-offscreen'} value={config} readOnly
        tabIndex={copied === 'failed' ? 0 : -1} aria-hidden={copied === 'failed' ? undefined : true} aria-label={C.copy} data-testid="connect-config"
      />
      {connected !== null && (
        <div className={`ui-dialog-info ui-status t-body-sm ${connected ? 'is-on' : ''}`} role="status" data-testid="connect-status">
          <span className="ui-status-dot" aria-hidden />{connected ? C.connected : C.notConnected}
        </div>
      )}
    </Dialog>
  );
}
