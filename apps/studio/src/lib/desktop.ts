/**
 * The desktop app's bridge (apps/desktop/src/bridge.ts), when the studio runs inside it. In a plain
 * browser there is none and every call here reports that, so nothing depends on Electron.
 */
import { t } from '../strings/index.ts';
import type { AgentConfig } from './api.ts';

interface DesktopBridge {
  importFiles?: (files: File[]) => Promise<{ ok: true } | { ok: false; error?: string; noPath?: true }>;
  info?: () => Promise<{ version: string } | null>;
  showItemInFolder?: (path: string) => Promise<boolean>;
  getAutoUpdate?: () => Promise<boolean | null>;
  setAutoUpdate?: (on: boolean) => Promise<boolean | null>;
  getCompatibleDisplay?: () => Promise<CompatibleDisplay | null>;
  setCompatibleDisplay?: (on: boolean) => Promise<CompatibleDisplay | null>;
  relaunch?: () => Promise<boolean>;
  openAiApp?: (app: 'claude' | 'chatgpt') => Promise<'app' | 'web' | null>;
  onOpenConnect?: (cb: () => void) => () => void;
  getPrefs?: () => Promise<unknown>;
  setPrefs?: (prefs: Record<string, unknown>) => Promise<unknown>;
  openKeyPage?: (provider: string) => Promise<boolean>;
  agentConfig?: () => Promise<AgentConfig | null>;
}

/** Compatibele weergave (the Windows app only): `on` as saved, `active` as the app started; a restart applies `on`. */
export interface CompatibleDisplay { on: boolean; active: boolean }

function bridge(): DesktopBridge | null {
  return (globalThis as unknown as { lynkDesktop?: DesktopBridge }).lynkDesktop ?? null;
}

export const desktop = {
  /**
   * Import files by their paths on this computer (the app only): no upload. Resolves false when the
   * files cannot be imported that way (a browser, or a file without a path), so the caller uploads them.
   */
  importFiles: async (files: File[]): Promise<boolean> => {
    const b = bridge();
    if (typeof b?.importFiles !== 'function') return false;
    const r = await b.importFiles(files);
    if (r.ok) return true;
    if (r.noPath) return false;
    throw new Error(r.error ?? t().errors.importFailed);
  },
  /** Show a file in Explorer or Finder; false in a browser. */
  canShowInFolder: () => typeof bridge()?.showItemInFolder === 'function',
  showItemInFolder: (path: string) => bridge()?.showItemInFolder?.(path) ?? Promise.resolve(false),
  /** Automatic updates exist only in the desktop app. */
  hasAutoUpdate: () => typeof bridge()?.getAutoUpdate === 'function',
  getAutoUpdate: () => bridge()?.getAutoUpdate?.() ?? Promise.resolve(null),
  setAutoUpdate: (on: boolean) => bridge()?.setAutoUpdate?.(on) ?? Promise.resolve(null),
  /** Compatibele weergave: null in a browser and on macOS (nothing to switch there). */
  getCompatibleDisplay: () => bridge()?.getCompatibleDisplay?.() ?? Promise.resolve(null),
  setCompatibleDisplay: (on: boolean) => bridge()?.setCompatibleDisplay?.(on) ?? Promise.resolve(null),
  /** "Nu herstarten": the app quits and starts again. */
  relaunch: () => bridge()?.relaunch?.() ?? Promise.resolve(false),
  /** Whether the app can open Claude/ChatGPT itself; in a browser the header links to their websites. */
  canOpenAiApp: () => typeof bridge()?.openAiApp === 'function',
  openAiApp: (app: 'claude' | 'chatgpt') => bridge()?.openAiApp?.(app) ?? Promise.resolve(null),
  /** The app's version, when running inside the desktop app. */
  version: async () => (await bridge()?.info?.())?.version ?? null,
  /** Help › Connect in the desktop app's menu. */
  onOpenConnect: (cb: () => void) => bridge()?.onOpenConnect?.(cb) ?? (() => {}),
  /** Instellingen saved by the app for every project (null in a browser, which keeps them in localStorage). */
  getPrefs: async (): Promise<unknown> => (typeof bridge()?.getPrefs === 'function' ? bridge()!.getPrefs!() : null),
  /**
   * "Waar vind ik mijn sleutel?": in the app, main opens the provider's key page in the system browser
   * (only that page). False in a browser, where the link opens it in a new tab itself.
   */
  openKeyPage: (provider: string): boolean => {
    const open = bridge()?.openKeyPage;
    if (typeof open !== 'function') return false;
    void open(provider).catch(() => undefined);
    return true;
  },
  /** The MCP config for another AI app, from the app (its welcome screen has no studio server); null in a browser. */
  agentConfig: async () => (typeof bridge()?.agentConfig === 'function' ? bridge()!.agentConfig!() : null),
  /** Save a changed setting in the app too; nothing in a browser. Never throws. */
  savePrefs: (prefs: Record<string, unknown>) => { void bridge()?.setPrefs?.(prefs)?.catch(() => undefined); },
};
