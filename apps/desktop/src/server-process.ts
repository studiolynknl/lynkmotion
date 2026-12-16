/**
 * The studio server for the open project, in its own process: an Electron utility process forked by
 * main (see server-host.ts), so analysis, export and file work never hold up the window. Main passes
 * the project folder, the agent config and where to note the open project in LYNK_SERVER_CONFIG, and
 * the tool variables (LYNK_FFMPEG and the others) in the environment. Tests run this file with
 * Node's fork, so it also talks over Node's IPC channel.
 */
import { constants, setPriority } from 'node:os';
import { closeRenderers, ProjectStore } from '@lynkmotion/engine';
import { startStudioServer, type StudioServer } from '@lynkmotion/cli/server';
import { isProviderId, memoryKeyStore } from '@lynkmotion/cli/assistant/keys';
import { CONFIG_ENV, type FromServer, type ServerConfig, type ToServer } from './server-host.ts';

/** Electron's parentPort in a utility process; Node's IPC channel under `fork`. */
const parent = process.parentPort
  ? { post: (m: FromServer) => process.parentPort.postMessage(m), on: (fn: (m: ToServer) => void) => process.parentPort.on('message', (e) => fn(e.data as ToServer)) }
  : { post: (m: FromServer) => void process.send?.(m), on: (fn: (m: ToServer) => void) => void process.on('message', (m) => fn(m as ToServer)) };

/** API keys for the in-app assistant, as main sent them: in this process's memory only. Never logged, never written. */
const keys = memoryKeyStore();
export const apiKeys = () => ({ claude: keys.key('claude'), chatgpt: keys.key('chatgpt') });

// Below normal priority, before any work starts: the FFmpeg and Chromium processes of imports and
// exports inherit it, so they take the CPU only when the window's processes leave it. With 4 x264
// threads at the window's own priority, Windows (its long time slices on Windows Server) held the
// main process up to 250 ms during an import; Linux spread the time evenly.
try {
  setPriority(constants.priority.PRIORITY_BELOW_NORMAL);
} catch (e) {
  console.error(`could not lower the server's priority: ${(e as Error).message}`);
}

// one failing request must not take the open project down (as when the server ran in main)
process.on('uncaughtException', (e) => console.error(`uncaught: ${e.stack ?? e}`));
process.on('unhandledRejection', (e) => console.error(`unhandled rejection: ${(e as Error)?.stack ?? e}`));

let server: StudioServer | null = null;
let stopping = false;

async function stop() {
  if (stopping) return;
  stopping = true;
  try {
    await server?.close();
    await closeRenderers();
  } catch (e) {
    console.error(`stop: ${(e as Error).stack ?? e}`);
  }
  process.exit(0);
}

parent.on((m) => {
  if (m?.type === 'keys') keys.load(m.keys ?? {}, isProviderId(m.provider) ? m.provider : undefined);
  else if (m?.type === 'stop') void stop();
  else if (m?.type === 'import') {
    // by path, from the studio's drop in the app: the same import and queue as an upload, without the upload
    const id = m.id;
    if (!server) parent.post({ type: 'imported', id, error: 'The project is not open.' });
    else server.importFiles(m.paths).then(() => parent.post({ type: 'imported', id }), (e: Error) => parent.post({ type: 'imported', id, error: e.message }));
  }
});

try {
  const config = JSON.parse(process.env[CONFIG_ENV] ?? '') as ServerConfig;
  // the config is for this process only, not for the tools it starts
  delete process.env[CONFIG_ENV];
  if (config.create) (await ProjectStore.init(config.dir, { name: config.create.name })).close();
  server = await startStudioServer({
    dir: config.dir, port: 0, agentConfig: () => config.agentConfig, currentProjectFile: config.currentProjectFile,
    // the keys main sends: never keys.json or the environment, which are the browser's
    assistant: { keys, endpoints: config.endpoints },
  });
  parent.post({ type: 'ready', url: server.url, name: server.store.project.name });
} catch (e) {
  parent.post({ type: 'error', message: (e as Error).message });
  // main stops this process when it reads the error; exit on our own if it does not
  setTimeout(() => process.exit(1), 2_000);
}
