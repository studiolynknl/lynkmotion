import { afterEach, describe, expect, it } from 'vitest';
import { getMotionPreference, setMotionPreference } from '../src/lib/motion.ts';
import { getSafeZones, setSafeZones } from '../src/lib/prefs.ts';
import { loadSavedPrefs } from '../src/lib/savedPrefs.ts';
import { getLang, setLang } from '../src/strings/index.ts';

const g = globalThis as unknown as { lynkDesktop?: unknown };

afterEach(() => {
  delete g.lynkDesktop;
  setLang('nl');
  setMotionPreference('system');
  setSafeZones(true);
});

describe('preferences in the desktop app', () => {
  it('come from the app on load and go back to it when she changes one', async () => {
    const saved: unknown[] = [];
    g.lynkDesktop = { getPrefs: async () => ({ lang: 'en', motion: 'on', safeZones: false }), setPrefs: async (p: unknown) => { saved.push(p); return p; } };
    await loadSavedPrefs();
    expect([getLang(), getMotionPreference(), getSafeZones()]).toEqual(['en', 'on', false]);
    // loading them does not write them back
    expect(saved).toEqual([]);
    setLang('nl');
    setMotionPreference('off');
    setSafeZones(true);
    expect(saved).toEqual([{ lang: 'nl' }, { motion: 'off' }, { safeZones: true }]);
  });

  it('keep what is set when the app has nothing saved, or answers with junk', async () => {
    g.lynkDesktop = { getPrefs: async () => ({ lang: 'de', motion: 7 }), setPrefs: async () => null };
    await loadSavedPrefs();
    expect([getLang(), getMotionPreference(), getSafeZones()]).toEqual(['nl', 'system', true]);
  });

  it('in a plain browser there is no app: loading does nothing and setting still works', async () => {
    await loadSavedPrefs();
    setLang('en');
    expect(getLang()).toBe('en');
  });
});
