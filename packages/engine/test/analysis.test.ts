/**
 * Media analysis on import: one decode of the source for the proxy, scenes, filmstrip, loudness,
 * silences and waveform, with the same results as the separate passes it replaces.
 */
import * as childProcess from 'node:child_process';
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import type { MediaAsset } from '@lynkmotion/core';
import {
  analyzeMedia, audioGraph, beatsOf, detectScenes, detectSilences, makeFilmstrip, measureLoudness, parseSceneLog, parseSilenceLog, probe, waveformPeaks,
} from '../src/index.ts';
import { tempDir, testMedia } from './fixtures.ts';

vi.mock('node:child_process', async (orig) => {
  const real = await orig<typeof import('node:child_process')>();
  return { ...real, spawn: vi.fn(real.spawn) };
});

/**
 * FFmpeg behind a wrapper (set before the engine reads LYNK_FFMPEG) that drops the stderr lines matching
 * LYNK_TEST_DROP when that is set: a build whose log the combined pass cannot read.
 */
await vi.hoisted(async () => {
  if (process.platform === 'win32') return;
  const { mkdtempSync, writeFileSync, chmodSync, existsSync: exists } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join: joinPath } = await import('node:path');
  const real = (process.env.PATH ?? '').split(':').map((d) => joinPath(d, 'ffmpeg')).find((f) => exists(f)) ?? 'ffmpeg';
  const dir = mkdtempSync(joinPath(tmpdir(), 'lynk-ffwrap-'));
  const wrapper = joinPath(dir, 'ffmpeg');
  writeFileSync(wrapper, [
    '#!/bin/bash',
    `if [ -z "$LYNK_TEST_DROP" ]; then exec "${real}" "$@"; fi`,
    'set -o pipefail',
    `{ "${real}" "$@" 2>&1 1>&3 3>&- | { grep -v -E "$LYNK_TEST_DROP" || true; } 1>&2; } 3>&1`,
    '',
  ].join('\n'));
  chmodSync(wrapper, 0o755);
  process.env.LYNK_FFMPEG = wrapper;
});

afterEach(() => { vi.mocked(childProcess.spawn).mockClear(); });
// the wrapper's folder goes with the file's tests, as tempDir()'s do
afterAll(() => {
  const wrapper = process.env.LYNK_FFMPEG;
  if (wrapper && basename(dirname(wrapper)).startsWith('lynk-ffwrap-') && process.env.LYNK_KEEP_TEST_DIRS !== '1') rmSync(dirname(wrapper), { recursive: true, force: true });
});

/**
 * A limit for the FFmpeg runs the tests make themselves: they block the worker, so a run that stalls
 * would hang the whole file (the test timeout cannot fire) instead of failing with FFmpeg's output.
 */
const LIMIT = { timeout: 60_000 };

/** 16-bit mono WAV: a 5 ms 2 kHz click at 0.8 every `every` s from `first` s on, `seconds` long. */
function clickTrack(rate: number, seconds: number, first: number, every: number): Buffer {
  const n = rate * seconds;
  const data = Buffer.alloc(n * 2);
  for (let i = 0; i < n; i++) {
    const t = i / rate;
    const on = t >= first && (t - first) % every < 0.005;
    data.writeInt16LE(on ? Math.round(0.8 * 32767 * Math.sin(2 * Math.PI * 2000 * t)) : 0, i * 2);
  }
  const head = Buffer.alloc(44);
  head.write('RIFF', 0); head.writeUInt32LE(36 + data.length, 4); head.write('WAVE', 8);
  head.write('fmt ', 12); head.writeUInt32LE(16, 16); head.writeUInt16LE(1, 20); head.writeUInt16LE(1, 22);
  head.writeUInt32LE(rate, 24); head.writeUInt32LE(rate * 2, 28); head.writeUInt16LE(2, 32); head.writeUInt16LE(16, 34);
  head.write('data', 36); head.writeUInt32LE(data.length, 40);
  return Buffer.concat([head, data]);
}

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

  it('finds the beats of music in the same decode, and none for video', async () => {
    const dir = tempDir();
    // 120 BPM: a 5 ms 2 kHz click every 0.5 s from 0.25 s on, for 12 s
    const clicks = join(dir, 'clicks.m4a');
    const wav = join(dir, 'clicks.wav');
    writeFileSync(wav, clickTrack(48000, 12, 0.25, 0.5));
    execFileSync('ffmpeg', ['-v', 'error', '-nostdin', '-y', '-i', wav, '-c:a', 'aac', '-b:a', '192k', clicks], LIMIT);
    const asset = await assetOf(clicks);
    expect(asset.kind).toBe('audio');
    vi.mocked(childProcess.spawn).mockClear();
    const a = await analyzeMedia(asset, clicks, cachePaths(dir));
    expect(decodesOf(clicks)).toHaveLength(1);
    expect(Math.abs(a.bpm! - 120)).toBeLessThanOrEqual(2);
    const truth = Array.from({ length: 24 }, (_, i) => 0.25 + i * 0.5);
    expect(truth.filter((t) => a.beats!.some((b) => Math.abs(b - t) <= 0.03)).length).toBeGreaterThanOrEqual(22);
    // the step on its own (for analyses made before it) finds the same
    expect(await beatsOf(clicks)).toEqual({ beats: a.beats, bpm: a.bpm });
    // a steady tone has no pulse: no beats, and the step has run (it is not run again)
    const tone = await analyzeMedia(await assetOf(testMedia().music), testMedia().music, cachePaths(join(dir, 't')));
    expect(tone.beats).toEqual([]);
    expect(tone).not.toHaveProperty('bpm');
    const video = await analyzeMedia(await assetOf(testMedia().talk), testMedia().talk, cachePaths(join(dir, 'v')));
    expect(video).not.toHaveProperty('beats');
    expect(video).not.toHaveProperty('bpm');
  });

  it('finds the same scenes, silences, loudness, waveform and filmstrip as the separate passes', async () => {
    const m = testMedia();
    const dir = tempDir();
    // a cut from one picture to another (a scene change) and a tone that ends in silence
    const cut = join(dir, 'cut.mp4');
    execFileSync('ffmpeg', ['-v', 'error', '-nostdin', '-y', '-f', 'lavfi', '-i', 'testsrc2=size=640x360:rate=25:duration=2', '-f', 'lavfi', '-i', 'color=c=red:size=640x360:rate=25:duration=2',
      '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=44100:duration=4', '-filter_complex', "[0:v][1:v]concat=n=2:v=1:a=0[v];[2:a]volume=enable='gt(t,3.2)':volume=0,aformat=channel_layouts=stereo[a]",
      '-map', '[v]', '-map', '[a]', '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p', '-c:a', 'aac', cut], LIMIT);
    for (const file of [m.talk, m.wide, m.rotated, m.music, cut]) {
      const asset = await assetOf(file);
      const paths = cachePaths(join(dir, String(Math.random()).slice(2)));
      const warn = vi.spyOn(console, 'warn');
      const now = await analyzeMedia(asset, file, paths);
      // read from the combined pass, not from the fallback
      expect(warn, file).not.toHaveBeenCalled();
      warn.mockRestore();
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
    execFileSync('sh', ['-c', `head -c 4000 "${file}" > "${broken}"`], LIMIT);
    await expect(analyzeMedia(asset, broken, cachePaths(dir))).rejects.toThrow(/ffmpeg failed/);
  });

  it('reads scene lines in other log formats, and ignores what it cannot place', () => {
    const info = 'n:   1 pts:  25600 pts_time:2       duration:    512 duration_time:0.04    fmt:yuv420p';
    const first = 'n:   0 pts:      0 pts_time:0       duration:    512 fmt:yuv420p';
    const variants: [string, string[]][] = [
      ['instance name', [`[showinfo@scenes @ 0x55d1c0a0] ${first}`, `[showinfo@scenes @ 0x55d1c0a0] ${info}`]],
      ['default name', [`[Parsed_showinfo_2 @ 0x7f00aa] ${first}`, `[Parsed_showinfo_2 @ 0x7f00aa] ${info}`]],
      ['level after the context', [`[showinfo@scenes @ 0x55d1] [info] ${first}`, `[showinfo@scenes @ 0x55d1] [info] ${info}`]],
      ['level and time before it', [`2026-12-16 10:00:00.123 [info] [showinfo@scenes @ 0x55d1] ${first}`, `2026-12-16 10:00:00.163 [info] [showinfo@scenes @ 0x55d1] ${info}`]],
      ['no context', [first, info]],
      ['glued to another record', [`[libx264 @ 0x1] frame I:1 Avg QP:20.00[showinfo@scenes @ 0x2] ${first}`, `[aac @ 0x3] Qavg: 1.0 [showinfo@scenes @ 0x2] ${info}`]],
    ];
    for (const [name, lines] of variants) expect(parseSceneLog(lines), name).toEqual({ heartbeat: true, scenes: [2] });
    // another filter's frame lines, and noise, are ignored; without the first frame there is no heartbeat
    expect(parseSceneLog([`[Parsed_ametadata_6 @ 0x9] frame:11 pts:11264 pts_time:0.23`, `[libx264 @ 0x1] ${info}`, 'garbage pts_time:', `[showinfo@scenes @ 0x2] ${info}`]))
      .toEqual({ heartbeat: false, scenes: [2] });
  });

  it('reads silence lines in other log formats, by instance name or by FFmpeg\'s default name', () => {
    const { names } = audioGraph();
    const parsed = (lines: string[]) => Object.fromEntries(parseSilenceLog(lines, names));
    const expected = { canary: [{ key: 'start', value: 0 }], [-43]: [{ key: 'start', value: 2.00537 }, { key: 'end', value: 3.008 }] };
    const at43 = (ctx: string, pre = '', post = '') => [
      `${pre}[${ctx} @ 0x55a1db23ce00] ${post}frame:105  pts:107520  pts_time:2.24`,
      `${pre}[${ctx} @ 0x55a1db23ce00] ${post}lavfi.silence_start=2.00537`,
      `${pre}[${ctx} @ 0x55a1db23ce00] ${post}lavfi.silence_end=3.008`,
      `${pre}[${ctx} @ 0x55a1db23ce00] ${post}lavfi.silence_duration=1.00262`,
    ];
    const canary = (ctx: string) => `[${ctx} @ 0x1234] lavfi.silence_start=0`;
    // FFmpeg's default name for the 43 dB filter: its place in the graph
    const default43 = [...names].find(([n, at]) => at === -43 && n.startsWith('Parsed_'))![0];
    const defaultCanary = [...names].find(([n, at]) => at === 'canary' && n.startsWith('Parsed_'))![0];
    expect(default43).toMatch(/^Parsed_ametadata_\d+$/);
    expect(parsed([canary('ametadata@silcanary'), ...at43('ametadata@sil43')])).toEqual(expected);
    expect(parsed([canary(defaultCanary), ...at43(default43)])).toEqual(expected);
    expect(parsed([canary('ametadata@silcanary'), ...at43('ametadata@sil43', '', '[info] ')])).toEqual(expected);
    expect(parsed([canary('ametadata@silcanary'), ...at43('ametadata@sil43', '2026-12-16 10:00:00.123 [info] ')])).toEqual(expected);
    // interleaved with other filters' lines, and one record glued behind another
    const glued = at43('ametadata@sil43');
    expect(parsed([glued[0], '[ametadata@sil30 @ 0x9] frame:3 pts:1 pts_time:0.1', `[aac @ 0x1] Qavg: 1.0${glued[1]}`, 'size=N/A time=00:00:03.00', glued[2], canary('ametadata@silcanary')]))
      .toEqual({ ...expected, canary: [{ key: 'start', value: 0 }] });
    // FFmpeg 7.1 and later print times to the microsecond
    expect(parsed([canary('ametadata@silcanary'), '[ametadata@sil43 @ 0x1] lavfi.silence_start=2.005375', '[ametadata@sil43 @ 0x1] lavfi.silence_end=3.008'])[-43])
      .toEqual([{ key: 'start', value: 2.005375 }, { key: 'end', value: 3.008 }]);
    // a line without a context it knows is not counted for any threshold
    expect(parsed(['lavfi.silence_start=1', '[silencedetect @ 0x1] silence_start: 1', '[Parsed_ametadata_999 @ 0x1] lavfi.silence_start=1'])).toEqual({});
  });

  it('places silences by FFmpeg\'s default filter names when instance names are not printed', () => {
    // the same graph without instance names: FFmpeg then prints Parsed_ametadata_<n>
    const { text, names } = audioGraph();
    const stderr = (graph: string) => {
      const r = childProcess.spawnSync('ffmpeg', ['-hide_banner', '-nostats', '-nostdin', '-i', testMedia().talk, '-filter_complex', graph, '-map', '[wavea]', '-f', 'null', '-'], LIMIT);
      if (r.error) throw r.error;
      return r.stderr.toString().split('\n');
    };
    const named = parseSilenceLog(stderr(text), names);
    const unnamed = parseSilenceLog(stderr(text.replace(/ametadata@\w+/g, 'ametadata')), names);
    // FFmpeg before 7.1 prints six significant digits (2.00537), later versions keep microseconds (2.005375);
    // the analysis keeps milliseconds, so the place must hold to well under one
    const at = (key: string, value: number) => ({ key, value: expect.closeTo(value, 4) });
    expect(named.get(-43)).toEqual([at('start', 2.00537), at('end', 3.008), at('start', 4.50135), at('end', 5.01329)]);
    expect(Object.fromEntries(unnamed)).toEqual(Object.fromEntries(named));
  });

  it.runIf(process.platform !== 'win32')('falls back to the separate pass, with a warning, when the combined log cannot be read', async () => {
    const dir = tempDir();
    const cut = join(dir, 'cut.mp4');
    execFileSync('ffmpeg', ['-v', 'error', '-nostdin', '-y', '-f', 'lavfi', '-i', 'testsrc2=size=640x360:rate=25:duration=2', '-f', 'lavfi', '-i', 'color=c=red:size=640x360:rate=25:duration=2',
      '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=44100:duration=4', '-filter_complex', "[0:v][1:v]concat=n=2:v=1:a=0[v];[2:a]volume=enable='between(t,1,2)':volume=0[a]",
      '-map', '[v]', '-map', '[a]', '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p', '-c:a', 'aac', cut], LIMIT);
    const asset = await assetOf(cut);
    const before = await separately(asset, cut, dir);
    expect(before.scenes).toHaveLength(1);
    expect(before.silences).toHaveLength(1);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    // a build whose filter lines the parser cannot place: the scene and silence branches seem silent
    process.env.LYNK_TEST_DROP = '@scenes|ametadata';
    try {
      vi.mocked(childProcess.spawn).mockClear();
      const now = await analyzeMedia(asset, cut, cachePaths(join(dir, 'a')));
      expect(now.scenes).toEqual(before.scenes);
      expect(now.silences).toEqual(before.silences);
      expect(now.loudness).toEqual(before.loudness);
      expect(warn.mock.calls.flat().join('\n')).toMatch(/scene detection gave no readable output/);
      expect(warn.mock.calls.flat().join('\n')).toMatch(/silence detection gave no readable output/);
      // the two separate passes ran
      expect(decodesOf(cut)).toHaveLength(4);
      // and a missing loudness summary
      warn.mockClear();
      process.env.LYNK_TEST_DROP = 'Summary:';
      await analyzeMedia(asset, cut, cachePaths(join(dir, 'b')));
      expect(warn.mock.calls.flat().join('\n')).toMatch(/loudness gave no readable summary/);
    } finally {
      delete process.env.LYNK_TEST_DROP;
      warn.mockRestore();
    }
  });
});
