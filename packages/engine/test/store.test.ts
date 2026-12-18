import { execFileSync, spawn } from 'node:child_process';
import { mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync, existsSync, statSync } from 'node:fs';
import fsp from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { describe, expect, it, vi } from 'vitest';
import { noteProxyRead, ProjectStore, probe } from '../src/index.ts';
import { childProcesses, longTalkVideo, longTranscriptProject, median, tempDir, testMedia } from './fixtures.ts';

const ENGINE = resolve(import.meta.dirname, '..', 'src', 'index.ts');
const REPO = resolve(import.meta.dirname, '..', '..', '..');

/**
 * Run `body` in a separate Node process with `store` open on `dir`. The child prints "ready" when
 * done; with `stay` it then keeps running (like the MCP server) until it is killed. `out(text)`
 * resolves once the child has printed `text`; the child can read lines from `lines`.
 */
function inChild(dir: string, body: string, stay: boolean) {
  // a file URL: on Windows import() reads D:\… as a URL with the scheme d:
  const code = `const { ProjectStore } = await import(${JSON.stringify(pathToFileURL(ENGINE).href)});
const { createInterface } = await import('node:readline');
const lines = createInterface({ input: process.stdin });
const store = await ProjectStore.open(${JSON.stringify(dir)});
${body}
console.log('ready');
${stay ? 'setInterval(() => {}, 1000);' : 'lines.close();'}`;
  const child = spawn(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', code], { cwd: REPO, stdio: ['pipe', 'pipe', 'inherit'] });
  let printed = '';
  const waiting: { text: string; res: () => void }[] = [];
  child.stdout.on('data', (d) => {
    printed += d;
    for (const w of waiting.filter((x) => printed.includes(x.text))) w.res();
  });
  const out = (text: string) => new Promise<void>((res, rej) => {
    if (printed.includes(text)) return res();
    waiting.push({ text, res });
    child.on('exit', () => rej(new Error(`child exited before printing ${text}`)));
  });
  const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((res) => child.on('exit', (c, sig) => res({ code: c, signal: sig })));
  return { ready: out('ready'), out, printed: () => printed, exited, send: (line: string) => child.stdin.write(`${line}\n`), kill: (sig?: NodeJS.Signals) => child.kill(sig) };
}

/** Per phase, the median over `runs` of ProjectStore.lastTimings. */
function medians(runs: Record<string, number>[]): Record<string, number> {
  const keys = [...new Set(runs.flatMap((r) => Object.keys(r)))];
  return Object.fromEntries(keys.map((k) => [k, median(runs.map((r) => r[k] ?? 0))]));
}

const COUNTS = new Set(['renameRetries', 'stepFilesRemoved', 'stepFilesLeft']);
const phaseLine = (t: Record<string, number>) => Object.entries(t).map(([k, v]) => `${k} ${COUNTS.has(k) ? v : v.toFixed(1)}`).join(', ');

/**
 * Refuse renames as Windows does for a file someone has open (EPERM), for those `refuse` names; the
 * engine's renames go through fs/promises. Returns a function that undoes it.
 */
function refuseRenames(refuse: (from: string, to: string) => boolean): () => void {
  const rename = fsp.rename;
  fsp.rename = (async (from: string, to: string) => {
    if (refuse(String(from), String(to))) throw Object.assign(new Error(`EPERM: operation not permitted, rename '${from}' -> '${to}'`), { code: 'EPERM' });
    return rename(from, to);
  }) as typeof fsp.rename;
  syncBuiltinESMExports();
  return () => {
    fsp.rename = rename;
    syncBuiltinESMExports();
  };
}

describe('ProjectStore', () => {
  it('init creates a project folder that open reads back', async () => {
    const dir = join(tempDir(), 'reel');
    const s = await ProjectStore.init(dir, { name: 'Reel' });
    expect(existsSync(join(dir, 'project.json'))).toBe(true);
    const s2 = await ProjectStore.open(dir);
    expect(s2.project.name).toBe('Reel');
    expect(s2.project.id).toBe(s.project.id);
  });

  it('faces() waits for media in the analysis queue, and stops waiting when it leaves the queue unanalysed', async () => {
    const s = await ProjectStore.init(tempDir(), {});
    const asset = await s.importMedia(testMedia().talk, { analyze: false });
    const prev = process.env.LYNK_FACES;
    process.env.LYNK_FACES = '1';
    try {
      const withdraw = s.analysisQueued(asset.id);
      expect(s.analyzing.has(asset.id)).toBe(true);
      let settled = false;
      const faces = s.faces(asset.id).finally(() => { settled = true; });
      await new Promise((r) => setTimeout(r, 400));
      expect(settled).toBe(false);
      const t0 = Date.now();
      withdraw();
      expect(await faces).toBeUndefined();
      expect(Date.now() - t0).toBeLessThan(1_000);
      expect(s.analyzing.has(asset.id)).toBe(false);
      await expect.poll(() => existsSync(s.paths.facesPending(asset.id))).toBe(false);
    } finally {
      process.env.LYNK_FACES = prev;
      s.close();
    }
  });

  it('apply persists, bumps revision, logs history, and supports undo/redo', async () => {
    const dir = tempDir();
    const s = await ProjectStore.init(dir, { name: 'Untitled' });
    const r = await s.apply([{ op: 'project.update', name: 'A' }], { source: 'test' });
    expect(r.ok).toBe(true);
    expect(JSON.parse(readFileSync(join(dir, 'project.json'), 'utf8')).name).toBe('A');
    expect(readFileSync(join(dir, 'history.jsonl'), 'utf8')).toContain('"source":"test"');
    await s.undo();
    expect(s.project.name).toBe('Untitled');
    expect(JSON.parse(readFileSync(join(dir, 'project.json'), 'utf8')).name).toBe('Untitled');
    await s.redo();
    expect(s.project.name).toBe('A');
  });

  it('keeps undo history across processes (CLI undo after CLI ops)', async () => {
    const dir = tempDir();
    const a = await ProjectStore.init(dir, { name: 'Start' });
    await a.apply([{ op: 'project.update', name: 'One' }], { source: 'cli' });
    a.close();
    const b = await ProjectStore.open(dir);
    await b.apply([{ op: 'project.update', name: 'Two' }], { source: 'cli' });
    b.close();
    const c = await ProjectStore.open(dir);
    expect(c.canUndo).toBe(true);
    expect(await c.undo('cli')).toBe(true);
    expect(c.project.name).toBe('One');
    c.close();
    const d = await ProjectStore.open(dir);
    expect(await d.undo('cli')).toBe(true);
    expect(d.project.name).toBe('Start');
    expect(await d.redo('cli')).toBe(true);
    expect(d.project.name).toBe('One');
  });

  it('a long-running store (studio) can undo an edit another process made', async () => {
    const dir = tempDir();
    const studio = await ProjectStore.open((await ProjectStore.init(dir, { name: 'Start' })).dir);
    const agent = await ProjectStore.open(dir);
    await agent.apply([{ op: 'project.update', name: 'Agent edit' }], { source: 'mcp' });
    await studio.apply([{ op: 'project.update', name: 'Studio edit' }], { source: 'studio' });
    expect(studio.project.name).toBe('Studio edit');
    await studio.undo('studio');
    expect(studio.project.name).toBe('Agent edit');
    await studio.undo('studio');
    expect(studio.project.name).toBe('Start');
  });

  it('undo works in a second process after the first wrote', async () => {
    const dir = tempDir();
    (await ProjectStore.init(dir, { name: 'Start' })).close();
    const twoEdits = `await store.apply([{ op: 'project.update', name: 'One' }], { source: 'mcp' });
await store.apply([{ op: 'project.update', name: 'Two' }], { source: 'mcp' });`;

    // A long-running process (the MCP server) that edited a moment ago and keeps running.
    // Nothing of its history may be left to write: this store reads it at once.
    const mcp = inChild(dir, twoEdits, true);
    await mcp.ready;
    const studio = await ProjectStore.open(dir);
    expect(studio.project.name).toBe('Two');
    expect(await studio.undo('studio')).toBe(true);
    expect(studio.project.name).toBe('One');
    expect(await studio.undo('studio')).toBe(true);
    expect(studio.project.name).toBe('Start');
    mcp.kill();
    await mcp.exited;
    studio.close();

    // A process that edits and ends without closing its store (a CLI command).
    const cli = inChild(dir, twoEdits, false);
    expect((await cli.exited).code).toBe(0);
    const next = await ProjectStore.open(dir);
    expect(next.project.name).toBe('Two');
    expect(await next.undo('cli')).toBe(true);
    expect(await next.undo('cli')).toBe(true);
    expect(next.project.name).toBe('Start');
    next.close();
  });

  it('edits alternating between two processes never wait for the other one\'s history', async () => {
    const dir = tempDir();
    (await ProjectStore.init(dir, { name: 'Start' })).close();
    const studio = await ProjectStore.open(dir);
    // the agent makes two quick edits per turn: a history written later (in the background) would make the next edit here wait
    const agent = inChild(dir, `lines.on('line', async (n) => {
  const t0 = performance.now();
  await store.apply([{ op: 'project.update', name: 'A' + n + 'a' }], { source: 'mcp' });
  const first = store.lastTimings;
  await store.apply([{ op: 'project.update', name: 'A' + n + 'b' }], { source: 'mcp' });
  console.log('done ' + n + ' ' + Math.round(performance.now() - t0) + ' ' + JSON.stringify([first, store.lastTimings]));
});`, true);
    await agent.ready;
    const times: number[] = [];
    const studioPhases: Record<string, number>[] = [];
    for (let i = 0; i < 5; i++) {
      agent.send(String(i));
      await agent.out(`done ${i} `);
      const t0 = performance.now();
      await studio.apply([{ op: 'project.update', name: `S${i}` }], { source: 'studio' });
      times.push(performance.now() - t0);
      studioPhases.push(studio.lastTimings);
    }
    agent.kill();
    await agent.exited;
    // where the time went, per turn: the studio's edit, and the agent's two (see ProjectStore.lastTimings)
    console.log(`alternating edits, studio: ${studioPhases.map(phaseLine).join(' | ')}`);
    for (const line of agent.printed().split('\n').filter((l) => l.startsWith('done '))) {
      const [, n, ms, json] = /^done (\d+) (\d+) (.*)$/.exec(line)!;
      console.log(`alternating edits, agent turn ${n} (${ms} ms): ${(JSON.parse(json) as Record<string, number>[]).map(phaseLine).join(' | ')}`);
    }
    // waiting for the other process's history would take hundreds of milliseconds; an edit takes a few
    expect(Math.max(...times)).toBeLessThan(250);
    const agentTimes = [...agent.printed().matchAll(/done \d+ (\d+)/g)].map((m) => Number(m[1]));
    expect(agentTimes).toHaveLength(5);
    expect(Math.max(...agentTimes)).toBeLessThan(250);
    // and the shared history holds every step of both
    for (let i = 0; i < 15; i++) expect(await studio.undo('studio')).toBe(true);
    expect(studio.project.name).toBe('Start');
    expect(await studio.undo('studio')).toBe(false);
    studio.close();
  });

  it('writes the history when the process is stopped with SIGTERM', async () => {
    const dir = tempDir();
    (await ProjectStore.init(dir, { name: 'Start' })).close();
    // the signal comes right after the edits (how MCP clients stop a server)
    const mcp = inChild(dir, `await store.apply([{ op: 'project.update', name: 'One' }], { source: 'mcp' });
await store.apply([{ op: 'project.update', name: 'Two' }], { source: 'mcp' });`, true);
    await mcp.ready;
    mcp.kill('SIGTERM');
    // the signal still ends the process the default way
    expect(await mcp.exited).toEqual({ code: null, signal: 'SIGTERM' });
    const next = await ProjectStore.open(dir);
    expect(next.canUndo).toBe(true);
    expect(next.project.name).toBe('Two');
    expect(await next.undo('cli')).toBe(true);
    expect(next.project.name).toBe('One');
    expect(await next.undo('cli')).toBe(true);
    expect(next.project.name).toBe('Start');
    next.close();
  });

  it('ignores a stale undo history when project.json was edited by hand', async () => {
    const dir = tempDir();
    const a = await ProjectStore.init(dir, { name: 'Start' });
    await a.apply([{ op: 'project.update', name: 'One' }], { source: 'cli' });
    a.close();
    const raw = JSON.parse(readFileSync(join(dir, 'project.json'), 'utf8'));
    writeFileSync(join(dir, 'project.json'), JSON.stringify({ ...raw, name: 'Hand edit', revision: raw.revision + 1 }));
    const b = await ProjectStore.open(dir);
    expect(b.project.name).toBe('Hand edit');
    expect(b.canUndo).toBe(false);
  });

  it('closing the project stops its running analysis and waits for its FFmpeg processes to exit', async () => {
    const s = await ProjectStore.init(tempDir(), { name: 'Dicht' });
    const media = await s.importMedia(longTalkVideo(), { analyze: false });
    expect(childProcesses()).toEqual([]);
    const analysis = s.analyze(media.id, { faces: false });
    analysis.catch(() => undefined);
    // the audio and the video pass of a 64 s clip: both run for seconds
    await vi.waitFor(() => expect(childProcesses().filter((p) => /ffmpeg/i.test(p))).toHaveLength(2), { timeout: 20_000, interval: 50 });
    await s.close();
    expect(childProcesses()).toEqual([]);
    await expect(analysis).rejects.toThrow('The project was closed.');
    expect(s.analyzing.has(media.id)).toBe(false);
  });

  it('a re-analysis the close stops leaves the finished files as they were', async () => {
    const s = await ProjectStore.init(tempDir(), { name: 'Opnieuw' });
    const media = await s.importMedia(longTalkVideo(), { analyze: false });
    const done = await s.analyze(media.id, { faces: false });
    const files = [s.paths.proxy(media.id), s.paths.filmstrip(media.id), s.paths.filmstripMeta(media.id), s.paths.waveform(media.id), s.paths.analysis(media.id)];
    const before = files.map((f) => readFileSync(f));
    const again = s.analyze(media.id, { faces: false });
    again.catch(() => undefined);
    await vi.waitFor(() => expect(childProcesses().filter((p) => /ffmpeg/i.test(p))).toHaveLength(2), { timeout: 20_000, interval: 50 });
    // let FFmpeg write part of the new proxy
    await new Promise((r) => setTimeout(r, 500));
    await s.close();
    await expect(again).rejects.toThrow('The project was closed.');
    files.forEach((f, i) => expect(readFileSync(f).equals(before[i]), f).toBe(true));
    expect((await probe(s.paths.proxy(media.id))).duration).toBeCloseTo(64, 0);
    const reopened = await ProjectStore.open(s.dir);
    expect(reopened.analysis[media.id]).toEqual(done);
    // and no partial files are left beside them
    for (const d of ['proxies', 'filmstrips', 'waveforms']) expect(readdirSync(join(s.paths.cache, d)).sort(), d).toEqual(files.filter((f) => f.includes(d)).map((f) => basename(f)).sort());
    // only the mark that it was interrupted, so the studio runs it again when it opens the project
    expect(readdirSync(s.paths.analysing)).toEqual([media.id]);
    expect(readdirSync(s.paths.analysisPending(media.id))).toEqual([]);
    expect(reopened.interruptedAnalyses()).toEqual([media.id]);
    await reopened.close();
  });

  it('a re-analysis replaces a proxy that is open, moving the old one aside when it cannot be replaced in place', async () => {
    const s = await ProjectStore.init(tempDir(), {});
    try {
      const media = await s.importMedia(testMedia().talk);
      const proxy = s.paths.proxy(media.id);
      const old = statSync(proxy).ino;
      // as on Windows while the studio streams it: it can be renamed, not replaced
      const restore = refuseRenames((_from, to) => to === proxy && existsSync(proxy));
      try {
        await s.analyze(media.id, { faces: false });
      } finally {
        restore();
      }
      expect(statSync(proxy).ino).not.toBe(old);
      expect((await probe(proxy)).duration).toBeGreaterThan(5);
      expect(readdirSync(dirname(proxy))).toEqual([basename(proxy)]);
    } finally {
      await s.close();
    }
  });

  it('a re-analysis that cannot touch the proxy at all leaves the old proxy and analysis in place', async () => {
    const s = await ProjectStore.init(tempDir(), {});
    try {
      const media = await s.importMedia(testMedia().talk);
      const files = [s.paths.proxy(media.id), s.paths.filmstrip(media.id), s.paths.filmstripMeta(media.id), s.paths.waveform(media.id), s.paths.analysis(media.id)];
      const before = files.map((f) => readFileSync(f));
      const analysis = s.analysis[media.id];
      // as on Windows while a reader that shares nothing (FFmpeg) has it open
      const proxy = s.paths.proxy(media.id);
      const restore = refuseRenames((from, to) => from === proxy || to === proxy);
      try {
        await expect(s.analyze(media.id, { faces: false })).rejects.toThrow(/EPERM/);
      } finally {
        restore();
      }
      files.forEach((f, i) => expect(readFileSync(f).equals(before[i]), f).toBe(true));
      expect(s.analysis[media.id]).toEqual(analysis);
      expect(readdirSync(dirname(proxy))).toEqual([basename(proxy)]);
      expect(existsSync(s.paths.analysisPending(media.id))).toBe(false);
    } finally {
      await s.close();
    }
  });

  it('a re-analysis waits for the face step to stop reading the proxy before it replaces it', async () => {
    const s = await ProjectStore.init(tempDir(), {});
    try {
      const media = await s.importMedia(testMedia().talk);
      const proxy = s.paths.proxy(media.id);
      // the face step's FFmpeg reads the proxy, which on Windows nothing can then replace or move
      let release!: () => void;
      let reading = true;
      noteProxyRead(proxy, new Promise<void>((r) => { release = r; }).then(() => { reading = false; }));
      let refused = 0;
      const restore = refuseRenames((from, to) => {
        const no = reading && (from === proxy || to === proxy);
        if (no) refused++;
        return no;
      });
      try {
        let settled = false;
        const again = s.analyze(media.id, { faces: false }).finally(() => { settled = true; });
        again.catch(() => undefined);
        // the passes are done: their files wait in the run's folder
        const run = () => readdirSync(s.paths.analysisPending(media.id)).map((r) => join(s.paths.analysisPending(media.id), r))[0];
        await vi.waitFor(() => expect(existsSync(join(run(), 'filmstrip.json')) && existsSync(join(run(), 'waveform.json'))).toBe(true), { timeout: 30_000, interval: 20 });
        await new Promise((r) => setTimeout(r, 500));
        expect(settled).toBe(false);
        release();
        await again;
        expect(refused).toBe(0);
      } finally {
        restore();
      }
    } finally {
      await s.close();
    }
  });

  it('closing the project stops the face step\'s FFmpeg and waits for it to exit', async () => {
    const s = await ProjectStore.init(tempDir(), { name: 'Gezichten' });
    try {
      const media = await s.importMedia(longTalkVideo(), { analyze: false });
      await s.analyze(media.id, { faces: false });
      // without its proxy, the face step samples the 1080x1920 source: seconds of decoding
      rmSync(s.paths.proxy(media.id), { force: true });
      expect(childProcesses()).toEqual([]);
      // The face step's FFmpeg writes its frames into a lynk-faces-* folder of its own. Watch that
      // folder, not the process list: on Windows one look at the process list takes a PowerShell
      // start and a CIM query, about as long as this FFmpeg runs, so the list can miss it altogether.
      const earlier = new Set(readdirSync(tmpdir()));
      const sampled = () => {
        for (const name of readdirSync(tmpdir())) {
          if (!name.startsWith('lynk-faces-') || earlier.has(name)) continue;
          try {
            return readdirSync(join(tmpdir(), name)).length;
          } catch { /* removed meanwhile */ }
        }
        return 0;
      };
      const faces = s.analyze(media.id, { faces: 'only' });
      faces.catch(() => undefined);
      await vi.waitFor(() => expect(sampled()).toBeGreaterThan(0), { timeout: 20_000, interval: 20 });
      // still sampling: fewer than the 128 frames of 64 s at 2 a second
      expect(sampled()).toBeLessThan(128);
      await s.close();
      expect(childProcesses()).toEqual([]);
      await faces.catch(() => undefined);
      // the job did not finish: its marker stays, so the next open finds the faces
      expect(existsSync(s.paths.facesPending(media.id))).toBe(true);
    } finally {
      // also when an expectation failed: an open project keeps its render and face browsers
      await s.close();
    }
  });

  it('does not write anything when a batch fails', async () => {
    const dir = tempDir();
    const s = await ProjectStore.init(dir, {});
    const before = readFileSync(join(dir, 'project.json'), 'utf8');
    const r = await s.apply([{ op: 'clip.remove', id: 'nope' }], { source: 'test' });
    expect(r.ok).toBe(false);
    expect(readFileSync(join(dir, 'project.json'), 'utf8')).toBe(before);
  });

  it('picks up external edits of project.json', async () => {
    const dir = tempDir();
    const s = await ProjectStore.init(dir, {});
    const other = await ProjectStore.open(dir);
    await other.apply([{ op: 'project.update', name: 'From agent' }], { source: 'agent' });
    expect(await s.reloadFromDisk()).toBe(true);
    expect(s.project.name).toBe('From agent');
    // applying from the stale store must build on the newer revision
    await s.apply([{ op: 'marker.add', t: 1 }], { source: 'ui' });
    expect(s.project.name).toBe('From agent');
    expect(s.project.revision).toBe(2);
  });

  it('keeps revisions growing when an older project.json is restored (git checkout, text editor)', async () => {
    const dir = tempDir();
    const s = await ProjectStore.init(dir, {});
    const old = readFileSync(join(dir, 'project.json'), 'utf8');
    for (const name of ['a', 'b', 'c']) await s.apply([{ op: 'project.update', name }], { source: 'ui' });
    expect(s.project.revision).toBe(3);
    const events: number[] = [];
    s.on('change', (e: { revision: number }) => events.push(e.revision));
    writeFileSync(join(dir, 'project.json'), old.replace(/"name": "[^"]*"/, '"name": "Restored"'));
    expect(await s.reloadFromDisk()).toBe(true);
    expect(s.project.name).toBe('Restored');
    // listeners keep the newest revision, so a restored file must not go back in revision
    expect(s.project.revision).toBeGreaterThan(3);
    expect(events.at(-1)).toBe(s.project.revision);
    await s.apply([{ op: 'marker.add', t: 1 }], { source: 'ui' });
    expect(s.project.revision).toBeGreaterThan(4);
    expect(s.project.name).toBe('Restored');
    // the restore itself is undoable
    expect(await s.undo()).toBe(true);
    expect(await s.undo()).toBe(true);
    expect(s.project.name).toBe('c');
    s.close();
  });

  it('imports media: copies, probes, analyses silences and makes a proxy', async () => {
    const m = testMedia();
    const dir = tempDir();
    const s = await ProjectStore.init(dir, {});
    const asset = await s.importMedia(m.talk);
    expect(asset.kind).toBe('video');
    expect(asset.path).toMatch(/^media\//);
    expect(asset.probe.duration).toBeCloseTo(6, 0);
    expect(asset.probe.hasAudio).toBe(true);
    expect(s.project.media).toHaveLength(1);
    const a = s.analysis[asset.id];
    expect(a).toBeTruthy();
    const long = a.silences.filter((x) => x.end - x.start > 0.4);
    expect(long[0].start).toBeCloseTo(2, 0);
    expect(long[0].end).toBeCloseTo(3, 0);
    expect(a.loudness?.integrated).toBeLessThan(0);
    expect(existsSync(join(dir, '.cache/proxies', `${asset.id}.mp4`))).toBe(true);
    expect(existsSync(join(dir, '.cache/waveforms', `${asset.id}.json`))).toBe(true);
    expect(existsSync(join(dir, '.cache/filmstrips', `${asset.id}.jpg`))).toBe(true);
    expect(existsSync(join(dir, 'analysis', `${asset.id}.json`))).toBe(true);
  });

  it('imports images and audio', async () => {
    const m = testMedia();
    const s = await ProjectStore.init(tempDir(), {});
    expect((await s.importMedia(m.logo)).kind).toBe('image');
    const music = await s.importMedia(m.music, { analyze: false });
    expect(music.kind).toBe('audio');
    expect(music.probe.duration).toBeCloseTo(8, 0);
  });

  describe('beats of music analysed before beat detection', () => {
    /** A project with a 120 BPM click track, a steady tone and a video, whose analyses are as an older version wrote them (no beats). */
    async function oldProject() {
      const dir = tempDir();
      const clicks = join(dir, 'clicks.m4a');
      execFileSync('ffmpeg', ['-v', 'error', '-y', '-f', 'lavfi', '-i', "aevalsrc='0.8*sin(2*PI*2000*t)*lt(mod(t-0.25,0.5),0.005)*gte(t,0.25)':s=48000:d=12",
        '-c:a', 'aac', '-b:a', '192k', clicks]);
      const s = await ProjectStore.init(join(dir, 'p'), {});
      const music = await s.importMedia(clicks);
      const tone = await s.importMedia(testMedia().music);
      const video = await s.importMedia(testMedia().talk, { faces: false });
      expect(s.analysis[music.id].beats?.length).toBeGreaterThan(0);
      for (const id of [music.id, tone.id]) {
        const { beats: _b, bpm: _p, ...old } = s.analysis[id];
        writeFileSync(s.paths.analysis(id), JSON.stringify(old, null, 2));
      }
      await s.close();
      return { dir: s.dir, music, tone, video };
    }

    it('are found once, in the background, when a long-lived opener opens the project', async () => {
      const { dir, music, tone, video } = await oldProject();
      const s = await ProjectStore.open(dir, { background: true });
      // open does not wait for them
      expect(s.analysis[music.id].beats).toBeUndefined();
      const events: unknown[] = [];
      s.on('analysis', (e) => events.push(e));
      await s.backfillBeats();
      expect(events).toEqual([{ mediaId: music.id, status: 'done' }, { mediaId: tone.id, status: 'done' }]);
      expect(Math.abs(s.analysis[music.id].bpm! - 120)).toBeLessThanOrEqual(2);
      expect(s.analysis[music.id].beats!.length).toBeGreaterThanOrEqual(22);
      // no pulse in a steady tone: none, and that is kept so it is not looked for again
      expect(s.analysis[tone.id].beats).toEqual([]);
      expect(s.analysis[video.id]).not.toHaveProperty('beats');
      expect(JSON.parse(readFileSync(s.paths.analysis(music.id), 'utf8')).beats).toEqual(s.analysis[music.id].beats);
      await s.close();
      // the next open has nothing left to do
      const again = await ProjectStore.open(dir, { background: true });
      const later: unknown[] = [];
      again.on('analysis', (e) => later.push(e));
      await again.backfillBeats();
      expect(later).toEqual([]);
      expect(childProcesses()).toEqual([]);
      await again.close();
    });

    it('closing the project stops them, and the next open finds them', async () => {
      const { dir, music } = await oldProject();
      // open has started FFmpeg on the click track; the close kills it before anything is written
      const s = await ProjectStore.open(dir, { background: true });
      await s.close();
      expect(childProcesses()).toEqual([]);
      expect(JSON.parse(readFileSync(s.paths.analysis(music.id), 'utf8'))).not.toHaveProperty('beats');
      const again = await ProjectStore.open(dir);
      await again.backfillBeats();
      expect(again.analysis[music.id].beats!.length).toBeGreaterThanOrEqual(22);
      await again.close();
    });
  });

  it('probes rotated phone video with display dimensions', async () => {
    const p = await probe(testMedia().rotated);
    expect([p.width, p.height]).toEqual([360, 640]);
    expect(Math.abs(p.rotation)).toBe(90);
  });

  it('saves transcripts and keeps them through ops', async () => {
    const dir = tempDir();
    const s = await ProjectStore.init(dir, {});
    const asset = await s.importMedia(testMedia().talk, { analyze: false });
    await s.saveTranscript(asset.id, { format: 'lynkmotion.transcript', version: 1, mediaId: asset.id, provider: 'test', words: [{ id: 'w_1', text: 'helo', start: 0, end: 0.5 }] });
    await s.apply([{ op: 'transcript.editWord', mediaId: asset.id, wordId: 'w_1', text: 'hello' }], { source: 'test' });
    const onDisk = JSON.parse(readFileSync(join(dir, 'transcripts', `${asset.id}.json`), 'utf8'));
    expect(onDisk.words[0].text).toBe('hello');
    await s.undo();
    expect(s.transcripts[asset.id].words[0].text).toBe('helo');
    writeFileSync(join(dir, 'x'), '');
  });

  it('undo restores a changed transcript and leaves the others untouched', async () => {
    const dir = tempDir();
    const { store: s, mediaIds: [a, b] } = await longTranscriptProject(dir, 20);
    await s.apply([{ op: 'transcript.editWord', mediaId: a, wordId: 'w_1', text: 'Edited' }], { source: 'test' });
    // b changes outside the history (a new transcription), after the edit of a
    const fresh = { ...s.transcripts[b], provider: 'again', words: s.transcripts[b].words.map((w) => ({ ...w, text: 'new' })) };
    await s.saveTranscript(b, fresh);
    const bFile = join(dir, 'transcripts', `${b}.json`);
    const bBefore = { text: readFileSync(bFile, 'utf8'), mtime: statSync(bFile).mtimeMs };
    const events: string[][] = [];
    s.on('change', (e: { transcriptsChanged: string[] }) => events.push(e.transcriptsChanged));

    expect(await s.undo('test')).toBe(true);
    expect(s.transcripts[a].words[0].text).toBe('so');
    expect(JSON.parse(readFileSync(join(dir, 'transcripts', `${a}.json`), 'utf8')).words[0].text).toBe('so');
    expect(s.transcripts[b].words[0].text).toBe('new');
    expect({ text: readFileSync(bFile, 'utf8'), mtime: statSync(bFile).mtimeMs }).toEqual(bBefore);
    expect(events.at(-1)).toEqual([a]);

    expect(await s.redo('test')).toBe(true);
    expect(s.transcripts[a].words[0].text).toBe('Edited');
    expect(JSON.parse(readFileSync(join(dir, 'transcripts', `${a}.json`), 'utf8')).words[0].text).toBe('Edited');
    expect(s.transcripts[b].words[0].text).toBe('new');
    expect(events.at(-1)).toEqual([a]);
    s.close();

    // a second store (as another process would) reads the steps from their files: the same transcripts come back
    const other = await ProjectStore.open(dir);
    expect(await other.undo('test')).toBe(true);
    expect(other.transcripts[a]).toEqual({ ...s.transcripts[a], words: s.transcripts[a].words.map((w, i) => (i === 0 ? { ...w, text: 'so' } : w)) });
    expect(JSON.parse(readFileSync(join(dir, 'transcripts', `${a}.json`), 'utf8'))).toEqual(other.transcripts[a]);
    expect(await other.redo('test')).toBe(true);
    expect(other.transcripts[a]).toEqual(s.transcripts[a]);
    other.close();
  });

  it('undo of a change made outside lynk removes a transcript that change added, and redo brings it back', async () => {
    const dir = tempDir();
    const s = await ProjectStore.init(dir, { name: 'Start' });
    const raw = JSON.parse(readFileSync(join(dir, 'project.json'), 'utf8'));
    const t = { format: 'lynkmotion.transcript', version: 1, mediaId: 'm_x', provider: 'git', words: [{ id: 'w_1', text: 'hi', start: 0, end: 0.5 }] };
    // a git checkout brings a transcript and a newer project.json
    writeFileSync(join(dir, 'transcripts', 'm_x.json'), JSON.stringify(t));
    writeFileSync(join(dir, 'project.json'), JSON.stringify({ ...raw, name: 'Checked out', revision: raw.revision + 5 }));
    expect(await s.reloadFromDisk()).toBe(true);
    expect(s.transcripts.m_x.words[0].text).toBe('hi');
    expect(await s.undo('test')).toBe(true);
    expect(s.project.name).toBe('Start');
    expect(s.transcripts.m_x).toBeUndefined();
    expect(existsSync(join(dir, 'transcripts', 'm_x.json'))).toBe(false);
    expect(await s.redo('test')).toBe(true);
    expect(s.project.name).toBe('Checked out');
    expect(JSON.parse(readFileSync(join(dir, 'transcripts', 'm_x.json'), 'utf8')).words[0].text).toBe('hi');
    s.close();
  });

  it('discards an undo history in the old format without failing', async () => {
    const dir = tempDir();
    const s = await ProjectStore.init(dir, { name: 'Start' });
    await s.apply([{ op: 'project.update', name: 'One' }], { source: 'cli' });
    s.close();
    const old = { at: 1, undo: [{ project: { ...s.project, name: 'Start', revision: 0 }, transcripts: {} }], redo: [] };
    writeFileSync(join(dir, '.cache', 'undo.json'), JSON.stringify(old));
    const b = await ProjectStore.open(dir);
    expect(b.project.name).toBe('One');
    expect(b.canUndo).toBe(false);
    expect(await b.undo('cli')).toBe(false);
    await b.apply([{ op: 'project.update', name: 'Two' }], { source: 'cli' });
    expect(await b.undo('cli')).toBe(true);
    expect(b.project.name).toBe('One');
    b.close();
  });

  it('keeps one file per undo step and removes the files of steps that left the history', async () => {
    const dir = tempDir();
    const s = await ProjectStore.init(dir, { name: 'Start' });
    const steps = () => readdirSync(join(dir, '.cache', 'undo')).length;
    for (const name of ['a', 'b', 'c']) await s.apply([{ op: 'project.update', name }], { source: 'test' });
    expect(steps()).toBe(3);
    await s.undo('test');
    expect(steps()).toBe(3);
    await s.apply([{ op: 'project.update', name: 'd' }], { source: 'test' });
    expect(steps()).toBe(3);
    for (let i = 0; i < 105; i++) await s.apply([{ op: 'marker.add', t: i % 10 }], { source: 'test' });
    expect(steps()).toBe(100);
    s.close();
  });

  it('an edit stands when its undo history cannot be written', async () => {
    const dir = tempDir();
    const s = await ProjectStore.init(dir, { name: 'Start' });
    // a file where the step folder should be: every write of the history fails, even as root
    mkdirSync(join(dir, '.cache'), { recursive: true });
    writeFileSync(join(dir, '.cache', 'undo'), '');
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const events: { kind: string; project: { name: string } }[] = [];
    s.on('change', (e) => events.push(e));
    try {
      const r = await s.apply([{ op: 'project.update', name: 'Edited' }], { source: 'mcp' });
      expect(r.ok).toBe(true);
      expect(events.map((e) => [e.kind, e.project.name])).toEqual([['ops', 'Edited']]);
      expect(JSON.parse(readFileSync(join(dir, 'project.json'), 'utf8')).name).toBe('Edited');
      expect(readFileSync(join(dir, 'history.jsonl'), 'utf8')).toContain('"source":"mcp"');
      expect(warn).toHaveBeenCalledWith(expect.stringMatching(/could not save the undo history/));
      // the history still works in this process
      expect(await s.undo('studio')).toBe(true);
      expect(s.project.name).toBe('Start');
      expect(events.at(-1)?.kind).toBe('undo');
    } finally {
      warn.mockRestore();
      s.close();
    }
  });

  it('removes old step files on a best-effort basis', async () => {
    const dir = tempDir();
    const s = await ProjectStore.init(dir, { name: 'Start' });
    await s.apply([{ op: 'project.update', name: 'One' }], { source: 'test' });
    // something that rm cannot remove (as a file held open on Windows cannot be)
    mkdirSync(join(dir, '.cache', 'undo', 'stuck.json'));
    const events: string[] = [];
    s.on('change', (e: { kind: string }) => events.push(e.kind));
    expect((await s.apply([{ op: 'project.update', name: 'Two' }], { source: 'test' })).ok).toBe(true);
    expect(events).toEqual(['ops']);
    // the history on disk is complete: another process can undo both edits
    const other = await ProjectStore.open(dir);
    expect(await other.undo('cli')).toBe(true);
    expect(await other.undo('cli')).toBe(true);
    expect(other.project.name).toBe('Start');
    other.close();
    s.close();
  });

  it('ignores its own write in the watcher', async () => {
    const dir = tempDir();
    const s = await ProjectStore.init(dir, { name: 'Start' });
    s.watch();
    const reload = vi.spyOn(s, 'reloadFromDisk');
    const kinds: string[] = [];
    s.on('change', (e: { kind: string }) => kinds.push(e.kind));
    await s.apply([{ op: 'project.update', name: 'Mine' }], { source: 'studio' });
    await new Promise((r) => setTimeout(r, 400));
    expect(reload).not.toHaveBeenCalled();
    expect(kinds).toEqual(['ops']);
    // a write by someone else is still picked up
    const other = await ProjectStore.open(dir);
    await other.apply([{ op: 'project.update', name: 'Theirs' }], { source: 'mcp' });
    // the reload event is the signal: the project takes the new state a step before it (the undo history is read in between)
    await vi.waitFor(() => expect(kinds).toEqual(['ops', 'reload']), { timeout: 3000 });
    expect(s.project.name).toBe('Theirs');
    expect(reload).toHaveBeenCalled();
    other.close();
    s.close();
  });

  it('undoTo goes back to a revision in one step, transcripts included, and one redo brings it all back', async () => {
    const dir = tempDir();
    const { store: s, mediaIds: [a] } = await longTranscriptProject(dir, 20);
    await s.apply([{ op: 'project.update', name: 'Mine' }], { source: 'studio' });
    const before = structuredClone(s.project);
    await s.apply([{ op: 'project.update', name: 'AI 1' }], { source: 'assistant' });
    await s.apply([{ op: 'transcript.editWord', mediaId: a, wordId: 'w_1', text: 'hoi' }], { source: 'assistant' });
    await s.apply([{ op: 'project.update', name: 'AI 3' }], { source: 'assistant' });
    const after = s.project.revision;
    const kinds: { kind: string; source: string; transcriptsChanged: string[] }[] = [];
    s.on('change', (e) => kinds.push(e));
    expect(await s.undoTo(before.revision, 'studio', after)).toEqual({ ok: true, revision: after + 1 });
    expect({ ...s.project, revision: 0 }).toEqual({ ...before, revision: 0 });
    expect(s.transcripts[a].words[0].text).toBe('so');
    expect(kinds).toMatchObject([{ kind: 'undo', source: 'studio', transcriptsChanged: [a] }]);
    // on disk, for other processes too
    const other = await ProjectStore.open(dir);
    expect(other.project.name).toBe('Mine');
    expect(other.transcripts[a].words[0].text).toBe('so');
    other.close();
    // one redo step holds the whole reply
    expect(await s.redo('studio')).toBe(true);
    expect(s.project.name).toBe('AI 3');
    expect(s.transcripts[a].words[0].text).toBe('hoi');
    expect(await s.undo('studio')).toBe(true);
    expect(s.project.name).toBe('Mine');
    expect(await s.undo('studio')).toBe(true);
    expect(s.project.name).toBe('Long');
    s.close();
  });

  it('undoTo refuses when the project changed since the revision it was asked from', async () => {
    const dir = tempDir();
    const s = await ProjectStore.init(dir, { name: 'Start' });
    await s.apply([{ op: 'project.update', name: 'AI' }], { source: 'assistant' });
    // another process edits after the reply
    const other = await ProjectStore.open(dir);
    await other.apply([{ op: 'project.update', name: 'Theirs' }], { source: 'mcp' });
    other.close();
    expect(await s.undoTo(0, 'studio', 1)).toEqual({ ok: false, code: 'changed-since' });
    expect(s.project.name).toBe('Theirs');
    // a revision no longer in the history is refused as well
    const t = await ProjectStore.init(tempDir(), { name: 'T' });
    await t.apply([{ op: 'project.update', name: 'A' }], { source: 'assistant' });
    expect(await t.undoTo(7, 'studio', 1)).toEqual({ ok: false, code: 'no-history' });
    expect(t.project.name).toBe('A');
    s.close();
    t.close();
  });

  it('heartbeat refreshes progressAt of an open plan only, and stopProgress ends it as stopped', async () => {
    const dir = tempDir();
    const s = await ProjectStore.init(dir, { name: 'P' });
    expect(s.heartbeat()).toBe(false);
    const plan = s.setProgress({ steps: ['A', 'B'], current: 1, done: false }, 'assistant');
    const at = s.progressAt!;
    expect(s.heartbeat()).toBe(true);
    expect(s.progressAt).toBeGreaterThan(at);
    expect(s.progress).toEqual(plan);
    // another process sees the new time
    expect((await ProjectStore.open(dir)).progressAt).toBe(s.progressAt);
    expect(s.stopProgress()).toBe(true);
    expect(s.progress).toEqual({ ...plan, stopped: true });
    expect(s.heartbeat()).toBe(false);
    expect(s.stopProgress()).toBe(false);
    s.setProgress({ steps: ['A'], current: 0, done: true }, 'assistant');
    expect(s.heartbeat()).toBe(false);
    expect(s.stopProgress()).toBe(false);
    expect(s.progress?.done).toBe(true);
    s.close();
  });

  it('a transcript written by another process reaches the open store', async () => {
    const dir = tempDir();
    const s = await ProjectStore.init(dir, { name: 'P' });
    s.watch();
    const seen: { kind: string; transcriptsChanged: string[] }[] = [];
    s.on('change', (e) => seen.push(e));
    // its own write is not reported twice
    await s.saveTranscript('m_own', { format: 'lynkmotion.transcript', version: 1, mediaId: 'm_own', provider: 'test', words: [] });
    const other = await ProjectStore.open(dir);
    await other.saveTranscript('m_x', { format: 'lynkmotion.transcript', version: 1, mediaId: 'm_x', provider: 'test', words: [{ id: 'w_1', text: 'daar', start: 0, end: 0.4 }] }, 'mcp');
    await vi.waitFor(() => expect(s.transcripts.m_x?.words[0].text).toBe('daar'), { timeout: 3000 });
    await new Promise((r) => setTimeout(r, 300));
    expect(seen.map((e) => e.transcriptsChanged)).toEqual([['m_own'], ['m_x']]);
    expect(seen[1].kind).toBe('reload');
    other.close();
    s.close();
  });

  it('reloadFromDisk credits the writer of the very bytes it loads', async () => {
    const dir = tempDir();
    const s = await ProjectStore.init(dir, { name: 'P' });
    const other = await ProjectStore.open(dir);
    await other.apply([{ op: 'project.update', name: 'Theirs' }], { source: 'mcp' });
    other.close();
    // one read of project.json: the hash and the project come from the same bytes
    const reads = vi.spyOn(s as unknown as { readProjectFileText: () => Promise<unknown> }, 'readProjectFileText');
    const sources: string[] = [];
    s.on('change', (e) => sources.push(e.source));
    expect(await s.reloadFromDisk()).toBe(true);
    expect(reads).toHaveBeenCalledTimes(1);
    expect(s.project.name).toBe('Theirs');
    expect(sources).toEqual(['mcp']);
    s.close();
  });

  describe('with three 6,000-word transcripts and a full undo history', () => {
    const timed = async (fn: () => Promise<unknown>) => {
      const t0 = performance.now();
      await fn();
      return performance.now() - t0;
    };
    const fill = async (dir: string) => {
      const p = await longTranscriptProject(dir);
      for (let i = 0; i < 100; i++) {
        const r = await p.store.apply([{ op: 'transcript.editWord', mediaId: p.mediaIds[i % 3], wordId: `w_${i + 1}`, text: `fill${i}` }], { source: 'test' });
        expect(r.ok).toBe(true);
      }
      return p;
    };

    it('an edit with three 6,000-word transcripts takes under 50 ms', async () => {
      const { store: s, mediaIds } = await fill(tempDir());
      const times: number[] = [];
      const phases: Record<string, number>[] = [];
      for (let i = 0; i < 20; i++) {
        times.push(await timed(() => s.apply([{ op: 'transcript.editWord', mediaId: mediaIds[i % 3], wordId: `w_${200 + i}`, text: `edit${i}` }], { source: 'test' })));
        phases.push(s.lastTimings);
      }
      console.log(`edit with three 6,000-word transcripts: median ${median(times).toFixed(1)} ms over ${times.length} edits; median per phase: ${phaseLine(medians(phases))}`);
      expect(median(times)).toBeLessThan(50);
      s.close();
    }, 600_000);

    it('an undo and a redo with three 6,000-word transcripts take under 50 ms', async () => {
      const { store: s } = await fill(tempDir());
      const undos: number[] = [];
      const redos: number[] = [];
      const undoPhases: Record<string, number>[] = [];
      const redoPhases: Record<string, number>[] = [];
      for (let i = 0; i < 20; i++) { undos.push(await timed(() => s.undo('test'))); undoPhases.push(s.lastTimings); }
      for (let i = 0; i < 20; i++) { redos.push(await timed(() => s.redo('test'))); redoPhases.push(s.lastTimings); }
      console.log(`undo and redo with three 6,000-word transcripts: median ${median(undos).toFixed(1)} ms and ${median(redos).toFixed(1)} ms`);
      console.log(`  undo, median per phase: ${phaseLine(medians(undoPhases))}`);
      console.log(`  redo, median per phase: ${phaseLine(medians(redoPhases))}`);
      console.log(`  redo, each: ${redos.map((t) => t.toFixed(0)).join(' ')}`);
      expect(median(undos)).toBeLessThan(50);
      expect(median(redos)).toBeLessThan(50);
      s.close();
    }, 600_000);
  });

  it('keeps progress in memory and emits it', async () => {
    const dir = tempDir();
    const s = await ProjectStore.init(dir, { name: 'P' });
    const seen: unknown[] = [];
    s.on('progress', (e) => seen.push(e));
    const before = readFileSync(join(dir, 'project.json'), 'utf8');
    const p = s.setProgress({ steps: ['Cut', 'Captions'], current: 0, done: false }, 'test');
    expect(p).toMatchObject({ steps: ['Cut', 'Captions'], current: 0, done: false, source: 'test' });
    expect(s.progress).toEqual(p);
    expect(seen).toHaveLength(1);
    expect(readFileSync(join(dir, 'project.json'), 'utf8')).toBe(before);
    expect(s.canUndo).toBe(false);
    // another process sees it through .cache/progress.json
    expect((await ProjectStore.open(dir)).progress).toEqual(p);
    s.clearProgress();
    expect(s.progress).toBeNull();
    expect(existsSync(join(dir, '.cache', 'progress.json'))).toBe(false);
    expect(seen).toHaveLength(2);
    expect(seen[1]).toMatchObject({ progress: null });
  });

  it('rejects current past the last step', async () => {
    const s = await ProjectStore.init(tempDir(), { name: 'P' });
    expect(() => s.setProgress({ steps: ['A', 'B'], current: 2, done: false }, 'test')).toThrow(/PROGRESS_STEP_OUT_OF_RANGE[\s\S]*hint/);
    expect(() => s.setProgress({ steps: ['A', 'B'], current: 2, done: true }, 'test')).not.toThrow();
  });

  it('rejects an eta of more than a day', async () => {
    const s = await ProjectStore.init(tempDir(), { name: 'P' });
    expect(() => s.setProgress({ steps: ['A'], current: 0, done: false, etaSeconds: 86_401 }, 'test')).toThrow(/INVALID[\s\S]*etaSeconds/);
  });

  it('picks up progress written by another process when watching', async () => {
    const dir = tempDir();
    const studio = await ProjectStore.init(dir, { name: 'P' });
    studio.watch();
    const got = new Promise<{ progress: { current: number } | null }>((res) => studio.once('progress', res));
    const cli = await ProjectStore.open(dir);
    cli.setProgress({ steps: ['A', 'B'], current: 1, done: false }, 'cli');
    expect((await got).progress?.current).toBe(1);
    studio.close();
  });

  it('treats a repeated report from another process as an update and keeps the last good value on a corrupt file', async () => {
    const dir = tempDir();
    const studio = await ProjectStore.init(dir, { name: 'P' });
    const seen: { at: number }[] = [];
    studio.on('progress', (e) => seen.push(e));
    const cli = await ProjectStore.open(dir);
    const plan = { steps: ['A', 'B'], current: 0, done: false };
    cli.setProgress(plan, 'cli');
    studio.syncProgress();
    cli.setProgress(plan, 'cli');
    studio.syncProgress();
    studio.syncProgress();
    expect(seen).toHaveLength(2);
    expect(seen[1].at).toBeGreaterThan(seen[0].at);
    expect(studio.progressAt).toBe(seen[1].at);
    writeFileSync(join(dir, '.cache', 'progress.json'), '{"progress":');
    studio.syncProgress();
    expect(studio.progress?.steps).toEqual(['A', 'B']);
    expect(seen).toHaveLength(2);
  });

  it('reports invalid input in the structured style and clamps current when done', async () => {
    const s = await ProjectStore.init(tempDir(), { name: 'P' });
    expect(() => s.setProgress({ steps: [], current: 0, done: false }, 't')).toThrow(/INVALID[\s\S]*hint/);
    expect(() => s.setProgress({ steps: ['x'.repeat(81)], current: 0, done: false }, 't')).toThrow(/INVALID/);
    expect(() => s.setProgress({ steps: ['A', 'B'], current: 3, done: true }, 't')).toThrow(/PROGRESS_STEP_OUT_OF_RANGE/);
    expect(s.setProgress({ steps: ['A', 'B'], current: 1, done: true }, 't').current).toBe(2);
  });
});
