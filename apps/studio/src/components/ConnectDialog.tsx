import { useEffect, useId, useRef, useState } from 'react';
import type { AgentConfig } from '../lib/api.ts';
import { useStrings } from '../strings/index.ts';
import { Icon } from './Icon.tsx';
import { Dialog } from './ui/Dialog.tsx';
import { TabPanel, Tabs } from './ui/Tabs.tsx';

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

type Tab = 'claude' | 'chatgpt';

/**
 * Screen 10, "AI-app koppelen": a tab per app. Claude: three steps and a button that copies the MCP
 * config. ChatGPT: it has no JSON to paste, so the same launch shows as three fields to copy into its
 * MCP server form. Each tab ends in a status line that turns to connected once that app has said hello
 * over MCP (`connected`, from the studio's connected AI apps). The config comes from `loadConfig` (the
 * studio server, or the desktop app on its start screen); `connected` null leaves the status lines out
 * (the start screen has no project to watch).
 */
export function ConnectDialog({ onClose: close, connected, loadConfig }: {
  onClose(): void; connected: Record<Tab, boolean> | null; loadConfig(): Promise<AgentConfig | null>;
}) {
  const s = useStrings(); const C = s.connect;
  const [agent, setAgent] = useState<AgentConfig | null>(null);
  const [tab, setTab] = useState<Tab>('claude');
  const tabs = useId();
  const [copied, setCopied] = useState<'yes' | 'failed' | null>(null);
  const area = useRef<HTMLTextAreaElement>(null);
  const config = agent ? JSON.stringify(agent.config, null, 2) : '';

  useEffect(() => {
    let live = true;
    loadConfig().then((c) => { if (live && c) setAgent(c); }, () => undefined);
    return () => { live = false; };
  }, [loadConfig]);
  useEffect(() => {
    // "Gekopieerd" for about two seconds; after a failure the text stays out to copy by hand
    if (copied !== 'yes') return;
    const t = setTimeout(() => setCopied(null), 2000);
    return () => clearTimeout(t);
  }, [copied]);

  const copy = async () => {
    const c = agent ?? await loadConfig();
    if (c && !agent) setAgent(c);
    setCopied((await copyText(JSON.stringify(c?.config ?? {}, null, 2), area.current)) ? 'yes' : 'failed');
  };
  const status = (app: Tab, name: string) => connected !== null && (
    <div className={`ui-dialog-info ui-status t-body-sm ${connected[app] ? 'is-on' : ''}`} role="status" data-testid={`connect-status-${app}`}>
      <span className="ui-status-dot" aria-hidden />{connected[app] ? C.connected(name) : C.notConnected(name)}
    </div>
  );
  const chatgpt = agent?.chatgpt;

  return (
    <Dialog
      title={C.title} subtitle={C.subtitle} onClose={close} width={600} testId="connect-dialog"
      actions={<button type="button" className="btn primary" onClick={close}>{C.done}</button>}
    >
      <Tabs<Tab>
        label={C.tabs} idBase={tabs} value={tab} onChange={setTab} testId="connect-tabs"
        options={[{ value: 'claude', label: 'Claude', testId: 'connect-tab-claude' }, { value: 'chatgpt', label: 'ChatGPT', testId: 'connect-tab-chatgpt' }]}
      />
      <TabPanel idBase={tabs} value="claude" selected={tab === 'claude'}>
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
        {status('claude', 'Claude')}
      </TabPanel>
      <TabPanel idBase={tabs} value="chatgpt" selected={tab === 'chatgpt'}>
        <ol className="ui-steps">
          <li>
            <span className="ui-step-n" aria-hidden>1</span>
            <div className="ui-step-text"><span className="ui-step-title">{C.chatgptStep1}</span></div>
          </li>
          <li>
            <span className="ui-step-n" aria-hidden>2</span>
            <div className="ui-step-text ui-step-fields">
              <span className="ui-step-title">{C.chatgptStep2}</span>
              <CopyField id="command" label={C.fields.command} value={chatgpt?.command ?? ''} />
              <CopyField id="args" label={C.fields.args} value={chatgpt?.args.join('\n') ?? ''} />
              <CopyField id="env" label={C.fields.env} value={Object.entries(chatgpt?.env ?? {}).map(([k, v]) => `${k}=${v}`).join('\n')} empty={C.fieldEmpty} />
            </div>
          </li>
          <li>
            <span className="ui-step-n" aria-hidden>3</span>
            <div className="ui-step-text"><span className="ui-step-title">{C.chatgptStep3}</span></div>
          </li>
        </ol>
        {status('chatgpt', 'ChatGPT')}
      </TabPanel>
    </Dialog>
  );
}

/** A read-only field with its own copy button; the text is selectable, so a failed copy can be done by hand. */
function CopyField({ id, label, value, empty }: { id: string; label: string; value: string; empty?: string }) {
  const s = useStrings(); const C = s.connect;
  const [done, setDone] = useState(false);
  const area = useRef<HTMLTextAreaElement>(null);
  useEffect(() => {
    if (!done) return;
    const t = setTimeout(() => setDone(false), 2000);
    return () => clearTimeout(t);
  }, [done]);
  const field = `connect-field-${id}`;
  return (
    <div className="ui-copy-field">
      <label className="t-label ui-copy-label" htmlFor={field}>{label}</label>
      <div className="ui-copy-row">
        <textarea
          ref={area} id={field} className="ui-copy-text" value={value} placeholder={empty} readOnly rows={Math.max(1, value.split('\n').length)}
          data-testid={field}
        />
        <button
          type="button" className="btn small" disabled={!value} data-testid={`connect-copy-${id}`} aria-label={`${C.copy}: ${label}`}
          onClick={async () => setDone(await copyText(value, area.current))}
        >
          <Icon name={done ? 'check' : 'copy'} size={18} />{done ? C.copied : C.copyField}
        </button>
      </div>
    </div>
  );
}
