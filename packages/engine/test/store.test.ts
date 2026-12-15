import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { ProjectStore, probe } from '../src/index.ts';
import { tempDir, testMedia } from './fixtures.ts';

describe('ProjectStore', () => {
  it('init creates a project folder that open reads back', async () => {
    const dir = join(tempDir(), 'reel');
    const s = await ProjectStore.init(dir, { name: 'Reel' });
    expect(existsSync(join(dir, 'project.json'))).toBe(true);
    const s2 = await ProjectStore.open(dir);
    expect(s2.project.name).toBe('Reel');
    expect(s2.project.id).toBe(s.project.id);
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
