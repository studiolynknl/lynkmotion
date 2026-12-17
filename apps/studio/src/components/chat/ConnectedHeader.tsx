import { appName, appUrl } from '../../lib/aiApps.ts';
import type { ClientPresence } from '../../lib/api.ts';
import { desktop } from '../../lib/desktop.ts';
import { useStrings } from '../../strings/index.ts';
import { Icon } from '../Icon.tsx';

/**
 * "Verbonden met ChatGPT" and the button that opens that app: the installed app in the desktop app, a link to
 * the AI's website (new window) in a browser; an app we cannot name has none.
 */
export function ConnectedHeader({ apps, compact = false }: { apps: ClientPresence[]; compact?: boolean }) {
  const s = useStrings();
  const names = [...new Set(apps.map(appName))].join(', ');
  const target = apps.find((a) => appUrl(a.app));
  return (
    <div className={`chat-connected ${compact ? 'is-compact' : ''}`} data-testid="chat-connected">
      <p className="chat-connected-text t-body-sm"><span className="chat-dot" aria-hidden />{s.chat.ai.connectedTo(names)}</p>
      {target && (desktop.canOpenAiApp() && (target.app === 'claude' || target.app === 'chatgpt') ? (
        <button type="button" className="btn small" onClick={() => void desktop.openAiApp(target.app as 'claude' | 'chatgpt')} data-testid="chat-open-app">
          <Icon name="export" size={16} />{s.chat.ai.open(appName(target))}
        </button>
      ) : (
        <a className="btn small" href={appUrl(target.app)!} target="_blank" rel="noopener" data-testid="chat-open-app">
          <Icon name="export" size={16} />{s.chat.ai.open(appName(target))}
        </a>
      ))}
    </div>
  );
}
