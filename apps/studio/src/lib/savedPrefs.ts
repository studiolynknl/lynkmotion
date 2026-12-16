/**
 * Instellingen in the desktop app. Each project opens on its own port, so localStorage starts empty
 * every time; the app keeps the settings in its settings.json and the studio loads them here before its
 * first render. In a plain browser there is no app and localStorage keeps them, as before.
 */
import { desktop } from './desktop.ts';
import { restoreMotionPreference } from './motion.ts';
import { restoreSafeZones } from './prefs.ts';
import { restoreLang } from '../strings/index.ts';

export async function loadSavedPrefs(): Promise<void> {
  let saved: unknown = null;
  try {
    saved = await desktop.getPrefs();
  } catch {
    return;
  }
  if (!saved || typeof saved !== 'object') return;
  const p = saved as Record<string, unknown>;
  if (p.lang === 'nl' || p.lang === 'en') restoreLang(p.lang);
  if (p.motion === 'system' || p.motion === 'on' || p.motion === 'off') restoreMotionPreference(p.motion);
  if (typeof p.safeZones === 'boolean') restoreSafeZones(p.safeZones);
}
