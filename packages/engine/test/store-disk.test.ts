/**
 * The store and the disk it shares: a save that fails, files other processes write, the project lock,
 * import names, leftover temporary files, and the background work only long-lived openers start.
 */
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { ProjectStore } from '../src/index.ts';
import { removeTempDirs, tempDir } from './fixtures.ts';

afterAll(removeTempDirs);

/** Put a folder where `file` is, so writing it fails (also as root); returns a function that puts the file back. */
function blockFile(file: string): () => void {
  const saved = readFileSync(file, 'utf8');
  rmSync(file);
  mkdirSync(file);
  return () => {
    rmSync(file, { recursive: true });
    writeFileSync(file, saved);
  };
}

const words = (mediaId: string, text: string) => ({
  format: 'lynkmotion.transcript' as const, version: 1 as const, mediaId, provider: 'test', language: 'nl',
  words: [{ id: 'w1', text, start: 0, end: 0.3 }],
});

describe('an edit whose save fails', () => {
  it('stays out of memory, and so out of the next save', async () => {
    const dir = tempDir();
    const s = await ProjectStore.init(dir, { name: 'Start' });
    const unblock = blockFile(s.paths.project);
    await expect(s.apply([{ op: 'project.update', name: 'Lost' }], { source: 'test' })).rejects.toThrow();
    expect(s.project.name).toBe('Start');
    expect(s.project.revision).toBe(0);
    expect(s.canUndo).toBe(false);
    unblock();
    expect((await s.apply([{ op: 'marker.add', t: 1 }], { source: 'test' })).ok).toBe(true);
    const disk = JSON.parse(readFileSync(s.paths.project, 'utf8'));
    expect(disk.name).toBe('Start');
    expect(disk.markers).toHaveLength(1);
    await s.close();
  });

  it('keeps the transcripts it changed as they were', async () => {
    const dir = tempDir();
    const s = await ProjectStore.init(dir, { name: 'Woorden' });
    s.project.media.push({ id: 'm_talk', kind: 'video', path: 'x.mp4', name: 'x', probe: { duration: 1, hasAudio: true } } as never);
    await s.saveTranscript('m_talk', words('m_talk', 'hallo'));
    const unblock = blockFile(s.paths.project);
    await expect(s.apply([{ op: 'transcript.editWord', mediaId: 'm_talk', wordId: 'w1', text: 'dag' }], { source: 'test' })).rejects.toThrow();
    expect(s.transcripts.m_talk.words[0].text).toBe('hallo');
    unblock();
    await s.close();
  });

  it('is not left behind by a failed undo or a failed undoTo', async () => {
    const dir = tempDir();
    const s = await ProjectStore.init(dir, { name: 'Start' });
    await s.apply([{ op: 'project.update', name: 'Een' }], { source: 'test' });
    await s.apply([{ op: 'project.update', name: 'Twee' }], { source: 'test' });
    const unblock = blockFile(s.paths.project);
    await expect(s.undo()).rejects.toThrow();
    expect(s.project.name).toBe('Twee');
    expect(s.project.revision).toBe(2);
    await expect(s.undoTo(0, 'test', 2)).rejects.toThrow();
    expect(s.project.name).toBe('Twee');
    expect(s.project.revision).toBe(2);
    unblock();
    // the history is whole: both steps can still be undone
    expect(await s.undo()).toBe(true);
    expect(s.project.name).toBe('Een');
    expect(JSON.parse(readFileSync(s.paths.project, 'utf8')).name).toBe('Een');
    expect(await s.undo()).toBe(true);
    expect(s.project.name).toBe('Start');
    await s.close();
  });
});

describe('transcripts and analysis another process writes', () => {
  const analysisOf = (mediaId: string, loudness: number) => ({
    format: 'lynkmotion.analysis', version: 1, mediaId, probe: { duration: 1, hasAudio: true }, silences: [], scenes: [], loudness: { integrated: loudness },
  });

  it('are picked up by reloadFromDisk, also when project.json did not change', async () => {
    const dir = tempDir();
    const mcp = await ProjectStore.init(dir, { name: 'Twee' });
    const studio = await ProjectStore.open(dir);
    const changes: { transcriptsChanged: string[] }[] = [];
    const analysed: unknown[] = [];
    mcp.on('change', (e) => changes.push(e));
    mcp.on('analysis', (e) => analysed.push(e));

    await studio.saveTranscript('m_talk', words('m_talk', 'hallo'));
    expect(await mcp.reloadFromDisk()).toBe(true);
    expect(mcp.transcripts.m_talk.words[0].text).toBe('hallo');
    expect(changes.at(-1)?.transcriptsChanged).toEqual(['m_talk']);
    // nothing new: nothing to tell
    expect(await mcp.reloadFromDisk()).toBe(false);

    // a newer transcript replaces the one held, so an edit here does not write the old words back
    await studio.saveTranscript('m_talk', words('m_talk', 'goedemorgen'));
    expect(await mcp.reloadFromDisk()).toBe(true);
    expect(mcp.transcripts.m_talk.words[0].text).toBe('goedemorgen');

    mkdirSync(studio.paths.analysisDir, { recursive: true });
    writeFileSync(studio.paths.analysis('m_talk'), JSON.stringify(analysisOf('m_talk', -16), null, 2));
    expect(await mcp.reloadFromDisk()).toBe(true);
    expect(mcp.analysis.m_talk.loudness?.integrated).toBe(-16);
    expect(analysed).toEqual([{ mediaId: 'm_talk', status: 'done' }]);

    // a transcript removed elsewhere is gone here too
    rmSync(studio.paths.transcript('m_talk'));
    expect(await mcp.reloadFromDisk()).toBe(true);
    expect(mcp.transcripts.m_talk).toBeUndefined();
    expect(await mcp.reloadFromDisk()).toBe(false);
    await mcp.close();
    await studio.close();
  });

  it('are not taken for news when this store wrote them', async () => {
    const dir = tempDir();
    const s = await ProjectStore.init(dir, { name: 'Zelf' });
    await s.saveTranscript('m_talk', words('m_talk', 'hallo'));
    const changes: unknown[] = [];
    s.on('change', (e) => changes.push(e));
    expect(await s.reloadFromDisk()).toBe(false);
    expect(changes).toEqual([]);
    await s.close();
  });

  it('include the removal of a transcript this store saved', async () => {
    const dir = tempDir();
    const mcp = await ProjectStore.init(dir, { name: 'Weg' });
    await mcp.saveTranscript('m_talk', words('m_talk', 'hallo'));
    rmSync(mcp.paths.transcript('m_talk'));
    expect(await mcp.reloadFromDisk()).toBe(true);
    expect(mcp.transcripts.m_talk).toBeUndefined();
    await mcp.close();
  });
});
