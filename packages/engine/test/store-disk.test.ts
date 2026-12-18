/**
 * The store and the disk it shares: a save that fails, files other processes write, the project lock,
 * import names, leftover temporary files, and the background work only long-lived openers start.
 */
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import fsp from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { CUTOUT_PROVIDERS, cutoutMedia, probe, ProjectStore } from '../src/index.ts';
import { removeTempDirs, tempDir, testMedia } from './fixtures.ts';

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

describe('two imports of files with the same name', () => {
  /** Make copies, links and renames wait a moment, so both imports choose a name before either file is there. */
  function slowCopies(): () => void {
    const { copyFile, link, rename } = fsp;
    const later = <A extends unknown[], R>(fn: (...a: A) => Promise<R>) => (async (...a: A) => {
      await new Promise((r) => setTimeout(r, 100));
      return fn(...a);
    });
    fsp.copyFile = later(copyFile) as typeof fsp.copyFile;
    fsp.link = later(link) as typeof fsp.link;
    fsp.rename = later(rename) as typeof fsp.rename;
    syncBuiltinESMExports();
    return () => {
      Object.assign(fsp, { copyFile, link, rename });
      syncBuiltinESMExports();
    };
  }

  for (const move of [false, true]) {
    it(`each get a file of their own (${move ? 'moved' : 'copied'})`, async () => {
      const dir = tempDir();
      const s = await ProjectStore.init(join(dir, 'p'), { name: 'Twee' });
      const m = testMedia();
      for (const [sub, file] of [['a', m.talk], ['b', m.wide]]) {
        mkdirSync(join(dir, sub));
        copyFileSync(file, join(dir, sub, 'IMG_0001.mp4'));
      }
      const restore = slowCopies();
      let assets;
      try {
        assets = await Promise.all(['a', 'b'].map((sub) => s.importMedia(join(dir, sub, 'IMG_0001.mp4'), { analyze: false, move })));
      } finally {
        restore();
      }
      expect(new Set(assets.map((a) => a.path)).size).toBe(2);
      // each file in media/ is the one its asset was probed from
      for (const a of assets) expect((await probe(s.mediaPath(a))).width).toBe(a.probe.width);
      await s.close();
    });
  }
});

it('a moved import whose source cannot be removed ends with one file in media/', async () => {
  const dir = tempDir();
  const s = await ProjectStore.init(join(dir, 'p'), { name: 'Vast' });
  const src = join(dir, 'upload.mp4');
  copyFileSync(testMedia().talk, src);
  // the source is held open (Windows: a scanner): removing it fails once
  const { rm } = fsp;
  let refused = 0;
  fsp.rm = (async (path: string, ...rest: unknown[]) => {
    if (String(path) === src && refused++ === 0) throw Object.assign(new Error(`EBUSY: resource busy or locked, unlink '${src}'`), { code: 'EBUSY' });
    return (rm as (...x: unknown[]) => Promise<void>)(path, ...rest);
  }) as typeof fsp.rm;
  syncBuiltinESMExports();
  let asset;
  try {
    asset = await Promise.race([
      s.importMedia(src, { analyze: false, move: true }),
      new Promise<never>((_, reject) => setTimeout(() => reject(new Error('the import did not end')), 5000)),
    ]);
  } finally {
    fsp.rm = rm;
    syncBuiltinESMExports();
  }
  expect(refused).toBe(1);
  expect(asset.path).toBe('media/upload.mp4');
  expect(readdirSync(s.paths.media)).toEqual(['upload.mp4']);
  await s.close();
});

describe('the project lock', () => {
  const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
  /** Run `fn` holding the store's lock (the private withLock every edit uses). */
  const locked = (s: ProjectStore, fn: () => Promise<void>) => (s as unknown as { withLock(f: () => Promise<void>): Promise<void> }).withLock(fn);

  it('is left alone when it is no longer ours at the end of an edit', async () => {
    const dir = tempDir();
    const s = await ProjectStore.init(dir, { name: 'Slot' });
    // another process took the lock while this edit ran (it thought ours was stale)
    s.on('change', () => writeFileSync(s.paths.lock, '424242'));
    expect((await s.apply([{ op: 'marker.add', t: 1 }], { source: 'test' })).ok).toBe(true);
    expect(existsSync(s.paths.lock) && readFileSync(s.paths.lock, 'utf8')).toBe('424242');
    await s.close();
  });

  it('is stolen from a dead process by one waiter only', async () => {
    const dir = tempDir();
    const a = await ProjectStore.init(dir, { name: 'Slot' });
    const b = await ProjectStore.open(dir);
    writeFileSync(a.paths.lock, '999999');
    const old = new Date(Date.now() - 60_000);
    utimesSync(a.paths.lock, old, old);
    // the second look at the lock is slow: that waiter acts on what it saw, after the first has taken the lock
    const { stat } = fsp;
    let looks = 0;
    fsp.stat = (async (path: string, ...rest: unknown[]) => {
      const st = await (stat as (...x: unknown[]) => Promise<unknown>)(path, ...rest);
      if (String(path) === a.paths.lock && ++looks === 2) await sleep(100);
      return st;
    }) as typeof fsp.stat;
    syncBuiltinESMExports();
    let inside = 0;
    let most = 0;
    const work = async () => {
      most = Math.max(most, ++inside);
      await sleep(250);
      inside--;
    };
    try {
      await Promise.all([locked(a, work), locked(b, work)]);
    } finally {
      fsp.stat = stat;
      syncBuiltinESMExports();
    }
    expect(most).toBe(1);
    expect(existsSync(a.paths.lock)).toBe(false);
    await a.close();
    await b.close();
  });
});

describe('background work when a project opens', () => {
  /** A project with a "Ruis weg" clip whose cleaned audio is not made yet, and music analysed before beat detection. */
  async function project() {
    const dir = tempDir();
    const s = await ProjectStore.init(join(dir, 'p'), { name: 'Achtergrond' });
    const m = await s.importMedia(testMedia().music);
    const { beats: _b, bpm: _p, ...old } = s.analysis[m.id];
    writeFileSync(s.paths.analysis(m.id), JSON.stringify(old, null, 2));
    const clip = { type: 'audio' as const, mediaId: m.id, start: 0, duration: 2, denoise: true };
    expect((await s.apply([{ op: 'clip.add', trackId: s.project.tracks[2].id, clip }], { source: 'test' })).ok).toBe(true);
    await s.close();
    rmSync(s.paths.denoised(m.id), { force: true });
    return { dir: s.dir, m };
  }
  const beatsOnDisk = (s: ProjectStore, id: string) => 'beats' in JSON.parse(readFileSync(s.paths.analysis(id), 'utf8'));

  it('is not started by a short command, nor by its edits', async () => {
    const { dir, m } = await project();
    const s = await ProjectStore.open(dir);
    expect(s.background).toBe(false);
    expect(s.denoisingIds).toEqual([]);
    await s.apply([{ op: 'marker.add', t: 1 }], { source: 'cli' });
    expect(s.denoisingIds).toEqual([]);
    await new Promise((r) => setTimeout(r, 300));
    expect(beatsOnDisk(s, m.id)).toBe(false);
    await s.close();
    // asked for, it still runs: an export waits for the cleaned audio it needs
    const again = await ProjectStore.open(dir);
    expect(await again.ensureDenoised(m.id)).toBe(true);
    await again.close();
  });

  it('is started by a long-lived opener (the studio, lynk mcp)', async () => {
    const { dir, m } = await project();
    const s = await ProjectStore.open(dir, { background: true });
    expect(s.background).toBe(true);
    expect(s.denoisingIds).toEqual([m.id]);
    await expect.poll(() => beatsOnDisk(s, m.id), { timeout: 20_000 }).toBe(true);
    await expect.poll(() => s.denoised.has(m.id), { timeout: 20_000 }).toBe(true);
    await s.close();
  });
});

describe('temporary files', () => {
  it('the cut-out download is removed once it is imported', async () => {
    const dir = tempDir();
    const s = await ProjectStore.init(join(dir, 'p'), { name: 'Uitsnede' });
    const photo = await s.importMedia(testMedia().logo, { analyze: false });
    let made = '';
    CUTOUT_PROVIDERS.fake = {
      name: 'fake', description: 'test', requires: '', kinds: ['image'],
      async cutout(_input, outDir) {
        mkdirSync(outDir, { recursive: true });
        made = join(outDir, 'logo-cutout.png');
        copyFileSync(testMedia().logo, made);
        return { file: made, mode: 'alpha' };
      },
    };
    try {
      const r = await cutoutMedia(s, photo.id, 'fake');
      expect(existsSync(s.mediaPath(r.asset))).toBe(true);
      expect(existsSync(made)).toBe(false);
    } finally {
      delete CUTOUT_PROVIDERS.fake;
    }
    await s.close();
  });

  it('left by a crash are removed after a day, when a long-lived opener opens the project', async () => {
    const dir = tempDir();
    const s = await ProjectStore.init(join(dir, 'p'), { name: 'Opruimen' });
    await s.close();
    const day = new Date(Date.now() - 25 * 3600_000);
    const tag = Math.random().toString(36).slice(2, 8);
    const made = {
      oldTmp: join(s.paths.tmp, 'export-old'), newTmp: join(s.paths.tmp, 'export-new'), oldFile: join(s.paths.tmp, 'talk.mp3'),
      oldFaces: join(tmpdir(), `lynk-faces-${tag}old`), newFaces: join(tmpdir(), `lynk-faces-${tag}new`),
    };
    for (const [key, path] of Object.entries(made)) {
      if (key === 'oldFile') writeFileSync(path, 'x');
      else {
        mkdirSync(path, { recursive: true });
        writeFileSync(join(path, '000001.jpg'), 'x');
      }
      if (key.startsWith('old')) utimesSync(path, day, day);
    }
    try {
      // a short command leaves them
      await (await ProjectStore.open(s.dir)).close();
      expect(Object.values(made).every((p) => existsSync(p))).toBe(true);
      const studio = await ProjectStore.open(s.dir, { background: true });
      await expect.poll(() => existsSync(made.oldTmp) || existsSync(made.oldFile) || existsSync(made.oldFaces)).toBe(false);
      expect(existsSync(made.newTmp)).toBe(true);
      expect(existsSync(made.newFaces)).toBe(true);
      await studio.close();
    } finally {
      for (const p of [made.oldFaces, made.newFaces]) rmSync(p, { recursive: true, force: true });
    }
  });
});
