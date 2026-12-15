/**
 * The desktop app's bridge (apps/desktop/src/bridge.ts), when the studio runs inside it. In a plain
 * browser there is none and every call here reports that, so nothing depends on Electron.
 */
interface DesktopBridge {
  info?: () => Promise<{ version: string } | null>;
  showItemInFolder?: (path: string) => Promise<boolean>;
  getAutoUpdate?: () => Promise<boolean | null>;
  setAutoUpdate?: (on: boolean) => Promise<boolean | null>;
  onOpenConnect?: (cb: () => void) => () => void;
}

function bridge(): DesktopBridge | null {
  return (window as unknown as { lynkDesktop?: DesktopBridge }).lynkDesktop ?? null;
}

export const desktop = {
  /** Show a file in Explorer or Finder; false in a browser. */
  canShowInFolder: () => typeof bridge()?.showItemInFolder === 'function',
  showItemInFolder: (path: string) => bridge()?.showItemInFolder?.(path) ?? Promise.resolve(false),
  /** Automatic updates exist only in the desktop app. */
  hasAutoUpdate: () => typeof bridge()?.getAutoUpdate === 'function',
  getAutoUpdate: () => bridge()?.getAutoUpdate?.() ?? Promise.resolve(null),
  setAutoUpdate: (on: boolean) => bridge()?.setAutoUpdate?.(on) ?? Promise.resolve(null),
  /** The app's version, when running inside the desktop app. */
  version: async () => (await bridge()?.info?.())?.version ?? null,
  /** Help › Connect in the desktop app's menu. */
  onOpenConnect: (cb: () => void) => bridge()?.onOpenConnect?.(cb) ?? (() => {}),
};
