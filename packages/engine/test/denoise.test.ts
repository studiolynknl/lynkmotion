/** "Ruis weg": the cleaned audio file of a media, its store job and what a missing file does. */
import { execFileSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { aacStallLimit, denoiseAudio, type FfmpegRunner, ProjectStore } from '../src/index.ts';
import { removeTempDirs, tempDir } from './fixtures.ts';

afterAll(removeTempDirs);

/** Mean RMS (dB) of what is left above 3 kHz: the tone sits at 1 kHz, so this band is noise only. */
function noiseFloor(file: string): number {
  const r = execFileSync('ffmpeg', ['-v', 'error', '-i', file, '-af', 'highpass=f=3000,asetnsamples=n=4800:p=0,astats=metadata=1:reset=1,ametadata=print:key=lavfi.astats.Overall.RMS_level:file=-', '-f', 'null', '-']).toString();
  const levels = [...r.matchAll(/RMS_level=(-?[\d.]+|-inf)/g)].map((m) => (m[1] === '-inf' ? -120 : Number(m[1])));
  return levels.reduce((x, y) => x + y, 0) / levels.length;
}

/** A 1 kHz tone with white noise over it, 4 s, as an m4a. */
function noisyTone(dir: string): string {
  const f = join(dir, 'noisy.m4a');
  execFileSync('ffmpeg', ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'sine=frequency=1000:sample_rate=48000:duration=4', '-f', 'lavfi', '-i', 'anoisesrc=color=white:amplitude=0.05:sample_rate=48000:duration=4',
    '-filter_complex', '[0:a]volume=-12dB[t];[t][1:a]amix=inputs=2:normalize=0', '-ac', '1', '-c:a', 'aac', '-b:a', '256k', f]);
  return f;
}

describe('denoiseAudio', () => {
  it('lowers the noise floor by at least 6 dB and leaves no temp file', async () => {
    const dir = tempDir();
    const src = noisyTone(dir);
    const out = join(dir, 'out', 'clean.m4a');
    await denoiseAudio(src, out);
    expect(existsSync(out)).toBe(true);
    expect(readdirSync(join(dir, 'out'))).toEqual(['clean.m4a']);
    expect(noiseFloor(src) - noiseFloor(out)).toBeGreaterThanOrEqual(6);
  });
});

describe('denoiseAudio with an AAC encoder that stalls', () => {
  it('stops an encode whose output stands still and encodes again with the fast coder', async () => {
    // FFmpeg 9.1's AAC encoder can loop forever on a frame, reporting the same progress all the while
    const runs: string[][] = [];
    const run: FfmpegRunner = (args, opts = {}) => new Promise((resolve, reject) => {
      runs.push(args);
      const out = args.at(-1)!;
      if (runs.length === 2) {
        writeFileSync(out, 'cleaned');
        return resolve(undefined);
      }
      const timer = setInterval(() => opts.onStdout?.(Buffer.from('frame=0\ntotal_size=48\nout_time_us=234667\nprogress=continue\n')), 2);
      opts.signal?.addEventListener('abort', () => { clearInterval(timer); reject(opts.signal!.reason); }, { once: true });
    });
    const limit = aacStallLimit.reports;
    aacStallLimit.reports = 4;
    try {
      const out = join(tempDir(), 'clean.m4a');
      await denoiseAudio('voice.wav', out, undefined, run);
      expect(runs).toHaveLength(2);
      expect(runs[1].join(' ')).toContain('-c:a aac -aac_coder fast -b:a 192k');
      expect(readFileSync(out, 'utf8')).toBe('cleaned');
    } finally {
      aacStallLimit.reports = limit;
    }
  });
});

describe('ensureDenoised', () => {
  async function withMedia() {
    const dir = tempDir();
    const s = await ProjectStore.init(dir, { name: 'Denoise' });
    const m = await s.importMedia(noisyTone(dir), { analyze: false });
    return { s, m };
  }

  it('emits running then done, writes the file, and runs once per media', async () => {
    const { s, m } = await withMedia();
    const events: string[] = [];
    s.on('denoise', (e: { mediaId: string; status: string }) => events.push(`${e.mediaId}:${e.status}`));
    const [a, b] = [s.ensureDenoised(m.id), s.ensureDenoised(m.id)];
    expect(s.denoisingIds).toEqual([m.id]);
    expect(await a).toBe(true);
    expect(await b).toBe(true);
    expect(events).toEqual([`${m.id}:running`, `${m.id}:done`]);
    expect(existsSync(s.paths.denoised(m.id))).toBe(true);
    expect(s.denoised.has(m.id)).toBe(true);
    // a finished file is not made again
    expect(await s.ensureDenoised(m.id)).toBe(true);
    expect(events).toHaveLength(2);
    await s.close();
  });

  it('reports an error and returns false when FFmpeg fails, leaving no file', async () => {
    const { s, m } = await withMedia();
    const events: { status: string; error?: string }[] = [];
    s.on('denoise', (e) => events.push(e));
    const ok = await s.ensureDenoised(m.id, async () => { throw new Error('ffmpeg failed (stub)'); });
    expect(ok).toBe(false);
    expect(events.map((e) => e.status)).toEqual(['running', 'error']);
    expect(events[1].error).toContain('stub');
    expect(existsSync(s.paths.denoised(m.id))).toBe(false);
    expect(s.denoised.has(m.id)).toBe(false);
    await s.close();
  });

  it('does nothing for media without audio', async () => {
    const dir = tempDir();
    const s = await ProjectStore.init(dir, { name: 'Silent' });
    const events: unknown[] = [];
    s.on('denoise', (e) => events.push(e));
    s.project.media.push({ id: 'm_mute', kind: 'video', path: 'x.mp4', name: 'x', probe: { duration: 1, hasAudio: false } } as never);
    expect(await s.ensureDenoised('m_mute')).toBe(false);
    expect(events).toEqual([]);
    await s.close();
  });

  it('stops a running denoise when the store closes, without an error event', async () => {
    const { s, m } = await withMedia();
    const events: string[] = [];
    s.on('denoise', (e: { status: string }) => events.push(e.status));
    let seen: AbortSignal | undefined;
    const run = (_args: string[], o?: { signal?: AbortSignal }) => new Promise<void>((_, reject) => {
      seen = o?.signal;
      if (seen?.aborted) return reject(new Error('aborted'));
      o?.signal?.addEventListener('abort', () => reject(new Error('aborted')));
    });
    // the stub starts after the first await in denoiseAudio, so close() lands before or during it
    const job = s.ensureDenoised(m.id, run);
    await new Promise((r) => setTimeout(r, 50));
    expect(seen).toBeDefined();
    await s.close();
    expect(await job).toBe(false);
    expect(seen?.aborted).toBe(true);
    expect(events).toEqual(['running']);
  });
});

describe('when a store opened for background work starts noise removal', () => {
  const clipWith = (s: ProjectStore, mediaId: string) => ({ op: 'clip.add' as const, trackId: s.project.tracks[2].id, clip: { type: 'audio' as const, mediaId, start: 0, duration: 2, denoise: true } });

  it('starts it for an op that sets denoise, with no server involved (lynk mcp)', async () => {
    const dir = tempDir();
    const s = await ProjectStore.init(dir, { name: 'Op', background: true });
    const m = await s.importMedia(noisyTone(dir), { analyze: false });
    const runs: string[][] = [];
    s.denoiseRunner = async (args) => { runs.push(args); throw new Error('stub'); };
    expect((await s.apply([clipWith(s, m.id)])).ok).toBe(true);
    await expect.poll(() => runs.length).toBe(1);
    await s.close();
  });

  it('starts it when a project opens with such a clip', async () => {
    const dir = tempDir();
    const s = await ProjectStore.init(dir, { name: 'Open' });
    const m = await s.importMedia(noisyTone(dir), { analyze: false });
    s.denoiseRunner = async () => { throw new Error('stub'); };
    await s.apply([clipWith(s, m.id)]);
    await s.close();
    const again = await ProjectStore.open(dir, { background: true });
    // the store's state, not the file: the file is written a moment before the store marks it ready
    await expect.poll(() => again.denoised.has(m.id)).toBe(true);
    expect(existsSync(again.paths.denoised(m.id))).toBe(true);
    await again.close();
  });

  it('does not run FFmpeg again for a media it failed for, on later changes', async () => {
    const dir = tempDir();
    const s = await ProjectStore.init(dir, { name: 'Failed', background: true });
    const m = await s.importMedia(noisyTone(dir), { analyze: false });
    let runs = 0;
    const events: string[] = [];
    s.on('denoise', (e: { status: string }) => events.push(e.status));
    s.denoiseRunner = async () => { runs++; throw new Error('stub'); };
    await s.apply([clipWith(s, m.id)]);
    await expect.poll(() => events.includes('error')).toBe(true);
    for (let i = 0; i < 3; i++) await s.apply([{ op: 'project.update', settings: { background: `#00000${i}` } }]);
    expect(runs).toBe(1);
    expect(events).toEqual(['running', 'error']);
    await s.close();
  });

  it('tells when a file turns up or is gone, so the list the studio keeps stays true', async () => {
    const dir = tempDir();
    const s = await ProjectStore.init(dir, { name: 'Stale' });
    const m = await s.importMedia(noisyTone(dir), { analyze: false });
    expect(await s.ensureDenoised(m.id)).toBe(true);
    const events: string[] = [];
    s.on('denoise', (e: { status: string }) => events.push(e.status));
    // the file is gone: the list drops it (an error), and a new run starts
    s.denoiseRunner = async () => { throw new Error('stub'); };
    rmSync(s.paths.denoised(m.id));
    expect(await s.ensureDenoised(m.id)).toBe(false);
    expect(events).toEqual(['error', 'running', 'error']);
    expect(s.denoised.has(m.id)).toBe(false);
    // a file another process made turns up
    await denoiseAudio(s.mediaPath(m), s.paths.denoised(m.id));
    events.length = 0;
    expect(await s.ensureDenoised(m.id)).toBe(true);
    expect(events).toEqual(['done']);
    expect(s.denoised.has(m.id)).toBe(true);
    await s.close();
  });
});
