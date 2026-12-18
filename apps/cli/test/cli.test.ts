import { execFile } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import fsp from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { describe, expect, it } from 'vitest';
import { tempDir, testMedia } from '../../../packages/engine/test/fixtures.ts';
import { opsInputSource, Workspace } from '../src/actions.ts';
import { ProjectStore } from '@lynkmotion/engine';

const BIN = resolve(import.meta.dirname, '..', 'bin', 'lynk.mjs');
const pexec = promisify(execFile);

async function lynk(...args: string[]): Promise<{ code: number; stdout: string; stderr: string }> {
  try {
    const r = await pexec(process.execPath, [BIN, ...args], { maxBuffer: 64 * 1024 * 1024 });
    return { code: 0, stdout: r.stdout, stderr: r.stderr };
  } catch (e) {
    const err = e as { code: number; stdout: string; stderr: string };
    return { code: err.code, stdout: err.stdout, stderr: err.stderr };
  }
}

describe('lynk ops input', () => {
  it('says usage instead of waiting on a terminal when no ops were given', () => {
    expect(opsInputSource(undefined, undefined, true)).toBe('usage');
    expect(opsInputSource(undefined, undefined, false)).toBe('stdin');
    expect(opsInputSource('-', undefined, true)).toBe('stdin');
    expect(opsInputSource('[]', undefined, true)).toBe('arg');
    expect(opsInputSource(undefined, 'ops.json', true)).toBe('file');
  });
});

describe('a short command', () => {
  it('opens the project without starting background work (noise removal, beats)', async () => {
    const dir = tempDir();
    const s = await ProjectStore.init(dir, { name: 'Kort' });
    const m = await s.importMedia(testMedia().music, { analyze: false });
    await s.apply([{ op: 'clip.add', trackId: s.project.tracks[2].id, clip: { type: 'audio', mediaId: m.id, start: 0, duration: 2, denoise: true } }]);
    await s.close();
    const ws = new Workspace();
    const store = await ws.open(dir);
    expect(store.background).toBe(false);
    expect(store.denoisingIds).toEqual([]);
    await ws.close();
  });
});

describe('a workspace (lynk mcp) looking for what other processes wrote', () => {
  it('does so in turn with its edits, so an edit never builds on a transcript it is replacing', async () => {
    const dir = tempDir();
    const words = (second: string) => ({
      format: 'lynkmotion.transcript' as const, version: 1 as const, mediaId: 'm_talk', provider: 'test', language: 'nl',
      words: [{ id: 'w1', text: 'hallo', start: 0, end: 0.3 }, { id: 'w2', text: second, start: 0.4, end: 0.7 }],
    });
    const studio = await ProjectStore.init(dir, { name: 'Woorden' });
    await studio.saveTranscript('m_talk', words('wereld'));
    const ws = new Workspace(dir);
    const mcp = await ws.open();
    // the studio saves a newer transcript; the MCP's next look reads it slowly
    await studio.saveTranscript('m_talk', words('iedereen'));
    const file = mcp.paths.transcript('m_talk');
    const { readFile } = fsp;
    let reading!: () => void;
    const started = new Promise<void>((r) => { reading = r; });
    fsp.readFile = (async (path: string, ...rest: unknown[]) => {
      const text = await (readFile as (...x: unknown[]) => Promise<unknown>)(path, ...rest);
      if (String(path) === file) {
        reading();
        await new Promise((r) => setTimeout(r, 300));
      }
      return text;
    }) as typeof fsp.readFile;
    syncBuiltinESMExports();
    try {
      const looking = ws.open();
      await started;
      // another tool call edits the transcript meanwhile
      const edit = mcp.apply([{ op: 'transcript.editWord', mediaId: 'm_talk', wordId: 'w1', text: 'dag' }], { source: 'mcp' });
      await Promise.all([looking, edit]);
    } finally {
      fsp.readFile = readFile;
      syncBuiltinESMExports();
    }
    const disk = JSON.parse(readFileSync(file, 'utf8')) as { words: { text: string }[] };
    expect(disk.words.map((w) => w.text)).toEqual(['dag', 'iedereen']);
    expect(mcp.transcripts.m_talk.words.map((w) => w.text)).toEqual(['dag', 'iedereen']);
    await ws.close();
    await studio.close();
  });
});

describe('lynk CLI', () => {
  it('init → import → ops → context → undo → validate', async () => {
    const dir = join(tempDir(), 'reel');
    const init = await lynk('init', dir, '--name', 'CLI reel');
    expect(init.code).toBe(0);
    expect(existsSync(join(dir, 'project.json'))).toBe(true);

    const imp = await lynk('import', dir, testMedia().talk, '--json');
    expect(imp.code).toBe(0);
    const asset = JSON.parse(imp.stdout)[0];
    expect(asset.id).toMatch(/^m_/);
    expect(existsSync(join(dir, 'analysis', `${asset.id}.json`))).toBe(true);

    const project = JSON.parse(readFileSync(join(dir, 'project.json'), 'utf8'));
    const main = project.tracks[0].id;
    const ops = JSON.stringify([{ op: 'clip.add', trackId: main, clip: { type: 'video', mediaId: asset.id, start: 0, duration: 4 } }]);
    const add = await lynk('ops', dir, ops, '--json');
    expect(add.code).toBe(0);
    const res = JSON.parse(add.stdout);
    expect(res.ok).toBe(true);
    expect(res.created[0]).toMatch(/^c_/);

    const ctx = await lynk('context', dir);
    expect(ctx.code).toBe(0);
    expect(ctx.stdout).toContain(res.created[0]);
    expect(ctx.stdout).toContain('CLI reel');
    // a range, as MCP's get_context takes it: the clips stay whole
    const part = await lynk('context', dir, '--from', '0:01', '--to', '2');
    expect(part.code).toBe(0);
    expect(part.stdout).toContain(res.created[0]);

    // ops from a file, with an atomic failure that names the op and a hint
    const bad = join(dir, 'bad.json');
    writeFileSync(bad, JSON.stringify({ ops: [{ op: 'project.update', name: 'X' }, { op: 'clip.add', trackId: main, clip: { type: 'video', mediaId: asset.id, start: 1, duration: 1 } }] }));
    const fail = await lynk('ops', dir, '--file', bad);
    expect(fail.code).toBe(1);
    expect(fail.stderr).toContain('CLIP_OVERLAP');
    expect(fail.stderr).toMatch(/op 1/i);
    expect(JSON.parse(readFileSync(join(dir, 'project.json'), 'utf8')).name).toBe('CLI reel');

    const undo = await lynk('undo', dir);
    expect(undo.code).toBe(0);
    expect(JSON.parse(readFileSync(join(dir, 'project.json'), 'utf8')).tracks[0].clips).toHaveLength(0);
    const redo = await lynk('redo', dir);
    expect(redo.code).toBe(0);
    expect(JSON.parse(readFileSync(join(dir, 'project.json'), 'utf8')).tracks[0].clips).toHaveLength(1);

    const val = await lynk('validate', dir);
    expect(val.code).toBe(0);
    expect(val.stdout).toMatch(/valid/i);
  });

  it('keeps hand-corrected transcripts unless --force is given', async () => {
    const dir = join(tempDir(), 'tr');
    await lynk('init', dir);
    const id = JSON.parse((await lynk('import', dir, testMedia().talk, '--json', '--no-analyze')).stdout)[0].id;
    writeFileSync(join(dir, 'a.srt'), '1\n00:00:00,500 --> 00:00:01,500\nHallo daar\n');
    writeFileSync(join(dir, 'b.srt'), '1\n00:00:00,500 --> 00:00:01,500\nTotaal anders\n');
    expect((await lynk('transcribe', dir, id, '--from', join(dir, 'a.srt'))).code).toBe(0);
    const words = () => JSON.parse(readFileSync(join(dir, 'transcripts', `${id}.json`), 'utf8')).words.map((w: { text: string }) => w.text);

    const all = await lynk('transcribe', dir, 'all', '--json');
    expect(all.code).toBe(0);
    expect(JSON.parse(all.stdout)).toMatchObject([{ mediaId: id, skipped: true, words: 2 }]);

    const again = await lynk('transcribe', dir, id, '--from', join(dir, 'b.srt'));
    expect(again.code).not.toBe(0);
    expect(again.stderr).toMatch(/already has a transcript.*--force/s);
    expect(words()).toEqual(['Hallo', 'daar']);

    expect((await lynk('transcribe', dir, id, '--from', join(dir, 'b.srt'), '--force')).code).toBe(0);
    expect(words()).toEqual(['Totaal', 'anders']);
  });

  it('reports schema errors in a hand-edited project.json', async () => {
    const dir = join(tempDir(), 'p');
    await lynk('init', dir);
    const p = JSON.parse(readFileSync(join(dir, 'project.json'), 'utf8'));
    p.settings.fps = 'thirty';
    writeFileSync(join(dir, 'project.json'), JSON.stringify(p));
    const val = await lynk('validate', dir);
    expect(val.code).toBe(1);
    expect(val.stderr).toContain('settings.fps');
  });

  it('prints the reference and the presets', async () => {
    const ref = await lynk('reference', 'ops');
    expect(ref.stdout).toContain('`clip.add`');
    expect(ref.stdout).toContain('CLIP_OVERLAP');
    const pre = await lynk('presets');
    expect(pre.stdout).toContain('tiktok');
    expect(pre.stdout).toContain('whatsapp');
  });

  it('renders a frame and exports an mp4', async () => {
    const dir = join(tempDir(), 'p');
    await lynk('init', dir, '--width', '540', '--height', '960');
    const p = JSON.parse(readFileSync(join(dir, 'project.json'), 'utf8'));
    await lynk('ops', dir, JSON.stringify([{ op: 'clip.add', trackId: p.tracks[1].id, clip: { type: 'text', text: 'Hi CLI', start: 0, duration: 1 } }]));
    const png = join(dir, 'f.png');
    const fr = await lynk('frame', dir, '0.5', '-o', png);
    expect(fr.code).toBe(0);
    expect(readFileSync(png).subarray(1, 4).toString()).toBe('PNG');
    const out = join(dir, 'out.mp4');
    const ex = await lynk('export', dir, '--preset', 'tiktok', '-o', out, '--json');
    expect(ex.code).toBe(0);
    const r = JSON.parse(ex.stdout);
    expect(r.file).toBe(out);
    expect(r.size).toBeGreaterThan(1000);
    expect(existsSync(out)).toBe(true);
  });

  it('lynk progress prints the stored progress as json', async () => {
    const dir = join(tempDir(), 'reel');
    await lynk('init', dir);
    const first = await lynk('progress', dir, '--steps', 'Cut|Captions|Export', '--current', '0');
    expect(first.code).toBe(0);
    expect(JSON.parse(first.stdout)).toMatchObject({ steps: ['Cut', 'Captions', 'Export'], current: 0, done: false, source: 'cli' });
    const bad = await lynk('progress', dir, '--current', '5');
    expect(bad.code).toBe(1);
    expect(bad.stderr).toContain('PROGRESS_STEP_OUT_OF_RANGE');
    const empty = await lynk('progress', dir, '--steps', ' | ', '--current', '0');
    expect(empty.code).toBe(1);
    expect(empty.stderr).toContain('INVALID');
    const nan = await lynk('progress', dir, '--current', 'abc');
    expect(nan.code).toBe(1);
    expect(nan.stderr).toContain('INVALID');
    const next = await lynk('progress', dir, '--current', '2', '--done', '--eta', '10');
    expect(JSON.parse(next.stdout)).toMatchObject({ steps: ['Cut', 'Captions', 'Export'], current: 3, done: true, etaSeconds: 10 });
    const after = await lynk('progress', dir, '--current', '0');
    expect(after.code).toBe(1);
    expect(after.stderr).toContain('PROGRESS_PLAN_DONE');
  });
});
