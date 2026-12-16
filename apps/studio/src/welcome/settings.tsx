/**
 * Instellingen on the desktop app's start screen (R3-01): the studio's own SettingsDialog and
 * ConnectDialog, bundled for welcome.html by apps/desktop/scripts/bundle.mjs. The start screen has no
 * studio server: the dialogs talk to main through the bridge (window.lynkDesktop), as the studio does
 * in the app. The page's settings button (#settings-open) opens it; when it closes, the page is told
 * (`lynk:settings-closed`), so it can show its copy again in the language she may have chosen.
 */
// first: the page's language, before the string tables below set their own
import { pageLang } from './page-lang.ts';
import { useEffect, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { ConnectDialog } from '../components/ConnectDialog.tsx';
import { SettingsDialog } from '../components/SettingsDialog.tsx';
import { desktop } from '../lib/desktop.ts';
import { useReducedMotion } from '../lib/motion.ts';
import { loadSavedPrefs } from '../lib/savedPrefs.ts';
import { restoreLang } from '../strings/index.ts';

type Open = 'settings' | 'connect' | null;

let show: (d: Open) => void = () => {};

function WelcomeDialogs() {
  const [open, setOpen] = useState<Open>(null);
  const reducedMotion = useReducedMotion();
  useEffect(() => { show = setOpen; }, []);
  const close = () => {
    setOpen(null);
    window.dispatchEvent(new CustomEvent('lynk:settings-closed'));
  };
  return (
    <div style={{ display: 'contents' }} data-reduced-motion={reducedMotion || undefined}>
      {open === 'settings' && <SettingsDialog initialTab="assistant" onClose={close} onConnect={() => setOpen('connect')} />}
      {open === 'connect' && <ConnectDialog onClose={close} connected={null} loadConfig={desktop.agentConfig} />}
    </div>
  );
}

// the string tables have set the page's language from their storage; the page's own (main's) stays
if (document.documentElement.lang !== pageLang) document.documentElement.lang = pageLang;

const root = document.createElement('div');
root.id = 'settings-root';
// no box of its own: the page's grid keeps its two rows; the dialog is fixed over everything
root.style.display = 'contents';
document.body.append(root);
createRoot(root).render(<WelcomeDialogs />);

document.getElementById('settings-open')?.addEventListener('click', () => {
  void (async () => {
    // the start screen speaks the language main chose (the saved one, else the system's)
    await loadSavedPrefs();
    const lang = document.documentElement.lang;
    if (lang === 'nl' || lang === 'en') restoreLang(lang);
    show('settings');
  })();
});
