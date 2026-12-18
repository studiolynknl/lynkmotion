/**
 * Lynk Motion desktop app (Electron main process). It starts the studio server for the open project
 * in a utility process (server-process.ts) and shows it in the window; main itself loads neither the
 * engine nor the server, so analysis, export and file work never hold up the window. The welcome
 * screen opens or creates projects. Tools bundled with the app (FFmpeg, Chromium, whisper.cpp) are
 * found through LYNK_* variables, which the server process gets in its environment.
 */
import { execFile } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { monitorEventLoopDelay, type IntervalHistogram } from 'node:perf_hooks';
import { app, BrowserWindow, clipboard, dialog, ipcMain, Menu, nativeImage, safeStorage, shell, utilityProcess, type IpcMainInvokeEvent, type MenuItemConstructorOptions } from 'electron';
import { editMenu, platformMenu } from './menu.ts';
import { applyToolEnv, lynkCommand, MissingToolError, offerMoveToApplications, resolveResources, testHook } from './paths.ts';
import { agentConfigFor, insideFolder } from './agent.ts';
import { addRecent, existingProjects, loadSettings, removeRecent, setAnnounced, setAutoUpdate, setCompatibleDisplay, setMoveDeclined, setSettingsLog, setStudioPrefs } from './settings.ts';
import { displaySwitches } from './display.ts';
import { aiAppRequest, openAiApp } from './ai-apps.ts';
import { afterCrash, ownPage, windowOptions } from './window.ts';
import { TEST_FLAG } from './bridge.ts';
import { desktopStrings, projectNames, recentCards, startStrings, thumbnails, welcomeLang, welcomeStrings } from './welcome.ts';
import { loadAutoUpdater, startUpdates, type UpdateEvent, type Updater } from './updates.ts';
import { importPaths, killProcessTree, startServerProcess, type ServerProcess } from './server-host.ts';
import { assistantSettings, checkKey, mayUseAssistant } from './keys.ts';
import { isProviderId, type ProviderId } from '@lynkmotion/cli/assistant/keys';
import { KEY_PAGES } from '../../studio/src/lib/assistant.ts';
import { createLog } from './log.ts';

const HERE = import.meta.dirname;
const execFileAsync = promisify(execFile);
const GITHUB = 'https://github.com/studiolynknl/lynkmotion';

// the app's own tests give it a data folder of their own (only with LYNK_DESKTOP_TEST=1, see testHook)
const testUserData = testHook(process.env, 'LYNK_DESKTOP_USER_DATA');
if (testUserData) app.setPath('userData', testUserData);
const userData = app.getPath('userData');
// Compatibele weergave (Windows): Chromium reads its switches once, before the app is ready (see display.ts)
const compatibleDisplayAtStart = loadSettings(userData).compatibleDisplay;
for (const sw of displaySwitches(process.platform, compatibleDisplayAtStart)) app.commandLine.appendSwitch(sw);
// the bundled tools and studio, found as the bundled lynk finds them; the server process inherits them.
// A tool missing from this Mac's slice (tools/darwin-arm64 or tools/darwin-x64) stops the app at start, naming the file.
let missingTool: MissingToolError | null = null;
try {
  applyToolEnv(process.env, resolveResources(app.getAppPath(), app.isPackaged, process.env).env);
} catch (e) {
  if (!(e instanceof MissingToolError)) throw e;
  missingTool = e;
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

/** main.log: written off main's thread (the server process's output goes here too), never with a key in it. */
const log = createLog(join(userData, 'logs', 'main.log'));
setSettingsLog(log);

let win: BrowserWindow | null = null;
let server: ServerProcess | null = null;
let busy = Promise.resolve();

const WELCOME = join(HERE, 'welcome.html');

/** The app's own end-to-end tests set this; it adds the test-only calls and nothing else. */
const TESTING = process.env.LYNK_DESKTOP_TEST === '1';

/** Folder chosen by a test instead of a native dialog (only with LYNK_DESKTOP_TEST=1, see testHook). */
const testPick = () => testHook(process.env, 'LYNK_DESKTOP_TEST_PICK');

/**
 * A stand-in for the providers' APIs, as JSON `{ claude?, chatgpt? }` of base URLs (only with
 * LYNK_DESKTOP_TEST=1, see testHook): the app's tests check keys against a fake, never a real API.
 */
const testEndpoints = (): Partial<Record<ProviderId, string>> => {
  try {
    const v = JSON.parse(testHook(process.env, 'LYNK_DESKTOP_TEST_ENDPOINTS') ?? '{}') as Record<string, unknown>;
    return Object.fromEntries(Object.entries(v).filter(([k, url]) => isProviderId(k) && typeof url === 'string'));
  } catch {
    return {};
  }
};

/** The welcome screen's language: the one chosen in Instellingen, else the system's (Dutch unless it is English). */
const lang = () => loadSettings(userData).prefs.lang ?? welcomeLang(app.getLocale());

/**
 * Settings › AI-assistent: the keys, encrypted with safeStorage in settings.json, and the provider. A key
 * is checked in a short-lived process (main loads no provider SDK) and reaches the open project's server
 * process, decrypted, by message.
 */
const assistant = assistantSettings({
  dataDir: userData,
  safe: safeStorage,
  lang,
  check: (provider, key) => checkKey({
    fork: (entry, args, options) => utilityProcess.fork(entry, args, options),
    entry: join(HERE, 'key-check.mjs'),
    env: { ...process.env } as Record<string, string>,
    provider,
    key,
    baseURL: testEndpoints()[provider],
  }),
  send: (message) => server?.send(message),
  secret: (key) => log.secret(key),
  log,
});

/** A card's first frame as an image the page can show: one tile cut from the cached filmstrip, read without blocking and cut once. */
const firstFrameImage = thumbnails((bytes, f) => {
  const strip = nativeImage.createFromBuffer(bytes);
  if (strip.isEmpty()) return null;
  const size = strip.getSize();
  if (f.x >= size.width) return null;
  return strip.crop({ x: f.x, y: 0, width: Math.min(f.width, size.width - f.x), height: Math.min(f.height, size.height) }).toDataURL();
});

/**
 * File › Open recent: the recent projects that still exist, and their names, found in the background (a
 * dead network drive never holds up main); the menu follows when they change.
 */
let menuRecent: string[] = [];
const menuNames = new Map<string, string>();
let menuLook = 0;

function refreshMenuRecent() {
  const look = ++menuLook;
  void existingProjects(loadSettings(userData).recent).then(async (dirs) => {
    const names = await projectNames(dirs);
    // a later look has started: its answer is the newer one
    if (look !== menuLook) return;
    const changed = dirs.join('\n') !== menuRecent.join('\n') || [...names].some(([dir, name]) => menuNames.get(dir) !== name);
    menuRecent = dirs;
    for (const [dir, name] of names) menuNames.set(dir, name);
    if (changed) setMenu();
  }, (e: Error) => log(`recent projects: ${e.message}`));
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
  if (s) await s.stop();
  // the server's last lines are on disk once its project has closed
  await log.flush();
}

/** Start the studio server for `dir` in a utility process; `create` makes the project there first. */
async function startServer(dir: string, create?: { name: string }): Promise<ServerProcess> {
  const s = await startServerProcess(dir, {
    fork: (entry, args, options) => utilityProcess.fork(entry, args, options),
    entry: join(HERE, 'server-process.mjs'),
    // the tool variables were applied to this process's environment at start-up
    env: { ...process.env } as Record<string, string>,
    agentConfig: agentConfigFor(lynkLaunch()),
    // tests only: the assistant's providers are a fake (empty otherwise)
    endpoints: testEndpoints(),
    // `lynk mcp` without a folder (the Connect config) reads this file to name the open project when it asks which one
    currentProjectFile: join(userData, 'current-project.json'),
    create,
    log: (line) => log(`server: ${line}`),
    // a server that does not stop in time is killed with the tools it started
    killTree: (pid) => killProcessTree(pid),
  });
  s.on('exit', (code) => void serverExited(s, code));
  // the assistant's keys and provider, decrypted, in the server process's memory only
  s.send(assistant.keysMessage());
  return s;
}

/** The server process ended without being asked to: back to the start screen, with a message. */
async function serverExited(s: ServerProcess, code: number | null) {
  if (server !== s) return;
  log(`server process exited unexpectedly (code ${code})`);
  server = null;
  try {
    await serially(showWelcome);
    if (win) await dialog.showMessageBox(win, { type: 'error', message: startStrings(lang()).serverStopped });
  } catch (e) {
    log(`after server exit: ${(e as Error).stack ?? e}`);
  }
}

async function openProject(dir: string, create?: { name: string }) {
  if (!create && !existsSync(join(dir, 'project.json'))) {
    throw new Error(startStrings(lang()).notProject(dir));
  }
  await stopServer();
  const t0 = Date.now();
  try {
    server = await startServer(dir, create);
  } catch (e) {
    // the open project is closed by now: a studio still on screen has no server behind it, so back to the
    // start screen (the welcome screen itself stays, to show the error); the caller shows why
    if (win && !ownPage(win.webContents.getURL(), { welcome: WELCOME })) {
      await showWelcome().catch((err: Error) => log(`after a failed open: ${err.stack ?? err}`));
    }
    throw e;
  }
  log(`opened ${dir}: the server process (pid ${server.pid}) was ready after ${Date.now() - t0} ms`);
  // best effort: an unreadable settings.json (a scanner holding it) must not fail the open
  try {
    addRecent(userData, dir);
  } catch (e) {
    log(`could not add ${dir} to the recent projects: ${(e as Error).message}`);
  }
  win?.setTitle(`${server.name} · Lynk Motion`);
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
  if (existsSync(join(target, 'project.json'))) throw new Error(startStrings(lang()).alreadyProject(target));
  mkdirSync(dirname(target), { recursive: true });
  // the server process creates the project, so main never loads the engine
  await openProject(target, { name: basename(target) });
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

/** Help › Connect: the open studio shows its own "Claude koppelen" dialog; the welcome screen gets the message box. */
async function connectAgent() {
  const url = win?.webContents.getURL() ?? '';
  if (win && server && ownPage(url, { studio: server.url })) {
    win.webContents.send('lynk:open-connect');
    return;
  }
  const a = agentConfigFor(lynkLaunch());
  const cmd = a.command;
  const config = JSON.stringify(a.config, null, 2);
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

/**
 * macOS: run from Downloads (App Translocation) or the disk image, the app offers to move itself to
 * Applications, so the path an AI app is connected to stays. A no is remembered for this version.
 * Resolves true when the app is moving (it starts again from Applications).
 */
async function offerMove(): Promise<boolean> {
  const version = app.getVersion();
  const ask = offerMoveToApplications({
    platform: process.platform, inApplications: app.isInApplicationsFolder(), exePath: app.getPath('exe'), version, declined: loadSettings(userData).moveDeclined,
  });
  if (!ask) return false;
  const t = desktopStrings(lang());
  const r = await dialog.showMessageBox({ type: 'question', message: t.moveTitle, detail: t.moveDetail, buttons: [t.move, t.notNow], defaultId: 0, cancelId: 1 });
  if (r.response === 0) {
    try {
      return app.moveToApplicationsFolder();
    } catch (e) {
      log(`could not move the app to Applications: ${(e as Error).message}`);
      return false;
    }
  }
  try {
    setMoveDeclined(userData, version);
  } catch (e) {
    log(`could not note the declined move: ${(e as Error).message}`);
  }
  return false;
}

let updates: ReturnType<typeof startUpdates> | null = null;

async function onUpdate(e: UpdateEvent) {
  log(`update: ${JSON.stringify(e)}`);
  if (!win) return;
  const t = desktopStrings(lang());
  if (e.type === 'ready') {
    // unsigned (Windows): installed only when she says so here; a signed Mac also installs it on quit
    const r = await dialog.showMessageBox(win, {
      type: 'info',
      message: t.updateReady(e.version),
      detail: e.installOnQuit ? t.updateReadyOnQuit : t.updateReadyDetail,
      buttons: [e.installOnQuit ? t.restartNow : t.installNow, t.later],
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
      message: t.updateAvailable(e.version),
      detail: t.updateAvailableDetail,
      buttons: [t.download, t.later],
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

/** The menu as it is now; the recent projects follow once looked up (a rename shows up once read). */
function buildMenu() {
  setMenu();
  refreshMenuRecent();
}

function setMenu() {
  const recent = menuRecent;
  const template: MenuItemConstructorOptions[] = [
    {
      label: 'File',
      submenu: [
        { label: 'New project…', accelerator: 'CmdOrCtrl+N', click: () => void fromMenu(newProject) },
        { label: 'Open project…', accelerator: 'CmdOrCtrl+O', click: () => void fromMenu(chooseProject) },
        {
          label: 'Open recent',
          submenu: recent.length
            ? recent.map((dir) => ({ label: `${menuNames.get(dir) ?? basename(dir)}  ·  ${dir}`, click: () => void fromMenu(() => openProject(dir)) }))
            : [{ label: 'No recent projects', enabled: false }],
        },
        { label: 'Close project', enabled: !!server, click: () => void fromMenu(showWelcome) },
        { type: 'separator' },
        { label: 'Show project folder', enabled: !!server, click: () => server && void shell.openPath(server.dir) },
        { type: 'separator' },
        { role: 'quit' },
      ],
    },
    // undo, redo and select all: menu roles on macOS (⌘Z, ⇧⌘Z, ⌘A), the studio's own Ctrl+Z, Ctrl+Y and Ctrl+A elsewhere
    editMenu(process.platform),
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

/** IPC only from our own pages: the welcome screen and the studio of the open project (see ownPage). */
function trusted(e: IpcMainInvokeEvent): boolean {
  return ownPage(e.senderFrame?.url ?? '', { welcome: WELCOME, studio: server?.url });
}

/** The assistant's IPC: the studio of the open project, or the welcome screen itself (see mayUseAssistant). */
function mayAssist(e: IpcMainInvokeEvent): boolean {
  return mayUseAssistant(e.senderFrame?.url ?? '', { welcome: WELCOME, studio: server?.url });
}

/** IPC from the studio of the open project only (not the welcome screen). */
function fromStudio(e: IpcMainInvokeEvent): boolean {
  return !!server && ownPage(e.senderFrame?.url ?? '', { studio: server.url });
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
  ipcMain.handle('lynk:info', async (e) => {
    if (!trusted(e)) return null;
    const l = lang();
    return {
      version: app.getVersion(),
      lang: l,
      strings: welcomeStrings(l),
      recent: await recentCards(await existingProjects(loadSettings(userData).recent), l, Date.now(), (card) => firstFrameImage(card.thumb)),
    };
  });
  ipcMain.handle('lynk:new', (e) => answer(e, newProject));
  ipcMain.handle('lynk:open', (e, dir?: unknown) => answer(e, () => (typeof dir === 'string' ? openProject(dir) : chooseProject())));
  ipcMain.handle('lynk:forget', (e, dir: unknown) => answer(e, async () => {
    if (typeof dir === 'string') removeRecent(userData, dir);
    buildMenu();
  }));
  ipcMain.handle('lynk:welcome', (e) => answer(e, showWelcome));
  ipcMain.handle('lynk:show-item', (e, file: unknown) => {
    if (!trusted(e) || !server || typeof file !== 'string' || !insideFolder(server.dir, file)) return false;
    shell.showItemInFolder(resolve(file));
    return true;
  });
  // files she dropped on the studio, imported by path in the server process (no upload)
  ipcMain.handle('lynk:import', async (e, raw: unknown): Promise<Answer> => {
    const paths = importPaths(raw);
    const s = server;
    if (!fromStudio(e) || !paths || !s) return { ok: false, error: 'Not allowed.' };
    try {
      await s.importFiles(paths);
      return { ok: true };
    } catch (err) {
      log(`import failed: ${(err as Error).message}`);
      return { ok: false, error: (err as Error).message };
    }
  });
  ipcMain.handle('lynk:get-auto-update', (e) => (trusted(e) ? loadSettings(userData).autoUpdate : null));
  ipcMain.handle('lynk:get-prefs', (e) => (trusted(e) ? loadSettings(userData).prefs : null));
  ipcMain.handle('lynk:set-prefs', (e, prefs: unknown) => (trusted(e) ? setStudioPrefs(userData, prefs).prefs : null));
  ipcMain.handle('lynk:set-auto-update', (e, on: unknown) => {
    if (!trusted(e) || typeof on !== 'boolean') return null;
    const s = setAutoUpdate(userData, on);
    // a signed Mac: an update downloaded before she switched it off is not installed on quit (and is again
    // once on), except once Squirrel.Mac has it: then she is told it is still installed when she quits.
    // Elsewhere nothing is installed on quit at all; the switch decides the check and the download.
    const r = updates?.setEnabled(on);
    if (r?.installsOnQuit && win) {
      void dialog.showMessageBox(win, {
        type: 'info',
        message: `Lynk Motion ${r.installsOnQuit} is already downloaded`,
        detail: 'macOS installs it when you close the app. Automatic updates are off from the next version on.',
      });
    }
    if (on) void updates?.check();
    return s.autoUpdate;
  });
  // Compatibele weergave: Windows only (null elsewhere); `active` is what the app started with
  const compatibleDisplay = () => ({ on: loadSettings(userData).compatibleDisplay, active: compatibleDisplayAtStart });
  ipcMain.handle('lynk:get-compatible-display', (e) => (trusted(e) && process.platform === 'win32' ? compatibleDisplay() : null));
  ipcMain.handle('lynk:set-compatible-display', (e, on: unknown) => {
    if (!trusted(e) || process.platform !== 'win32' || typeof on !== 'boolean') return null;
    setCompatibleDisplay(userData, on);
    return compatibleDisplay();
  });
  // "Nu herstarten": before-quit closes the project and its server first, then the app starts again
  ipcMain.handle('lynk:relaunch', (e) => {
    if (!trusted(e)) return false;
    app.relaunch();
    app.quit();
    return true;
  });
  // "Waar vind ik mijn sleutel?": the provider's key page in her browser, and no other address
  ipcMain.handle('lynk:open-key-page', (e, body: unknown) => {
    const provider = ((body ?? {}) as { provider?: unknown }).provider;
    if (!mayAssist(e) || !isProviderId(provider)) return false;
    void shell.openExternal(KEY_PAGES[provider]).catch((err: Error) => log(`could not open the key page: ${err.message}`));
    return true;
  });
  // "Open Claude/ChatGPT" in the chat panel: the installed app, else the AI's website (see ai-apps.ts)
  ipcMain.handle('lynk:open-ai-app', async (e, arg: unknown) => {
    const which = aiAppRequest(trusted(e), arg);
    if (!which) return null;
    return openAiApp(which, process.platform, {
      exec: async (cmd, args) => { await execFileAsync(cmd, args); },
      exists: existsSync,
      openPath: (p) => shell.openPath(p),
      openExternal: (url) => shell.openExternal(url),
      env: process.env,
    }).catch((err: Error) => { log(`could not open the AI app: ${err.message}`); return null; });
  });
  // "Andere AI-app koppelen" on the start screen, which has no studio server to ask: the start screen
  // and the studio only, as for the assistant's calls below
  ipcMain.handle('lynk:agent-config', (e) => (mayAssist(e) ? agentConfigFor(lynkLaunch()) : null));
  // Settings › AI-assistent, from the start screen and from the studio: those two pages only, not any
  // other file: page. The key goes from the page to main once; only its hint and status come back, and a
  // refusal is a sentence in her language (the reason, if any, goes to main.log).
  ipcMain.handle('lynk:assistant-get', (e, body: unknown) => (mayAssist(e) ? assistant.get(((body ?? {}) as { fresh?: unknown }).fresh === true) : null));
  ipcMain.handle('lynk:assistant-set-key', (e, body: unknown) => {
    if (!mayAssist(e)) return assistant.notAllowed();
    const b = (body ?? {}) as { provider?: unknown; key?: unknown };
    return assistant.setKey(b.provider, b.key);
  });
  ipcMain.handle('lynk:assistant-set-provider', (e, body: unknown) => {
    if (!mayAssist(e)) return assistant.notAllowed();
    return assistant.setProvider(((body ?? {}) as { provider?: unknown }).provider);
  });
  if (TESTING) registerTestIpc();
}

/**
 * Test only (LYNK_DESKTOP_TEST=1): measure how long this process's event loop is held up, and note each
 * hold-up of 40 ms or more: when it ended, how long it took and how much CPU this process used in it
 * (about as much as the hold-up: main was working; much less: it waited for the disk or for the CPU).
 */
function registerTestIpc() {
  let h: IntervalHistogram | null = null;
  let tick: ReturnType<typeof setInterval> | null = null;
  let stalls: { at: string; ms: number; cpuMs: number }[] = [];
  const ms = (ns: number) => ns / 1e6;
  ipcMain.handle('lynk:test:loop-delay', (e, cmd: unknown) => {
    if (!trusted(e)) return null;
    if (cmd === 'start') {
      h?.disable();
      if (tick) clearInterval(tick);
      h = monitorEventLoopDelay({ resolution: 10 });
      h.enable();
      stalls = [];
      let last = performance.now();
      let cpu = process.cpuUsage();
      tick = setInterval(() => {
        const now = performance.now();
        const used = process.cpuUsage(cpu);
        if (now - last >= 40) stalls.push({ at: new Date().toISOString(), ms: Math.round(now - last), cpuMs: Math.round((used.user + used.system) / 1000) });
        last = now;
        cpu = process.cpuUsage();
      }, 5);
      return true;
    }
    if (cmd === 'stop' && h) {
      h.disable();
      if (tick) clearInterval(tick);
      tick = null;
      const r = { maxMs: ms(h.max), p99Ms: ms(h.percentile(99)), meanMs: ms(h.mean), count: h.count, stalls };
      h = null;
      return r;
    }
    return null;
  });
}

function createWindow() {
  win = new BrowserWindow(windowOptions(process.platform, join(HERE, 'preload.cjs'), TESTING ? [TEST_FLAG] : []));
  win.once('ready-to-show', () => win?.show());
  // the window title names the open project; the pages' own <title> must not replace it
  win.on('page-title-updated', (e) => e.preventDefault());
  // links to the web open in the browser; the window only ever shows our own pages
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:\/\//.test(url) && !(server && ownPage(url, { studio: server.url }))) void shell.openExternal(url);
    return { action: 'deny' };
  });
  // a file dropped outside a drop zone navigates the page to it: refused, as is any page not our own
  win.webContents.on('will-navigate', (e, url) => {
    if (ownPage(url, { welcome: WELCOME, studio: server?.url })) return;
    e.preventDefault();
    if (/^https?:\/\//.test(url)) void shell.openExternal(url);
  });
  // a crashed page leaves a blank window: logged, and the page loads again; a page that keeps crashing
  // makes way for the start screen, or a message (see afterCrash)
  let crashes: number[] = [];
  win.webContents.on('render-process-gone', (_e, d) => {
    log(`render process gone (${d.reason}, exit code ${d.exitCode})`);
    if (!win) return;
    const r = afterCrash(crashes, Date.now(), ownPage(win.webContents.getURL(), { welcome: WELCOME }), d.reason);
    crashes = r.crashes;
    if (r.action === 'reload') win.webContents.reload();
    else if (r.action === 'welcome') void serially(showWelcome).catch((err: Error) => log(`after a crash: ${err.stack ?? err}`));
    else if (r.action === 'message') void dialog.showMessageBox(win, { type: 'error', message: desktopStrings(lang()).windowCrashed });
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
    log(`start ${app.getVersion()} (${app.isPackaged ? 'installed' : 'development'}, ${process.arch})`);
    if (missingTool) {
      log(missingTool.message);
      dialog.showErrorBox('Lynk Motion', startStrings(lang()).toolMissing(missingTool.file));
      await log.flush();
      app.exit(1);
      return;
    }
    if (app.isPackaged && process.platform === 'darwin' && await offerMove()) return;
    registerIpc();
    buildMenu();
    createWindow();
    if (app.isPackaged) {
      try {
        updates = startUpdates({
          updater: await loadAutoUpdater(),
          isPackaged: true,
          autoInstall: autoUpdates(),
          notify: (e) => void onUpdate(e),
          enabled: () => loadSettings(userData).autoUpdate,
          // the unsigned Mac build announces a version once, not at every launch
          announced: {
            last: () => loadSettings(userData).announced,
            remember: (v) => {
              try {
                setAnnounced(userData, v);
              } catch (err) {
                log(`could not note the announced version: ${(err as Error).message}`);
              }
            },
          },
        });
      } catch (e) {
        log(`updates unavailable: ${(e as Error).stack ?? e}`);
      }
    }
  });

  app.on('window-all-closed', () => app.quit());
  // the GPU process and other helpers: Chromium restarts them itself; the log says it happened
  app.on('child-process-gone', (_e, d) => log(`child process gone: ${d.type}${d.name ? ` (${d.name})` : ''}, ${d.reason}, exit code ${d.exitCode}`));

  let quitting = false;
  app.on('before-quit', (e) => {
    if (quitting) return;
    quitting = true;
    e.preventDefault();
    void (async () => {
      try {
        // the server process closes the project and its renderers before it exits
        await stopServer();
      } catch (err) {
        log(`shutdown: ${(err as Error).stack ?? err}`);
      }
      await log.flush();
      app.quit();
    })();
  });
}
