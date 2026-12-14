/**
 * Lynk Motion desktop app (Electron main process). It runs the studio server for the open project
 * in-process and shows it in the window. The welcome screen opens or creates projects. Tools
 * bundled with the app (FFmpeg, Chromium, whisper.cpp) are found through LYNK_* variables set
 * before the engine loads.
 */
import { appendFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { app, BrowserWindow, clipboard, dialog, ipcMain, Menu, shell, type IpcMainInvokeEvent, type MenuItemConstructorOptions } from 'electron';
import { platformMenu } from './menu.ts';
import { applyToolEnv, lynkCommand, toolEnv } from './paths.ts';
import { addRecent, loadSettings, removeRecent } from './settings.ts';
import { loadAutoUpdater, startUpdates, type UpdateEvent, type Updater } from './updates.ts';
import type { StudioServer } from '../../cli/src/server.ts';

const HERE = import.meta.dirname;
const GITHUB = 'https://github.com/studiolynknl/lynkmotion';

if (process.env.LYNK_DESKTOP_USER_DATA) app.setPath('userData', process.env.LYNK_DESKTOP_USER_DATA);
const userData = app.getPath('userData');
// installed: the app's resources folder; development: tools fetched into apps/desktop/vendor, if any
const resources = app.isPackaged ? process.resourcesPath : resolve(HERE, '..', 'vendor');
applyToolEnv(process.env, toolEnv(resources, process.platform, userData));
if (!process.env.LYNK_STUDIO_DIST) {
  const dev = resolve(HERE, '..', '..', 'studio', 'dist');
  if (existsSync(join(dev, 'render.html'))) process.env.LYNK_STUDIO_DIST = dev;
}

/** Whether this build installs updates itself; the packaging script records it (false for an unsigned macOS build). */
function autoUpdates(): boolean {
  try {
    const pkg = JSON.parse(readFileSync(join(app.getAppPath(), 'package.json'), 'utf8')) as { lynk?: { autoUpdates?: boolean } };
    return pkg.lynk?.autoUpdates ?? true;
  } catch {
    return true;
  }
}

function log(message: string) {
  try {
    mkdirSync(join(userData, 'logs'), { recursive: true });
    appendFileSync(join(userData, 'logs', 'main.log'), `${new Date().toISOString()} ${message}\n`);
  } catch {
    // logging must never take the app down
  }
}

let win: BrowserWindow | null = null;
let server: StudioServer | null = null;
let busy = Promise.resolve();

const WELCOME = join(HERE, 'welcome.html');

/** Folder chosen by a test instead of a native dialog. */
const testPick = () => process.env.LYNK_DESKTOP_TEST_PICK || null;

function projectName(dir: string): string {
  try {
    const p = JSON.parse(readFileSync(join(dir, 'project.json'), 'utf8')) as { name?: unknown };
    if (typeof p.name === 'string' && p.name.trim()) return p.name;
  } catch {
    // fall back to the folder name
  }
  return basename(dir);
}

/** One project change at a time: a double click must not start two servers. */
function serially<T>(fn: () => Promise<T>): Promise<T> {
  const run = busy.then(fn, fn);
  busy = run.then(() => undefined, () => undefined);
  return run;
}

async function stopServer() {
  const s = server;
  server = null;
  if (s) await s.close();
}

async function openProject(dir: string) {
  if (!existsSync(join(dir, 'project.json'))) {
    throw new Error(`${dir} has no project.json. Choose a folder made with Lynk Motion, or start a new project.`);
  }
  await stopServer();
  // loaded on first use, after the tool variables are set
  const { startStudioServer } = await import('../../cli/src/server.ts');
  server = await startStudioServer({ dir, port: 0 });
  addRecent(userData, dir);
  win?.setTitle(`${server.store.project.name} — Lynk Motion`);
  await win?.loadURL(server.url);
  buildMenu();
}

async function showWelcome() {
  await stopServer();
  win?.setTitle('Lynk Motion');
  await win?.loadFile(WELCOME);
  buildMenu();
}

async function newProject(): Promise<boolean> {
  let target = testPick();
  if (!target) {
    const r = await dialog.showSaveDialog(win!, {
      title: 'New project',
      buttonLabel: 'Create project',
      nameFieldLabel: 'Project name',
      defaultPath: join(app.getPath('documents'), 'Lynk Motion', 'New reel'),
      properties: ['createDirectory', 'showOverwriteConfirmation'],
    });
    if (r.canceled || !r.filePath) return false;
    target = r.filePath;
  }
  if (existsSync(join(target, 'project.json'))) throw new Error(`${target} already holds a project. Use Open project instead.`);
  mkdirSync(dirname(target), { recursive: true });
  const { ProjectStore } = await import('@lynkmotion/engine');
  const store = await ProjectStore.init(target, { name: basename(target) });
  store.close();
  await openProject(target);
  return true;
}

async function chooseProject(): Promise<boolean> {
  let target = testPick();
  if (!target) {
    const r = await dialog.showOpenDialog(win!, { title: 'Open project', buttonLabel: 'Open project', properties: ['openDirectory'] });
    if (r.canceled || !r.filePaths[0]) return false;
    target = r.filePaths[0];
  }
  await openProject(target);
  return true;
}

/** Errors from the welcome screen go back to it; errors from the menu get a dialog. */
async function fromMenu(fn: () => Promise<unknown>) {
  try {
    await serially(fn);
  } catch (e) {
    log(`menu action failed: ${(e as Error).stack ?? e}`);
    if (win) await dialog.showMessageBox(win, { type: 'error', message: (e as Error).message });
  }
}

/** How an agent starts `lynk`: the app's own executable in Node mode, running the bundled CLI. */
function lynkLaunch(): { command: string; args: string[]; env?: Record<string, string>; shell: string } {
  if (app.isPackaged) {
    const cli = join(process.resourcesPath, 'app', 'dist', 'cli.mjs');
    return { command: process.execPath, args: [cli], env: { ELECTRON_RUN_AS_NODE: '1' }, shell: `"${lynkCommand(process.resourcesPath, process.platform)}"` };
  }
  const cli = resolve(HERE, '..', '..', 'cli', 'bin', 'lynk.mjs');
  return { command: 'node', args: [cli], shell: `node "${cli}"` };
}

async function connectAgent() {
  const l = lynkLaunch();
  const cmd = l.shell;
  // MCP clients start the server without a shell, so the config names the executable, not the lynk script
  const config = JSON.stringify({ mcpServers: { lynkmotion: { command: l.command, args: [...l.args, 'mcp'], ...(l.env ? { env: l.env } : {}) } } }, null, 2);
  const r = await dialog.showMessageBox(win!, {
    type: 'info',
    title: 'Connect an AI agent',
    message: 'Let Claude or another agent edit your projects',
    detail: `Agents use the lynk command that comes with this app. Add it as an MCP server, for example in Claude Desktop's settings:\n\n${config}\n\nOr run it in a terminal:\n${cmd} context "<project folder>"`,
    buttons: ['Copy MCP config', 'Copy command path', 'Close'],
    defaultId: 0,
    cancelId: 2,
  });
  if (r.response === 0) clipboard.writeText(config);
  if (r.response === 1) clipboard.writeText(cmd);
}

let updates: { check(o?: { manual?: boolean }): Promise<void> } | null = null;

async function onUpdate(e: UpdateEvent) {
  log(`update: ${JSON.stringify(e)}`);
  if (!win) return;
  if (e.type === 'ready') {
    const r = await dialog.showMessageBox(win, {
      type: 'info',
      message: `Lynk Motion ${e.version} is ready`,
      detail: 'It is installed when you close the app. Restart now to use it straight away.',
      buttons: ['Restart now', 'Later'],
      defaultId: 0,
      cancelId: 1,
    });
    if (r.response === 0) {
      await stopServer();
      const updater = (await loadAutoUpdater()) as Updater & { quitAndInstall(): void };
      updater.quitAndInstall();
    }
  } else if (e.type === 'download') {
    const r = await dialog.showMessageBox(win, {
      type: 'info',
      message: `Lynk Motion ${e.version} is available`,
      detail: 'Download it from the releases page and replace the app in your Applications folder.',
      buttons: ['Download', 'Later'],
      defaultId: 0,
      cancelId: 1,
    });
    if (r.response === 0) void shell.openExternal(`${GITHUB}/releases/latest`);
  } else if (e.type === 'none' && e.manual) {
    await dialog.showMessageBox(win, { type: 'info', message: `You have the latest version (${app.getVersion()}).` });
  } else if (e.type === 'error' && e.manual) {
    await dialog.showMessageBox(win, { type: 'warning', message: 'Could not check for updates', detail: e.message });
  }
}

async function checkForUpdates() {
  if (!app.isPackaged) {
    await dialog.showMessageBox(win!, { type: 'info', message: 'Updates only work in the installed app.' });
    return;
  }
  await updates?.check({ manual: true });
}

function buildMenu() {
  const recent = loadSettings(userData).recent;
  const template: MenuItemConstructorOptions[] = [
    {
      label: 'File',
      submenu: [
        { label: 'New project…', accelerator: 'CmdOrCtrl+N', click: () => void fromMenu(newProject) },
        { label: 'Open project…', accelerator: 'CmdOrCtrl+O', click: () => void fromMenu(chooseProject) },
        {
          label: 'Open recent',
          submenu: recent.length
            ? recent.map((dir) => ({ label: `${projectName(dir)}  —  ${dir}`, click: () => void fromMenu(() => openProject(dir)) }))
            : [{ label: 'No recent projects', enabled: false }],
        },
        { label: 'Close project', enabled: !!server, click: () => void fromMenu(showWelcome) },
        { type: 'separator' },
        { label: 'Show project folder', enabled: !!server, click: () => server && void shell.openPath(server.store.dir) },
        { type: 'separator' },
        { role: 'quit' },
      ],
    },
    // no undo/redo/select-all accelerators here: the studio uses Ctrl+Z, Ctrl+Y and Ctrl+A itself
    { label: 'Edit', submenu: [{ role: 'cut' }, { role: 'copy' }, { role: 'paste' }] },
    {
      label: 'View',
      submenu: [{ role: 'reload' }, { role: 'toggleDevTools' }, { type: 'separator' }, { role: 'resetZoom' }, { role: 'zoomIn' }, { role: 'zoomOut' }, { type: 'separator' }, { role: 'togglefullscreen' }],
    },
    {
      label: 'Help',
      submenu: [
        { label: 'Connect an AI agent…', click: () => void fromMenu(connectAgent) },
        { label: 'Check for updates…', click: () => void fromMenu(checkForUpdates) },
        { type: 'separator' },
        { label: 'Documentation', click: () => void shell.openExternal(`${GITHUB}#readme`) },
        { label: 'Report a problem', click: () => void shell.openExternal(`${GITHUB}/issues`) },
        { label: 'Open log folder', click: () => void shell.openPath(join(userData, 'logs')) },
        { type: 'separator' },
        { label: `Lynk Motion ${app.getVersion()}`, enabled: false },
      ],
    },
  ];
  Menu.setApplicationMenu(Menu.buildFromTemplate(platformMenu(template, process.platform)));
}

/** IPC only from our own pages: the welcome screen and the studio of the open project. */
function trusted(e: IpcMainInvokeEvent): boolean {
  const url = e.senderFrame?.url ?? '';
  return url.startsWith('file:') || (!!server && url.startsWith(server.url));
}

type Answer = { ok: true } | { ok: false; canceled?: boolean; error?: string };

async function answer(e: IpcMainInvokeEvent, fn: () => Promise<boolean | void>): Promise<Answer> {
  if (!trusted(e)) return { ok: false, error: 'Not allowed.' };
  try {
    const done = await serially(fn);
    return done === false ? { ok: false, canceled: true } : { ok: true };
  } catch (err) {
    log(`welcome action failed: ${(err as Error).stack ?? err}`);
    return { ok: false, error: (err as Error).message };
  }
}

function registerIpc() {
  ipcMain.handle('lynk:info', (e) => {
    if (!trusted(e)) return null;
    return {
      version: app.getVersion(),
      recent: loadSettings(userData).recent.map((dir) => ({ dir, name: projectName(dir) })),
    };
  });
  ipcMain.handle('lynk:new', (e) => answer(e, newProject));
  ipcMain.handle('lynk:open', (e, dir?: unknown) => answer(e, () => (typeof dir === 'string' ? openProject(dir) : chooseProject())));
  ipcMain.handle('lynk:forget', (e, dir: unknown) => answer(e, async () => {
    if (typeof dir === 'string') removeRecent(userData, dir);
    buildMenu();
  }));
  ipcMain.handle('lynk:welcome', (e) => answer(e, showWelcome));
}

function createWindow() {
  win = new BrowserWindow({
    width: 1600,
    height: 1000,
    minWidth: 1100,
    minHeight: 700,
    title: 'Lynk Motion',
    backgroundColor: '#0d0e10',
    show: false,
    webPreferences: { preload: join(HERE, 'preload.cjs'), contextIsolation: true, sandbox: true, nodeIntegration: false },
  });
  win.once('ready-to-show', () => win?.show());
  // the window title names the open project; the pages' own <title> must not replace it
  win.on('page-title-updated', (e) => e.preventDefault());
  // links to the web open in the browser; the window only ever shows our own pages
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:\/\//.test(url) && !(server && url.startsWith(server.url))) void shell.openExternal(url);
    return { action: 'deny' };
  });
  win.webContents.on('will-navigate', (e, url) => {
    if (url.startsWith('file:') || (server && url.startsWith(server.url))) return;
    e.preventDefault();
    if (/^https?:\/\//.test(url)) void shell.openExternal(url);
  });
  win.on('closed', () => {
    win = null;
  });
  void win.loadFile(WELCOME);
}

process.on('uncaughtException', (e) => log(`uncaught: ${e.stack ?? e}`));
process.on('unhandledRejection', (e) => log(`unhandled rejection: ${(e as Error)?.stack ?? e}`));

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on('second-instance', () => {
    if (!win) return;
    if (win.isMinimized()) win.restore();
    win.focus();
  });

  app.whenReady().then(async () => {
    log(`start ${app.getVersion()} (${app.isPackaged ? 'installed' : 'development'})`);
    registerIpc();
    buildMenu();
    createWindow();
    if (app.isPackaged) {
      try {
        updates = startUpdates({ updater: await loadAutoUpdater(), isPackaged: true, autoInstall: autoUpdates(), notify: (e) => void onUpdate(e) });
      } catch (e) {
        log(`updates unavailable: ${(e as Error).stack ?? e}`);
      }
    }
  });

  app.on('window-all-closed', () => app.quit());

  let quitting = false;
  app.on('before-quit', (e) => {
    if (quitting) return;
    quitting = true;
    e.preventDefault();
    void (async () => {
      try {
        await stopServer();
        const { closeRenderers } = await import('@lynkmotion/engine');
        await closeRenderers();
      } catch (err) {
        log(`shutdown: ${(err as Error).stack ?? err}`);
      }
      app.quit();
    })();
  });
}
