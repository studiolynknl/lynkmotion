/**
 * Media analysis on import: one decode of the source for the proxy, scenes, filmstrip, loudness,
 * silences and waveform, with the same results as the separate passes it replaces.
 */
import * as childProcess from 'node:child_process';
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { MediaAsset } from '@lynkmotion/core';
import { analyzeMedia, detectScenes, detectSilences, makeFilmstrip, measureLoudness, probe, waveformPeaks } from '../src/index.ts';
import { tempDir, testMedia } from './fixtures.ts';

vi.mock('node:child_process', async (orig) => {
  const real = await orig<typeof import('node:child_process')>();
  return { ...real, spawn: vi.fn(real.spawn) };
});

afterEach(() => { vi.mocked(childProcess.spawn).mockClear(); });

async function assetOf(file: string): Promise<MediaAsset> {
  const { kind, ...p } = await probe(file);
  return { id: 'm_test', kind, path: file, name: 'test', probe: p };
}

function cachePaths(dir: string) {
  return { proxy: join(dir, 'proxy.mp4'), waveform: join(dir, 'wave.json'), filmstrip: join(dir, 'strip.jpg'), filmstripMeta: join(dir, 'strip.json') };
}

/** Every FFmpeg process spawned since the last clear that read `file`. */
function decodesOf(file: string) {
  return vi.mocked(childProcess.spawn).mock.calls.filter(([bin, args]) => /ffmpeg/.test(String(bin)) && (args as string[]).includes(file));
}

/** The analysis as the separate passes (one decode each) made it before. */
async function separately(asset: MediaAsset, file: string, dir: string) {
  const loudness = asset.probe.hasAudio ? await measureLoudness(file) : undefined;
  const noise = Math.max(-55, Math.min(-30, Math.round((loudness?.integrated ?? -23) - 20)));
  return {
    loudness,
    silences: asset.probe.hasAudio ? await detectSilences(file, noise, 0.25, asset.probe.duration) : [],
    scenes: asset.kind === 'video' ? await detectScenes(file) : [],
    peaks: asset.probe.hasAudio ? await waveformPeaks(file) : undefined,
    filmstrip: asset.kind === 'video' ? await makeFilmstrip(file, asset.probe.duration, join(dir, 'old-strip.jpg')) : undefined,
  };
}

describe('media analysis', () => {
  it('decodes the video once for proxy, scenes and filmstrip', async () => {
    const file = testMedia().talk;
    const dir = tempDir();
    const paths = cachePaths(dir);
    const asset = await assetOf(file);
    vi.mocked(childProcess.spawn).mockClear();
    await analyzeMedia(asset, file, paths);
    // two FFmpeg processes read the source, side by side: one decodes the video (and the proxy's sound),
    // the other only the audio, for loudness, silences and the waveform
    const decodes = decodesOf(file).map(([, args]) => args as string[]);
    expect(decodes).toHaveLength(2);
    const video = decodes.filter((a) => a.join(' ').includes('[0:v:0]'));
    expect(video).toHaveLength(1);
    expect(video[0].join(' ')).toMatch(/split=3/);
    expect(decodes.filter((a) => !a.join(' ').includes('[0:v:0]'))[0].join(' ')).toMatch(/ebur128.*silencedetect/);
    for (const f of Object.values(paths)) expect(existsSync(f), f).toBe(true);
  });

  it('decodes audio-only media once for loudness, silences and waveform', async () => {
    const file = testMedia().music;
    const dir = tempDir();
    const asset = await assetOf(file);
    vi.mocked(childProcess.spawn).mockClear();
    const a = await analyzeMedia(asset, file, cachePaths(dir));
    expect(decodesOf(file)).toHaveLength(1);
    expect(a.loudness?.integrated).toBeLessThan(0);
    expect(existsSync(join(dir, 'proxy.mp4'))).toBe(false);
  });

  it('finds the same scenes, silences, loudness, waveform and filmstrip as the separate passes', async () => {
    const m = testMedia();
    const dir = tempDir();
    // a cut from one picture to another (a scene change) and a tone that ends in silence
    const cut = join(dir, 'cut.mp4');
    execFileSync('ffmpeg', ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'testsrc2=size=640x360:rate=25:duration=2', '-f', 'lavfi', '-i', 'color=c=red:size=640x360:rate=25:duration=2',
      '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=44100:duration=4', '-filter_complex', "[0:v][1:v]concat=n=2:v=1:a=0[v];[2:a]volume=enable='gt(t,3.2)':volume=0,aformat=channel_layouts=stereo[a]",
      '-map', '[v]', '-map', '[a]', '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p', '-c:a', 'aac', cut]);
    for (const file of [m.talk, m.wide, m.rotated, m.music, cut]) {
      const asset = await assetOf(file);
      const paths = cachePaths(join(dir, String(Math.random()).slice(2)));
      const now = await analyzeMedia(asset, file, paths);
      const before = await separately(asset, file, dir);
      expect(now.loudness, file).toEqual(before.loudness);
      expect(now.scenes, file).toEqual(before.scenes);
      // a silence that runs to the end: the old pass took the end from FFmpeg's last frame, this one from the decoded samples
      expect(now.silences.length, file).toBe(before.silences.length);
      now.silences.forEach((s, i) => {
        expect(s.start, file).toBe(before.silences[i].start);
        expect(Math.abs(s.end - before.silences[i].end), file).toBeLessThanOrEqual(0.002);
      });
      if (before.peaks) expect(JSON.parse(readFileSync(paths.waveform, 'utf8')), file).toEqual({ perSecond: 100, peaks: before.peaks });
      else expect(existsSync(paths.waveform), file).toBe(false);
      if (before.filmstrip) {
        expect(JSON.parse(readFileSync(paths.filmstripMeta, 'utf8')), file).toEqual(before.filmstrip);
        expect(readFileSync(paths.filmstrip).equals(readFileSync(join(dir, 'old-strip.jpg'))), file).toBe(true);
      }
    }
    expect((await analyzeMedia(await assetOf(cut), cut, cachePaths(join(dir, 'c')))).scenes).toHaveLength(1);
  });

  it('fails with FFmpeg\'s reason on a corrupt file', async () => {
    const dir = tempDir();
    const file = testMedia().talk;
    const asset = await assetOf(file);
    const broken = join(dir, 'broken.mp4');
    execFileSync('sh', ['-c', `head -c 4000 "${file}" > "${broken}"`]);
    await expect(analyzeMedia(asset, broken, cachePaths(dir))).rejects.toThrow(/ffmpeg failed/);
  });
});
