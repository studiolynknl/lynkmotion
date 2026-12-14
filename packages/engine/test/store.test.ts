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
});
