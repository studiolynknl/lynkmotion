import { create } from 'zustand';
import { desktop } from './desktop.ts';

const SAFE_KEY = 'lynk.safeZones';

function readSafeZones(): boolean {
  try { return globalThis.localStorage?.getItem(SAFE_KEY) !== 'false'; } catch { return true; }
}

/** "Veilige zones tonen": one setting for the viewer's toggle and Instellingen, kept between visits. */
const usePrefs = create<{ safeZones: boolean }>(() => ({ safeZones: readSafeZones() }));

export function useSafeZones(): boolean { return usePrefs((s) => s.safeZones); }
export function getSafeZones(): boolean { return usePrefs.getState().safeZones; }

/** Use the setting without saving it in the desktop app (loading what it saved). */
export function restoreSafeZones(on: boolean): void {
  try { globalThis.localStorage?.setItem(SAFE_KEY, String(on)); } catch { /* storage unavailable */ }
  usePrefs.setState({ safeZones: on });
}

export function setSafeZones(on: boolean): void {
  restoreSafeZones(on);
  desktop.savePrefs({ safeZones: on });
}
