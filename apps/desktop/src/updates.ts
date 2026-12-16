/** The part of electron-updater's autoUpdater that the app uses. */
export interface Updater {
  autoDownload: boolean;
  autoInstallOnAppQuit: boolean;
  checkForUpdates(): Promise<unknown>;
  on(event: 'update-available' | 'update-not-available' | 'update-downloaded', cb: (info: { version: string }) => void): unknown;
  on(event: 'error', cb: (e: Error) => void): unknown;
}

export type UpdateEvent =
  | { type: 'available'; version: string }
  /** A new version the user downloads themselves (this build cannot install updates). */
  | { type: 'download'; version: string }
  | { type: 'none'; manual: boolean }
  | { type: 'ready'; version: string }
  | { type: 'error'; message: string; manual: boolean };

/**
 * Automatic updates from GitHub Releases: check on start, download in the background, install when
 * the app quits. Development builds never check. Failures are reported, never thrown.
 * With `autoInstall: false` (a macOS build without a Developer ID, which Squirrel.Mac refuses to
 * update) a new version is only announced, for the user to download.
 * With `enabled()` returning false (auto-update switched off in Instellingen) there is no check on
 * start, and nothing is installed when the app quits (main calls `setEnabled` when she switches it).
 * Help › Check for updates still works, and the update she asked for that way is installed on quit.
 * An update downloaded before she switched it off: on Windows and Linux electron-updater reads
 * autoInstallOnAppQuit at quit, so it is not installed. On macOS electron-updater hands the file to
 * Squirrel.Mac the moment the download finishes (when autoInstallOnAppQuit is on then), and Squirrel.Mac
 * installs it when the app quits; nothing can take it back. `setEnabled(false)` then returns that
 * version as `installsOnQuit`, so main can tell her.
 */
export function startUpdates(opts: {
  updater: Updater;
  isPackaged: boolean;
  autoInstall?: boolean;
  notify: (e: UpdateEvent) => void;
  enabled?: () => boolean;
  platform?: NodeJS.Platform;
}) {
  const { updater, isPackaged, notify } = opts;
  const autoInstall = opts.autoInstall ?? true;
  // macOS: the version Squirrel.Mac has been given, which it installs at quit whatever the flag says
  const handsOffAtDownload = (opts.platform ?? process.platform) === 'darwin';
  let withSquirrel: string | null = null;
  let manual = false;
  let errorReported = false;
  const check = async (o: { manual?: boolean } = {}) => {
    if (!isPackaged) return;
    manual = !!o.manual;
    errorReported = false;
    // she asked for this one herself: it is installed on quit, also while automatic updates are off
    if (manual) updater.autoInstallOnAppQuit = autoInstall;
    try {
      await updater.checkForUpdates();
    } catch (e) {
      if (!errorReported) notify({ type: 'error', message: (e as Error).message, manual });
    }
  };
  if (isPackaged) {
    updater.autoDownload = autoInstall;
    // electron-updater reads this when the app quits: switched off, a downloaded update waits
    updater.autoInstallOnAppQuit = autoInstall && opts.enabled?.() !== false;
    updater.on('update-available', (info) => notify({ type: autoInstall ? 'available' : 'download', version: info.version }));
    updater.on('update-not-available', () => notify({ type: 'none', manual }));
    updater.on('update-downloaded', (info) => {
      // MacUpdater emits this and then reads autoInstallOnAppQuit in the same tick to decide the hand-off
      if (handsOffAtDownload && updater.autoInstallOnAppQuit) withSquirrel = info.version;
      notify({ type: 'ready', version: info.version });
    });
    updater.on('error', (e) => {
      errorReported = true;
      notify({ type: 'error', message: e.message, manual });
    });
    // switched off in Instellingen: no check on start; Help › Check for updates still works
    setImmediate(() => { if (opts.enabled?.() !== false) void check(); });
  }
  /**
   * Automatic updates switched on or off in Instellingen: an update already downloaded follows it at quit,
   * except on macOS once Squirrel.Mac has it: switched off, that version comes back as `installsOnQuit`.
   */
  const setEnabled = (on: boolean): { installsOnQuit?: string } => {
    if (!isPackaged) return {};
    updater.autoInstallOnAppQuit = autoInstall && on;
    return !on && withSquirrel ? { installsOnQuit: withSquirrel } : {};
  };
  return { check, setEnabled };
}

/**
 * electron-updater's autoUpdater. The package is CommonJS and defines autoUpdater as a getter, so
 * from an ES module it is found on the default export.
 */
export async function loadAutoUpdater(importer: () => Promise<unknown> = () => import('electron-updater')): Promise<Updater> {
  const mod = (await importer()) as { autoUpdater?: Updater; default?: { autoUpdater?: Updater } };
  const updater = mod.autoUpdater ?? mod.default?.autoUpdater;
  if (!updater) throw new Error('electron-updater did not provide autoUpdater');
  return updater;
}
