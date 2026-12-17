import { appName, appUrl } from '../../lib/aiApps.ts';
import type { ClientPresence } from '../../lib/api.ts';
import { useStrings } from '../../strings/index.ts';
import { Icon } from '../Icon.tsx';

/**
 * "Verbonden met ChatGPT" and the button that opens that app. Until the desktop app can open the installed
 * app itself, the button is a link to the AI's website (new window); an app we cannot name has none.
 */
export function ConnectedHeader({ apps, compact = false }: { apps: ClientPresence[]; compact?: boolean }) {
  const s = useStrings();
  const names = [...new Set(apps.map(appName))].join(', ');
  const target = apps.find((a) => appUrl(a.app));
  return (
    <div className={`chat-connected ${compact ? 'is-compact' : ''}`} data-testid="chat-connected">
      <p className="chat-connected-text t-body-sm"><span className="chat-dot" aria-hidden />{s.chat.ai.connectedTo(names)}</p>
      {target && (
        <a className="btn small" href={appUrl(target.app)!} target="_blank" rel="noopener" data-testid="chat-open-app">
          <Icon name="export" size={16} />{s.chat.ai.open(appName(target))}
        </a>
      )}
    </div>
  );
}
