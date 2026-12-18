/**
 * The assistant's key in the desktop app: main keeps it encrypted with safeStorage in settings.json,
 * checks it in a short-lived process of its own (main loads no provider SDK) and sends it to the studio
 * server process, which holds it in memory. The provider is a local fake API; no real key is used.
 */
import { fork } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { ProjectStore } from '@lynkmotion/engine';
import { tempDir } from '../../../packages/engine/test/fixtures.ts';
import { en } from '../../studio/src/strings/en.ts';
import { nl } from '../../studio/src/strings/nl.ts';
import { anthropicError, headerText, startFakeApi, type FakeApi } from '../../cli/test/fake-providers.ts';
import { assistantSettings, checkKey, mayUseAssistant, type SafeStorage } from '../src/keys.ts';
import { startServerProcess, type Fork } from '../src/server-host.ts';
import { addRecent, loadSettings, setAutoUpdate, setStudioPrefs } from '../src/settings.ts';

// the server process started here writes in the user config folder (who is connected): a folder of this file's own
process.env.LYNK_CONFIG_DIR = tempDir('lynk-config-');

const SRC = join(import.meta.dirname, '..', 'src');
const REPO = join(import.meta.dirname, '..', '..', '..');
const KEY = 'sk-ant-api03-TESTKEY-desktop-0000-3f9a';
const GPT_KEY = 'sk-proj-TESTKEY-desktop-0000-77b1';

const apis: FakeApi[] = [];
afterEach(async () => {
  for (const a of apis.splice(0)) await a.close();
});

/** safeStorage as on a computer with a keychain: reversible, and never the plain text. */
function fakeSafe(available = true): SafeStorage {
  const flip = (b: Buffer) => Buffer.from(b.map((x) => x ^ 0x5a));
  return {
    isEncryptionAvailable: () => available,
    encryptString: (plain) => {
      if (!available) throw new Error('Encryption is not available.');
      return Buffer.concat([Buffer.from('v10'), flip(Buffer.from(plain, 'utf8'))]);
    },
    decryptString: (enc) => flip(enc.subarray(3)).toString('utf8'),
  };
}

/** Node's fork standing in for Electron's utilityProcess.fork; records what each child was given. */
const forks: { entry: string; args: string[]; env: Record<string, string> }[] = [];
const nodeFork: Fork = (entry, args, options) => {
  forks.push({ entry, args, env: options.env });
  const child = fork(entry, args, { env: options.env, cwd: REPO, execArgv: ['--import', 'tsx'], stdio: ['ignore', 'pipe', 'pipe', 'ipc'] });
  return Object.assign(child, { postMessage: (m: unknown) => void child.send(m as object) });
};

describe('the key in the app', () => {
  it('the desktop stores the key encrypted and refuses when encryption is unavailable', async () => {
    const dataDir = tempDir();
    const sent: unknown[] = [];
    const checked: [string, string][] = [];
    const settings = (safe: SafeStorage, dir = dataDir) => assistantSettings({
      dataDir: dir, safe, lang: () => 'nl',
      check: async (id, key) => { checked.push([id, key]); return 'ok'; },
      send: (m) => void sent.push(m),
    });
    const a = settings(fakeSafe());
    expect(await a.get()).toEqual({ provider: 'claude', name: 'Claude', status: 'missing', keyHint: null });

    expect(await a.setKey('claude', ` ${KEY} `)).toEqual({ ok: true, provider: 'claude', name: 'Claude', status: 'ok', keyHint: 'sk-ant-…3f9a' });
    // settings.json holds the key encrypted, as base64, under keys; never the key itself
    const raw = readFileSync(join(dataDir, 'settings.json'), 'utf8');
    expect(raw).not.toContain(KEY);
    const stored = JSON.parse(raw).keys.claude as string;
    expect(fakeSafe().decryptString(Buffer.from(stored, 'base64'))).toBe(KEY);
    // the key reached the check and, decrypted, the server process; with the chosen provider
    expect(checked).toEqual([['claude', KEY]]);
    expect(sent.at(-1)).toEqual({ type: 'keys', keys: { claude: KEY }, provider: 'claude' });
    // the status is known now: no second check
    expect(await a.get()).toMatchObject({ status: 'ok', keyHint: 'sk-ant-…3f9a' });
    expect(checked).toHaveLength(1);

    // other settings keep the key
    const project = join(tempDir(), 'p');
    mkdirSync(project);
    writeFileSync(join(project, 'project.json'), '{}');
    addRecent(dataDir, project);
    setAutoUpdate(dataDir, false);
    setStudioPrefs(dataDir, { lang: 'en' });
    expect(JSON.parse(readFileSync(join(dataDir, 'settings.json'), 'utf8')).keys.claude).toBe(stored);

    // choosing ChatGPT, which has no key yet
    expect(await a.setProvider('chatgpt')).toEqual({ ok: true, provider: 'chatgpt', name: 'ChatGPT', status: 'missing', keyHint: null });
    expect(loadSettings(dataDir).assistant.provider).toBe('chatgpt');
    expect(sent.at(-1)).toEqual({ type: 'keys', keys: { claude: KEY }, provider: 'chatgpt' });
    expect(settings(fakeSafe()).keysMessage()).toEqual({ type: 'keys', keys: { claude: KEY }, provider: 'chatgpt' });

    // what cannot be a key or a provider is refused, without repeating it
    for (const [p, k, code] of [['gemini', KEY, null], ['claude', `${KEY} ${KEY}`, 'BAD_KEY'], ['claude', 42, 'BAD_KEY']] as const) {
      const r = await a.setKey(p, k);
      expect(r.ok).toBe(false);
      if (code) expect(r).toEqual({ ok: false, code, error: nl.settings.errors[code] });
      expect(JSON.stringify(r)).not.toContain(KEY);
    }
    expect(await a.setProvider('gemini')).toMatchObject({ ok: false });

    // without encryption (no keychain) the key is not saved, and she is told why
    const other = tempDir();
    const before = sent.length;
    const b = settings(fakeSafe(false), other);
    expect(await b.setKey('claude', KEY)).toEqual({ ok: false, code: 'NOT_ENCRYPTED', error: nl.settings.errors.NOT_ENCRYPTED });
    expect(existsSync(join(other, 'settings.json')) ? readFileSync(join(other, 'settings.json'), 'utf8') : '').not.toContain('keys');
    expect(sent).toHaveLength(before);
    expect(checked).toHaveLength(1);
    // and a key saved before, on a computer that can no longer decrypt: locked, not missing
    expect(await settings(fakeSafe(false)).get()).toMatchObject({ provider: 'chatgpt', status: 'missing' });
    expect(await settings(fakeSafe(false)).setProvider('claude')).toMatchObject({ ok: true, provider: 'claude', status: 'locked', keyHint: null });
    await a.setProvider('chatgpt');

    // removing the key
    expect(await a.setKey('claude', '')).toEqual({ ok: true, provider: 'claude', name: 'Claude', status: 'missing', keyHint: null });
    expect(JSON.parse(readFileSync(join(dataDir, 'settings.json'), 'utf8')).keys).toEqual({});
    expect(sent.at(-1)).toEqual({ type: 'keys', keys: {}, provider: 'chatgpt' });
  });

  it('a stored key the keychain will not unlock is locked, not missing, and never reaches a check, the server or the log', async () => {
    const dataDir = tempDir();
    const sent: unknown[] = [];
    const checked: string[] = [];
    const lines: string[] = [];
    let denied = false;
    const safe = fakeSafe();
    const keychain: SafeStorage = {
      ...safe,
      decryptString: (enc) => {
        if (denied) throw new Error(`Error while decrypting the ciphertext provided to safeStorage.decryptString. ${safe.decryptString(enc)}`);
        return safe.decryptString(enc);
      },
    };
    const a = assistantSettings({
      dataDir, safe: keychain, lang: () => 'nl',
      check: async (_id, key) => { checked.push(key); return 'ok'; },
      send: (m) => void sent.push(m), log: (line) => void lines.push(line),
    });
    expect(await a.setKey('claude', KEY)).toMatchObject({ ok: true, status: 'ok' });
    // after an update, macOS asks for keychain access again and she says no
    denied = true;
    const locked = await a.get(true);
    expect(locked).toEqual({ provider: 'claude', name: 'Claude', status: 'locked', keyHint: null });
    expect(a.keysMessage()).toEqual({ type: 'keys', keys: {}, provider: 'claude' });
    expect(checked).toEqual([KEY]);
    // the stored key stays, so allowing access later brings it back
    expect(JSON.parse(readFileSync(join(dataDir, 'settings.json'), 'utf8')).keys.claude).toBeTruthy();
    // said once in main.log, however often it is looked at (Settings, each project start)
    await a.get();
    a.keysMessage();
    a.keysMessage();
    expect(lines.filter((l) => /could not be unlocked/.test(l))).toHaveLength(1);
    expect(JSON.stringify([locked, lines, sent.slice(1)])).not.toContain(KEY);
    denied = false;
    expect(await a.get(true)).toMatchObject({ status: 'ok', keyHint: 'sk-ant-…3f9a' });
    // what Settings says, in both languages
    expect(nl.settings.keyStatus.locked).toBe('Kan de opgeslagen sleutel niet ontgrendelen. Sta toegang tot de sleutelhanger toe of voer hem opnieuw in.');
    expect(en.settings.keyStatus.locked).toBe('Could not unlock the stored key. Allow keychain access or enter it again.');
  });

  it('a refused key is asked again on a fresh look and on any change of key or provider; a good one is not', async () => {
    const dataDir = tempDir();
    const checked: string[] = [];
    let verdict: 'ok' | 'no-credit' = 'no-credit';
    const a = assistantSettings({
      dataDir, safe: fakeSafe(), lang: () => 'nl',
      check: async (id) => { checked.push(id); return verdict; },
      send: () => undefined,
    });
    expect(await a.setKey('claude', KEY)).toMatchObject({ ok: true, status: 'no-credit' });
    // an ordinary look keeps what the check said
    expect(await a.get()).toMatchObject({ status: 'no-credit' });
    expect(checked).toHaveLength(1);
    // she topped up: a fresh look (Beginnen, opening Settings) asks again
    verdict = 'ok';
    expect(await a.get(true)).toMatchObject({ status: 'ok' });
    expect(checked).toHaveLength(2);
    // a key that works is not asked again, fresh or not
    expect(await a.get(true)).toMatchObject({ status: 'ok' });
    expect(checked).toHaveLength(2);
    // the same key saved again is checked again, and so after choosing a provider
    verdict = 'no-credit';
    expect(await a.setKey('claude', KEY)).toMatchObject({ ok: true, status: 'no-credit' });
    verdict = 'ok';
    expect(await a.setProvider('claude')).toMatchObject({ ok: true, status: 'ok' });
    expect(checked).toHaveLength(4);
  });

  it('only the studio and the welcome screen may read or change the key; any other file: page is refused', () => {
    const welcome = join(tempDir(), 'dist', 'welcome.html');
    const studio = 'http://127.0.0.1:4321';
    const ok = (url: string, open = true) => mayUseAssistant(url, { welcome, studio: open ? studio : undefined });
    expect(ok(pathToFileURL(welcome).href)).toBe(true);
    expect(ok(`${studio}/`)).toBe(true);
    expect(ok(`${studio}/?project=1#tijdlijn`)).toBe(true);
    // an HTML file dropped on the window, another page next to the welcome screen, a look-alike
    expect(ok(pathToFileURL(join(tempDir(), 'Downloads', 'kijk.html')).href)).toBe(false);
    expect(ok(pathToFileURL(join(welcome, '..', 'other.html')).href)).toBe(false);
    expect(ok(`${pathToFileURL(welcome).href}.html`)).toBe(false);
    expect(ok('http://127.0.0.1:43210/')).toBe(false);
    // no project open: no studio
    expect(ok(`${studio}/`, false)).toBe(false);
    expect(ok('')).toBe(false);
    // main asks it for each of the three assistant calls, not the looser check of its other settings
    const main = readFileSync(join(SRC, 'main.ts'), 'utf8');
    for (const channel of ['lynk:assistant-get', 'lynk:assistant-set-key', 'lynk:assistant-set-provider']) {
      const handler = main.slice(main.indexOf(`'${channel}'`)).split('ipcMain.handle(')[0];
      expect(handler, channel).toMatch(/mayAssist\(e\)/);
      expect(handler, channel).not.toMatch(/trusted\(e\)/);
    }
  });

  it('refuses with a code and a sentence in her language, never with the raw error', async () => {
    const broken = join(tempDir(), 'not-a-folder');
    writeFileSync(broken, 'x');
    const logged: string[] = [];
    let lang: 'nl' | 'en' = 'nl';
    const a = assistantSettings({ dataDir: broken, safe: fakeSafe(), lang: () => lang, check: async () => 'ok', send: () => {}, log: (line) => void logged.push(line) });
    // settings.json cannot be written: the reason goes to the log, she gets a sentence
    expect(await a.setKey('claude', KEY)).toEqual({ ok: false, code: 'KEY_NOT_SAVED', error: nl.settings.errors.KEY_NOT_SAVED });
    expect(await a.setProvider('chatgpt')).toEqual({ ok: false, code: 'PROVIDER_NOT_SAVED', error: nl.settings.errors.PROVIDER_NOT_SAVED });
    expect(logged.join('\n')).toMatch(/ENOTDIR|EEXIST/);
    expect(logged.join('\n')).not.toContain(KEY);
    expect(await a.setKey('gemini', KEY)).toEqual({ ok: false, code: 'BAD_PROVIDER', error: nl.settings.errors.BAD_PROVIDER });
    expect(await a.setProvider('gemini')).toEqual({ ok: false, code: 'BAD_PROVIDER', error: nl.settings.errors.BAD_PROVIDER });
    expect(a.notAllowed()).toEqual({ ok: false, code: 'NOT_ALLOWED', error: nl.settings.errors.NOT_ALLOWED });
    lang = 'en';
    expect(await a.setKey('claude', KEY)).toEqual({ ok: false, code: 'KEY_NOT_SAVED', error: en.settings.errors.KEY_NOT_SAVED });
    expect(await a.setProvider('gemini')).toEqual({ ok: false, code: 'BAD_PROVIDER', error: en.settings.errors.BAD_PROVIDER });
    expect(a.notAllowed()).toEqual({ ok: false, code: 'NOT_ALLOWED', error: en.settings.errors.NOT_ALLOWED });
    // main hands the page these answers only: no English of its own, no error's message
    const main = readFileSync(join(SRC, 'main.ts'), 'utf8');
    const handlers = main.slice(main.indexOf("'lynk:assistant-get'"), main.indexOf('if (TESTING) registerTestIpc()'));
    expect(handlers).not.toMatch(/Not allowed|\.message|catch/);
    expect(readFileSync(join(SRC, 'keys.ts'), 'utf8')).not.toMatch(/error: '[A-Z]/);
  });

  it('checks a key in a process of its own, which gets the key by message only', async () => {
    const api = await startFakeApi();
    apis.push(api);
    const run = (key: string) => checkKey({ fork: nodeFork, entry: join(SRC, 'key-check.ts'), env: { ...process.env } as Record<string, string>, provider: 'claude', key, baseURL: api.url });
    expect(await run(KEY)).toBe('ok');
    expect(headerText(api.seen[0])).toContain(KEY);
    api.queue(anthropicError(401, 'authentication_error', `invalid x-api-key ${KEY}`));
    expect(await run(KEY)).toBe('invalid');
    // neither its environment nor its arguments hold the key
    for (const f of forks.filter((x) => x.entry.endsWith('key-check.ts'))) {
      expect(JSON.stringify(f.env)).not.toContain(KEY);
      expect(f.args.join(' ')).not.toContain(KEY);
    }
    // a check that never answers counts as offline, and its process is stopped
    const silent = Object.assign(new (await import('node:events')).EventEmitter(), { pid: 1, killed: 0, postMessage() {}, kill() { silent.killed++; return true; } });
    expect(await checkKey({ fork: () => silent, entry: 'x', env: {}, provider: 'chatgpt', key: GPT_KEY, timeoutMs: 50 })).toBe('offline');
    expect(silent.killed).toBe(1);
  });

  it.runIf(process.platform !== 'win32')('the server process holds the keys main sends, uses them and never logs them', async () => {
    const api = await startFakeApi();
    apis.push(api);
    const dir = join(tempDir(), 'Sleutel');
    mkdirSync(dir);
    (await ProjectStore.init(dir, { name: 'Sleutel' })).close();
    const output: string[] = [];
    const agentConfig = { config: {}, command: 'lynk', chatgpt: { command: 'lynk', args: ['mcp'], env: {} } };
    const server = await startServerProcess(dir, {
      fork: nodeFork, entry: join(SRC, 'server-process.ts'), env: { ...process.env } as Record<string, string>, agentConfig,
      currentProjectFile: join(tempDir(), 'c.json'), log: (line) => output.push(line), endpoints: { claude: api.url, chatgpt: api.url },
    });
    const replies: string[] = [];
    const get = async (path: string, init?: RequestInit) => {
      const r = await fetch(`${server.url}${path}`, init);
      const text = await r.text();
      replies.push(text);
      return { status: r.status, json: JSON.parse(text) };
    };
    try {
      expect((await get('/api/assistant')).json).toEqual({ provider: 'claude', name: 'Claude', status: 'missing', keyHint: null });
      server.send({ type: 'keys', keys: { claude: KEY, chatgpt: GPT_KEY }, provider: 'chatgpt' });
      // the key reached the server process's key store: its check sends it to the provider
      await expect.poll(async () => (await get('/api/assistant')).json, { timeout: 10_000 }).toEqual({ provider: 'chatgpt', name: 'ChatGPT', status: 'ok', keyHint: 'sk-proj-…77b1' });
      expect(api.seen.some((s) => headerText(s).includes(GPT_KEY))).toBe(true);
      // in the app the studio sets the key through main, never through the server
      const refused = await get('/api/assistant/key', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ provider: 'claude', key: KEY }) });
      expect(refused.status).toBe(403);
    } finally {
      await server.stop();
    }
    expect(replies.join('\n')).not.toContain(KEY);
    expect(replies.join('\n')).not.toContain(GPT_KEY);
    expect(output.join('\n')).not.toContain(KEY);
    expect(output.join('\n')).not.toContain(GPT_KEY);
  });
});
