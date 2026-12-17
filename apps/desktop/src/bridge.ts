/**
 * The calls the app's pages may make into the main process. No Electron import here, so tests can
 * check the shape without Electron; no Node import either, since the sandboxed preload cannot load one.
 */
import type { AgentConfig } from './agent.ts';

/** The part of Electron's ipcRenderer the bridge needs. */
export interface RendererIpc {
  invoke(channel: string, ...args: unknown[]): Promise<unknown>;
  on(channel: string, listener: (...args: unknown[]) => void): unknown;
  removeListener(channel: string, listener: (...args: unknown[]) => void): unknown;
}

/** What `window.lynkDesktop` holds in the app's pages (see preload.ts). `pathForFile` is Electron's webUtils.getPathForFile. */
export function desktopBridge(ipc: RendererIpc, platform: string, pathForFile: (file: unknown) => string = () => '') {
  return {
    platform,
    /**
     * Import dropped (or chosen) files by their paths on this computer, so they are not uploaded. The
     * paths come from Electron for the File objects themselves; the page never sees or chooses one.
     * `noPath` when a file has none (the page made it): the studio uploads instead.
     */
    importFiles: async (files: unknown[]): Promise<{ ok: true } | { ok: false; error?: string; noPath?: true }> => {
      const paths = files.map((f) => {
        try {
          return pathForFile(f);
        } catch {
          return '';
        }
      });
      if (!paths.length || paths.some((p) => !p)) return { ok: false, noPath: true };
      return ipc.invoke('lynk:import', paths) as Promise<{ ok: true } | { ok: false; error?: string }>;
    },
    info: () => ipc.invoke('lynk:info'),
    newProject: () => ipc.invoke('lynk:new'),
    openProject: (dir?: string) => ipc.invoke('lynk:open', dir),
    forget: (dir: string) => ipc.invoke('lynk:forget', dir),
    welcome: () => ipc.invoke('lynk:welcome'),
    /** Show an exported file in Explorer or Finder (files inside the open project only). */
    showItemInFolder: (path: string) => ipc.invoke('lynk:show-item', path),
    getAutoUpdate: () => ipc.invoke('lynk:get-auto-update'),
    setAutoUpdate: (on: boolean) => ipc.invoke('lynk:set-auto-update', on),
    /**
     * Compatibele weergave (Windows only, null elsewhere): `on` as saved, `active` as the app started with
     * it. They differ until the app restarts.
     */
    getCompatibleDisplay: () => ipc.invoke('lynk:get-compatible-display'),
    setCompatibleDisplay: (on: boolean) => ipc.invoke('lynk:set-compatible-display', on),
    /** "Nu herstarten": the app closes the project, quits and starts again. */
    relaunch: () => ipc.invoke('lynk:relaunch'),
    /** "Open Claude/ChatGPT": the installed app, else the website; says which one opened (null: refused). */
    openAiApp: (app: 'claude' | 'chatgpt') => ipc.invoke('lynk:open-ai-app', app),
    /** The studio's settings (language, Rustige beweging, safe zones), the same for every project. */
    getPrefs: () => ipc.invoke('lynk:get-prefs'),
    setPrefs: (prefs: Record<string, unknown>) => ipc.invoke('lynk:set-prefs', prefs),
    /**
     * Settings › AI-assistent: main keeps the keys (safeStorage). Each call answers with the provider, the
     * status of its key and the key's hint (`sk-ant-…3f9a`), never the key; `{ ok: false, error }` when
     * nothing changed.
     */
    assistant: {
      get: (o?: { fresh?: boolean }) => ipc.invoke('lynk:assistant-get', { fresh: o?.fresh === true }),
      setKey: (provider: string, key: string) => ipc.invoke('lynk:assistant-set-key', { provider, key }),
      setProvider: (provider: string) => ipc.invoke('lynk:assistant-set-provider', { provider }),
    },
    /** "Waar vind ik mijn sleutel?": main opens that provider's key page in her browser; nothing else. */
    openKeyPage: (provider: string) => ipc.invoke('lynk:open-key-page', { provider }) as Promise<boolean>,
    /** The MCP config for another AI app ("Andere AI-app koppelen"), also on the start screen. */
    agentConfig: () => ipc.invoke('lynk:agent-config') as Promise<AgentConfig | null>,
    /** Help › Connect: the studio opens its own "Claude koppelen" dialog. Returns an unsubscribe. */
    onOpenConnect: (cb: () => void) => {
      const listener = () => cb();
      ipc.on('lynk:open-connect', listener);
      return () => { ipc.removeListener('lynk:open-connect', listener); };
    },
  };
}

/**
 * Test-only calls, exposed as `window.lynkDesktopTest` when the app runs with LYNK_DESKTOP_TEST=1
 * (main then also answers them). `loopDelay('start')` starts measuring the main process's event-loop
 * delay; `loopDelay('stop')` returns max, p99 and mean in milliseconds, and each hold-up of 40 ms or more.
 */
export function testBridge(ipc: RendererIpc) {
  return {
    loopDelay: (cmd: 'start' | 'stop') => ipc.invoke('lynk:test:loop-delay', cmd),
  };
}

/** The flag main passes to the page's preload when the app runs with LYNK_DESKTOP_TEST=1. */
export const TEST_FLAG = '--lynk-desktop-test';
