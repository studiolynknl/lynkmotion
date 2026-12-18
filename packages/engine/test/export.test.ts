import { execFileSync, spawn } from 'node:child_process';
import { readdirSync, readFileSync, statSync, writeFileSync, mkdirSync, rmSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import {
  aacStallLimit, audibleClips, closeRenderers, decoderStats, encoderFor, exportProject, ffmpegWithGraphFile, getBrowser, getRenderSession, mixAudio, PLATFORM_PRESETS, ProjectStore, renderContactSheet, renderLimits, renderStill, resolveExportSettings, videoEncoderArgs, volumeExpr,
} from '../src/index.ts';
import { audioEnvelopes, dbAt, duckBreakpoints } from '@lynkmotion/core';
import { chromiumUnder, clickTrack, codedFrame, frameCodedVideo, rotatedVfrVideo, running, tempDir, testMedia } from './fixtures.ts';

function ffprobe(file: string) {
  return JSON.parse(execFileSync('ffprobe', ['-v', 'error', '-print_format', 'json', '-show_format', '-show_streams', file]).toString()) as {
    format: { duration: string; size: string; bit_rate: string };
    streams: {
      codec_type: string; codec_name: string; profile?: string; pix_fmt?: string; width?: number; height?: number; sample_rate?: string; avg_frame_rate?: string; r_frame_rate?: string;
      color_space?: string; color_primaries?: string; color_transfer?: string; color_range?: string;
    }[];
  };
}

function moovBeforeMdat(file: string) {
  const buf = readFileSync(file);
  return buf.indexOf('moov') < buf.indexOf('mdat');
}

/** Decode a frame of an mp4 at time t into raw rgb24 and return the pixel at (x,y). */
function pixelAt(file: string, t: number, x: number, y: number, w: number) {
  const raw = execFileSync('ffmpeg', ['-v', 'error', '-ss', String(t), '-i', file, '-frames:v', '1', '-vf', 'scale=in_color_matrix=bt709:in_range=tv', '-f', 'rawvideo', '-pix_fmt', 'rgb24', '-'], { maxBuffer: 256 * 1024 * 1024 });
  const i = (y * w + x) * 3;
  return [raw[i], raw[i + 1], raw[i + 2]];
}

/** Limited-range luma of every frame of an mp4 at the given points, as rows of samples. */
function lumaSamples(file: string, w: number, h: number, points: [number, number][]) {
  const raw = execFileSync('ffmpeg', ['-v', 'error', '-i', file, '-f', 'rawvideo', '-pix_fmt', 'yuv420p', '-'], { maxBuffer: 512 * 1024 * 1024 });
  const size = w * h * 1.5;
  const out: number[][] = [];
  for (let f = 0; f * size < raw.length; f++) out.push(points.map(([x, y]) => raw[f * size + y * w + x]));
  return out;
}

/** The `frameCodedVideo` frame a timeline frame should show: the nearest source frame, the earlier one on a tie. */
function sourceFrame(clip: { start: number; in: number; speed?: number }, f: number) {
  const src = clip.in + (f / 30 - clip.start) * (clip.speed ?? 1);
  return Math.ceil(src * 30 - 0.5 - 1e-6) + 0; // + 0 turns -0 into 0
}

afterAll(async () => { await closeRenderers(); });

// every process the export starts, as it is started (to read FFmpeg's command lines)
vi.mock('node:child_process', async (importOriginal) => {
  const m = await importOriginal<typeof import('node:child_process')>();
  return { ...m, spawn: vi.fn(m.spawn) };
});

describe('export settings', () => {
  it('scales the bitrate cap by pixels and fps', () => {
    const base = { settings: { width: 1080, height: 1920, fps: 30 } } as never;
    const s = resolveExportSettings(base, { preset: 'tiktok', quality: 'balanced' }, 10);
    expect(s).toMatchObject({ width: 1080, height: 1920, fps: 30, crf: 20, maxrateKbps: 8000 });
    const s60 = resolveExportSettings({ settings: { width: 1080, height: 1920, fps: 60 } } as never, { preset: 'tiktok', quality: 'balanced' }, 10);
    expect(s60.maxrateKbps).toBe(16000);
  });

  it('warns when the aspect ratio does not match the platform', () => {
    const s = resolveExportSettings({ settings: { width: 1920, height: 1080, fps: 30 } } as never, { preset: 'tiktok' }, 10);
    expect(s.warnings.join(' ')).toMatch(/9:16/);
  });

  it('caps fps for Instagram and computes target-size bitrate', () => {
    const s = resolveExportSettings({ settings: { width: 1080, height: 1920, fps: 60 } } as never, { preset: 'instagram-reels' }, 10);
    expect(s.fps).toBe(30);
    const w = resolveExportSettings({ settings: { width: 1080, height: 1920, fps: 30 } } as never, { preset: 'whatsapp' }, 60);
    expect(w.targetVideoKbps).toBeGreaterThan(1000);
    expect(w.targetVideoKbps! * 60 / 8 / 1024).toBeLessThan(15);
    expect(Object.keys(PLATFORM_PRESETS)).toContain('youtube');
  });
});

describe('export encoder', () => {
  it('defaults to the medium x264 preset', () => {
    const s = resolveExportSettings({ settings: { width: 1080, height: 1920, fps: 30 } } as never, { preset: 'tiktok' }, 10);
    expect(s.x264Preset).toBe('medium');
    expect(videoEncoderArgs(s, 'libx264')).toEqual(expect.arrayContaining(['-c:v', 'libx264', '-preset', 'medium', '-crf', '20']));
  });

  it('uses VideoToolbox on macOS when ffmpeg has it', async () => {
    const list = (...names: string[]) => async () => [' V..... = Video', ' ------', ...names.map((n) => ` V....D ${n.padEnd(20)} ${n} encoder (codec h264)`)].join('\n');
    expect(await encoderFor('darwin', list('libx264', 'h264_videotoolbox', 'hevc_videotoolbox'))).toBe('h264_videotoolbox');
    expect(await encoderFor('darwin', list('libx264', 'hevc_videotoolbox'))).toBe('libx264');
    expect(await encoderFor('darwin', async () => { throw new Error('ffmpeg not found'); })).toBe('libx264');
    expect(await encoderFor('win32', list('libx264', 'h264_videotoolbox'))).toBe('libx264');
    expect(await encoderFor('linux', list('libx264', 'h264_videotoolbox'))).toBe('libx264');

    // VideoToolbox gets the preset's bitrate, may fall back to Apple's software encoder, and keeps the bt709 tags and pixel format
    const s = resolveExportSettings({ settings: { width: 1080, height: 1920, fps: 30 } } as never, { preset: 'tiktok', quality: 'balanced' }, 10);
    const vt = videoEncoderArgs(s, 'h264_videotoolbox');
    const arg = (name: string) => vt[vt.indexOf(name) + 1];
    expect(arg('-c:v')).toBe('h264_videotoolbox');
    expect(arg('-allow_sw')).toBe('1');
    expect(arg('-b:v')).toBe(`${Math.round(0.65 * s.maxrateKbps)}k`);
    expect(arg('-maxrate')).toBe(`${s.maxrateKbps}k`);
    expect(arg('-profile:v')).toBe('high');
    expect(arg('-pix_fmt')).toBe('yuv420p');
    for (const [k, v] of [['-colorspace', 'bt709'], ['-color_primaries', 'bt709'], ['-color_trc', 'bt709'], ['-color_range', 'tv']]) expect(arg(k)).toBe(v);
    expect(vt).not.toContain('-crf');
    expect(vt).not.toContain('-preset');
  });

  it('falls back to libx264 when the hardware encoder fails, and says so', async () => {
    // FFmpeg on Linux has no VideoToolbox: the encoder fails the way a VideoToolbox session that cannot start does
    const s = await ProjectStore.init(tempDir(), { width: 320, height: 240 });
    await s.apply([{ op: 'clip.add', trackId: s.project.tracks[1].id, clip: { type: 'text', text: 'Fallback', start: 0, duration: 2 } }], { source: 'test' });
    const r = await exportProject(s, { preset: 'custom', encoder: 'h264_videotoolbox', workers: 2 });
    expect(r.encoder).toBe('libx264');
    expect(r.encoderFallback).toMatch(/h264_videotoolbox/);
    const info = ffprobe(r.file);
    expect(info.streams.find((x) => x.codec_type === 'video')!.codec_name).toBe('h264');
    expect(Number(execFileSync('ffprobe', ['-v', 'error', '-count_frames', '-select_streams', 'v:0', '-show_entries', 'stream=nb_read_frames', '-of', 'csv=p=0', r.file]).toString().trim())).toBe(60);
    s.close();
  });

  it('keeps target-size exports on libx264 two-pass, also where VideoToolbox is chosen', async () => {
    const s = await ProjectStore.init(tempDir(), { width: 320, height: 240 });
    await s.apply([{ op: 'clip.add', trackId: s.project.tracks[1].id, clip: { type: 'text', text: 'Size', start: 0, duration: 2 } }], { source: 'test' });
    const r = await exportProject(s, { preset: 'custom', targetSizeMB: 0.2, encoder: 'h264_videotoolbox' });
    expect(r.encoder).toBe('libx264');
    expect(r.encoderFallback).toBeUndefined();
    expect(r.settings.targetVideoKbps).toBeGreaterThan(0);
    s.close();
  });
});

describe('export decoders', () => {
  it('a 200-cut export of one source starts one decoder', async () => {
    const s = await ProjectStore.init(tempDir(), { width: 128, height: 128 });
    const m = await s.importMedia(frameCodedVideo(), { analyze: false });
    const clips: { start: number; in: number }[] = [];
    let src = 0;
    for (let k = 0; k < 200; k++) {
      src += (k % 4) / 30; // 0 to 3 frames left out between cuts
      clips.push({ start: (3 * k) / 30, in: src });
      src += 3 / 30;
    }
    const r = await s.apply(clips.map((c) => ({ op: 'clip.add', trackId: s.project.tracks[0].id, clip: { type: 'video', mediaId: m.id, start: c.start, in: c.in, duration: 0.1 } })) as never, { source: 'test' });
    expect(r.ok).toBe(true);
    const before = decoderStats.started;
    const out = await exportProject(s, { preset: 'custom', quality: 'high', workers: 1 });
    expect(decoderStats.started - before).toBe(1);
    const frames = lumaSamples(out.file, 128, 128, [[32, 64], [96, 64]]);
    expect(frames.length).toBe(600);
    const got = frames.map(([l, r]) => codedFrame(l, r));
    const want = frames.map((_, f) => sourceFrame(clips[Math.floor(f / 3)], f));
    expect(got).toEqual(want);
    s.close();
  });

  it('shows the right source frame at every cut: jumps back, gaps, speed, and one source on two tracks', async () => {
    const s = await ProjectStore.init(tempDir(), { width: 128, height: 128 });
    const m = await s.importMedia(frameCodedVideo(), { analyze: false });
    const main = [
      { start: 0, duration: 0.5, in: 2 },
      { start: 0.5, duration: 0.5, in: 1 }, // back in the source
      // 1.0 to 1.3: nothing on the main track
      { start: 1.3, duration: 0.5, in: 1.6 }, // forward after the gap; the two workers meet at 1.5
      { start: 1.8, duration: 0.6, in: 3, speed: 2 },
      { start: 2.4, duration: 0.6, in: 4.3, speed: 0.5 },
    ];
    const pip = { start: 0, duration: 3, in: 10 };
    const r = await s.apply([
      ...main.map((c) => ({ op: 'clip.add', trackId: s.project.tracks[0].id, clip: { type: 'video', mediaId: m.id, ...c } })),
      { op: 'clip.add', trackId: s.project.tracks[1].id, clip: { type: 'video', mediaId: m.id, ...pip, fit: 'fill', viewport: { x: 0, y: 64, width: 128, height: 64 } } },
    ] as never, { source: 'test' });
    expect(r.ok).toBe(true);
    const out = await exportProject(s, { preset: 'custom', quality: 'high', workers: 2 });
    const frames = lumaSamples(out.file, 128, 128, [[32, 24], [96, 24], [32, 104], [96, 104]]);
    expect(frames.length).toBe(90);
    frames.forEach(([tl, tr, bl, br], f) => {
      const clip = main.find((c) => f >= Math.round(c.start * 30) && f < Math.round((c.start + c.duration) * 30));
      expect(codedFrame(tl, tr), `main track, frame ${f}`).toBe(clip ? sourceFrame(clip, f) : 0);
      expect(codedFrame(bl, br), `top track, frame ${f}`).toBe(sourceFrame(pip, f));
    });
    s.close();
  });
});

describe('export pipeline', () => {
  it('renders the project as it was when the export started, even if it is edited meanwhile', async () => {
    const dir = tempDir();
    const s = await ProjectStore.init(dir, { name: 'Snapshot', width: 320, height: 568 });
    const add = await s.apply([{ op: 'clip.add', trackId: s.project.tracks[1].id, clip: { type: 'shape', shape: 'rect', start: 0, duration: 1, width: 40, height: 40, fill: '#ffffff', transform: { x: 20, y: 20 } } }]);
    expect(add.ok).toBe(true);
    const pending: { edit?: ReturnType<typeof s.apply> } = {};
    const r = await exportProject(s, { preset: 'custom', workers: 2 }, (p) => {
      // while the audio is mixed (before any frame is drawn) someone changes the background
      if (p.stage === 'audio' && !pending.edit) pending.edit = s.apply([{ op: 'project.update', settings: { background: '#ff0000' } }]);
    });
    expect(pending.edit).toBeDefined();
    expect((await pending.edit!).ok).toBe(true);
    expect(s.project.settings.background).toBe('#ff0000');
    for (const t of [0.1, 0.9]) {
      const [red, green, blue] = pixelAt(r.file, t, 200, 400, 320);
      expect(red, `t=${t}`).toBeLessThan(30);
      expect(green).toBeLessThan(30);
      expect(blue).toBeLessThan(30);
    }
    s.close();
  });

  it('exports a layered project to platform-ready H.264', async () => {
    const m = testMedia();
    const dir = tempDir();
    const s = await ProjectStore.init(dir, { name: 'Export test' });
    const talk = await s.importMedia(m.talk, { analyze: false });
    const logo = await s.importMedia(m.logo, { analyze: false });
    const music = await s.importMedia(m.music, { analyze: false });
    const [main, overlay, audio] = s.project.tracks.map((t) => t.id);
    const r = await s.apply([
      { op: 'clip.add', trackId: main, clip: { type: 'video', mediaId: talk.id, start: 0, duration: 2, in: 0 } },
      { op: 'clip.add', trackId: main, clip: { type: 'video', mediaId: talk.id, start: 2, duration: 1.5, in: 3.5, transitionIn: { type: 'crossfade', duration: 0.5 } } },
      { op: 'clip.add', trackId: overlay, clip: { type: 'image', mediaId: logo.id, start: 0.5, duration: 2, transform: { y: 300 }, animations: [{ preset: 'popIn' }, { preset: 'float' }] } },
      { op: 'track.add', kind: 'visual', name: 'Text' },
      { op: 'clip.add', trackId: audio, clip: { type: 'audio', mediaId: music.id, start: 0, duration: 3.5, volume: 0.3, fadeOut: 1 } },
    ], { source: 'test' });
    expect(r.ok).toBe(true);
    const textTrack = s.project.tracks[s.project.tracks.length - 1].id;
    const r2 = await s.apply([
      { op: 'clip.add', trackId: textTrack, clip: { type: 'text', text: 'Hello Lynk', start: 0, duration: 3.5, style: { preset: 'bold-title' }, animations: [{ preset: 'wordPop', duration: 0.6 }] } },
      { op: 'track.add', kind: 'visual', name: '3D' },
    ], { source: 'test' });
    expect(r2.ok).toBe(true);
    const threeTrack = s.project.tracks[s.project.tracks.length - 1].id;
    await s.apply([{ op: 'clip.add', trackId: threeTrack, clip: { type: 'three', scene: 'builtin:particles', start: 0, duration: 3.5 } }], { source: 'test' });

    const progress: string[] = [];
    const result = await exportProject(s, { preset: 'tiktok', quality: 'balanced' }, (p) => progress.push(p.stage));
    const info = ffprobe(result.file);
    const v = info.streams.find((x) => x.codec_type === 'video')!;
    const a = info.streams.find((x) => x.codec_type === 'audio')!;
    expect(v.codec_name).toBe('h264');
    expect(v.profile).toBe('High');
    expect(v.pix_fmt).toBe('yuv420p');
    expect([v.width, v.height]).toEqual([1080, 1920]);
    expect(v.color_primaries).toBe('bt709');
    expect(v.color_space).toBe('bt709');
    expect(v.color_transfer).toBe('bt709');
    expect(v.color_range).toBe('tv');
    expect(v.r_frame_rate).toBe('30/1');
    expect(v.avg_frame_rate).toBe('30/1');
    expect(result.encoder).toBe('libx264');
    expect(a.codec_name).toBe('aac');
    expect(a.sample_rate).toBe('48000');
    expect(Number(info.format.duration)).toBeGreaterThan(3.4);
    expect(Number(info.format.duration)).toBeLessThan(3.6);
    expect(moovBeforeMdat(result.file)).toBe(true);
    expect(result.size).toBe(statSync(result.file).size);
    expect(progress).toContain('render');
    expect(progress).toContain('encode');
  });

  it('adds a silent audio track to projects without sound', async () => {
    const dir = tempDir();
    const s = await ProjectStore.init(dir, {});
    await s.apply([{ op: 'clip.add', trackId: s.project.tracks[1].id, clip: { type: 'text', text: 'No sound', duration: 1 } }], { source: 'test' });
    const result = await exportProject(s, { preset: 'tiktok' });
    const info = ffprobe(result.file);
    expect(info.streams.some((x) => x.codec_type === 'audio')).toBe(true);
    expect(Number(info.format.duration)).toBeCloseTo(1, 0);
  });

  describe('export range and output path', () => {
    async function shortProject() {
      const s = await ProjectStore.init(tempDir(), { width: 160, height: 120 });
      await s.apply([{ op: 'clip.add', trackId: s.project.tracks[1].id, clip: { type: 'text', text: 'Hi', start: 0, duration: 1 } }], { source: 'test' });
      return s;
    }

    it('rejects a range that is not finite or does not run forward', async () => {
      const s = await shortProject();
      await expect(exportProject(s, { range: { start: 5, end: NaN } })).rejects.toThrow(/range/i);
      await expect(exportProject(s, { range: { start: 8, end: 3 } })).rejects.toThrow(/range/i);
      await expect(exportProject(s, { range: { start: 0.5, end: 0.5 } })).rejects.toThrow(/range/i);
      await expect(exportProject(s, { range: { start: 2, end: 3 } })).rejects.toThrow(/range/i);
    });

    it('clamps a range end past the project and warns', async () => {
      const s = await shortProject();
      const r = await exportProject(s, { preset: 'custom', range: { start: 0, end: 600 } });
      expect(r.duration).toBeCloseTo(1, 1);
      expect(r.warnings.join(' ')).toMatch(/range/i);
    });

    it('creates the folder of out and refuses an extension FFmpeg would not mux as MP4', async () => {
      const s = await shortProject();
      const out = join(tempDir(), 'drafts', 'deep', 'reel.mp4');
      const r = await exportProject(s, { preset: 'custom', out });
      expect(r.file).toBe(out);
      expect(statSync(out).size).toBeGreaterThan(0);
      await expect(exportProject(s, { preset: 'custom', out: join(tempDir(), 'x.txt') })).rejects.toThrow(/\.mp4/);
    });

    /**
     * Make the export's last FFmpeg run (the mux to the output file) write a few bytes to its output and
     * then fail (`then: 'fail'`) or hang until the export is cancelled (`then: 'hang'`).
     */
    function breakFinalMux(then: 'fail' | 'hang', onStart = () => {}) {
      const real = vi.mocked(spawn).getMockImplementation()!;
      vi.mocked(spawn).mockImplementation(((bin: string, args: string[], o: object) => {
        if (!args?.includes('+faststart')) return real(bin, args, o);
        onStart();
        return real('sh', ['-c', `printf broken > "$0"; ${then === 'fail' ? 'exit 1' : 'exec sleep 30'}`, args[args.length - 1]], o);
      }) as typeof spawn);
      return () => vi.mocked(spawn).mockImplementation(real);
    }

    it('keeps an earlier file at out when the final mux fails or is cancelled, and leaves no partial file', async () => {
      const s = await shortProject();
      const dir = tempDir();
      const out = join(dir, 'reel.mp4');
      writeFileSync(out, 'earlier export');
      let restore = breakFinalMux('fail');
      try {
        await expect(exportProject(s, { preset: 'custom', out, workers: 1 })).rejects.toThrow(/ffmpeg failed/);
      } finally {
        restore();
      }
      expect(readFileSync(out, 'utf8')).toBe('earlier export');
      expect(readdirSync(dir)).toEqual(['reel.mp4']);
      // cancelled while FFmpeg writes the file
      const ac = new AbortController();
      restore = breakFinalMux('hang', () => setTimeout(() => ac.abort(new Error('Export cancelled.')), 300));
      try {
        await expect(exportProject(s, { preset: 'custom', out, workers: 1, signal: ac.signal })).rejects.toThrow(/cancelled/);
      } finally {
        restore();
      }
      expect(readFileSync(out, 'utf8')).toBe('earlier export');
      expect(readdirSync(dir)).toEqual(['reel.mp4']);
      // and a good export replaces it
      const r = await exportProject(s, { preset: 'custom', out, workers: 1 });
      expect(r.file).toBe(out);
      expect(ffprobe(out).streams.some((x) => x.codec_type === 'video')).toBe(true);
      expect(readdirSync(dir)).toEqual(['reel.mp4']);
      await s.close();
    });
  });

  it('keeps every frame in order when rendering with parallel workers', async () => {
    // A white bar moves linearly left → right over a 3 s black frame.
    const s = await ProjectStore.init(tempDir(), { width: 320, height: 240 });
    await s.apply([{ op: 'clip.add', trackId: s.project.tracks[1].id, clip: {
      type: 'shape', shape: 'rect', start: 0, duration: 3, width: 8, height: 240, fill: '#ffffff',
      keyframes: { x: [{ t: 0, value: 10, easing: 'linear' }, { t: 3, value: 310, easing: 'linear' }] },
    } }], { source: 'test' });
    const result = await exportProject(s, { preset: 'custom', workers: 3 });
    const counted = execFileSync('ffprobe', ['-v', 'error', '-count_frames', '-select_streams', 'v:0', '-show_entries', 'stream=nb_read_frames', '-of', 'csv=p=0', result.file]).toString().trim();
    expect(Number(counted)).toBe(90);
    const raw = execFileSync('ffmpeg', ['-v', 'error', '-i', result.file, '-vf', 'crop=320:2:0:120,format=gray', '-f', 'rawvideo', '-'], { maxBuffer: 64 * 1024 * 1024 });
    let prev = -1;
    for (let f = 0; f < 90; f++) {
      const row = raw.subarray(f * 640, f * 640 + 320);
      let sum = 0;
      let weight = 0;
      row.forEach((v, x) => { if (v > 128) { sum += x; weight++; } });
      const centre = sum / weight;
      expect(centre).toBeGreaterThan(prev);
      expect(Math.abs(centre - (10 + (300 * f) / 90))).toBeLessThan(3);
      prev = centre;
    }
  });

  it('hits a target file size', async () => {
    const m = testMedia();
    const t0 = Date.now();
    const s = await ProjectStore.init(tempDir(), {});
    const talk = await s.importMedia(m.talk, { analyze: false });
    await s.apply([{ op: 'clip.add', trackId: s.project.tracks[0].id, clip: { type: 'video', mediaId: talk.id, start: 0, duration: 6 } }], { source: 'test' });
    // when each stage first reported progress (render: after its first 5 frames), so a slow machine's log says where the time went
    const steps = [`project and import ${Date.now() - t0} ms`];
    const t1 = Date.now();
    let stage = '';
    // the encode progress as the last run (the mux, which encodes the sound) starts, and after it
    let encode = 0;
    let atMux: number | undefined;
    const real = vi.mocked(spawn).getMockImplementation()!;
    vi.mocked(spawn).mockImplementation(((bin: string, args: string[], o: object) => {
      if (args?.includes('+faststart')) atMux = encode;
      return real(bin, args, o);
    }) as typeof spawn);
    const result = await exportProject(s, { preset: 'custom', targetSizeMB: 0.5 }, (p) => {
      if (p.stage === 'encode') encode = p.progress;
      const now = p.stage === 'encode' ? (atMux === undefined ? `encode pass ${p.progress < 0.45 ? 1 : 2}` : 'mux') : p.stage;
      if (now !== stage) steps.push(`${now} at ${Date.now() - t1} ms`);
      stage = now;
    }).finally(() => vi.mocked(spawn).mockImplementation(real));
    console.log(`target-size export of 6 s at ${result.width}x${result.height}: ${steps.join(', ')}, all ${Date.now() - t0} ms`);
    expect(result.size / 1024 / 1024).toBeLessThan(0.55);
    expect(result.size / 1024 / 1024).toBeGreaterThan(0.3);
    // two passes and the mux share the bar: it is not full while the mux still runs, and (about) full at its end
    expect(atMux).toBeGreaterThan(0.5);
    expect(atMux).toBeLessThan(0.95);
    expect(encode).toBeGreaterThan(0.99);
  });

  it('renders text with the right font on frame 0 (fonts load before drawing)', async () => {
    const s = await ProjectStore.init(tempDir(), { width: 540, height: 960 });
    await s.apply([{ op: 'clip.add', trackId: s.project.tracks[1].id, clip: { type: 'text', text: 'WWWW', start: 0, duration: 2, style: { fontFamily: 'Anton', fontSize: 160 } } }], { source: 'test' });
    const a = await renderStill(s, 0, { width: 540 });
    const b = await renderStill(s, 1, { width: 540 });
    expect(a.equals(b)).toBe(true);
    expect(a.subarray(1, 4).toString()).toBe('PNG');
  });

  it('keeps video colours accurate (bt709 round trip)', async () => {
    const dir = tempDir();
    const src = join(dir, 'red.mp4');
    execFileSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'color=c=0xC83232:size=540x960:rate=30:duration=1', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-colorspace', 'bt709', '-color_primaries', 'bt709', '-color_trc', 'bt709', '-vf', 'scale=out_color_matrix=bt709', src]);
    const s = await ProjectStore.init(join(dir, 'p'), { width: 540, height: 960 });
    const media = await s.importMedia(src, { analyze: false });
    await s.apply([{ op: 'clip.add', trackId: s.project.tracks[0].id, clip: { type: 'video', mediaId: media.id, start: 0, duration: 1 } }], { source: 'test' });
    const out = await exportProject(s, { preset: 'custom', quality: 'high' });
    const [r, g, b] = pixelAt(out.file, 0.5, 270, 480, 540);
    expect(Math.abs(r - 200)).toBeLessThan(8);
    expect(Math.abs(g - 50)).toBeLessThan(8);
    expect(Math.abs(b - 50)).toBeLessThan(8);
  });

  it('renders a contact sheet', async () => {
    const s = await ProjectStore.init(tempDir(), { width: 540, height: 960 });
    await s.apply([{ op: 'clip.add', trackId: s.project.tracks[1].id, clip: { type: 'text', text: 'Sheet', start: 0, duration: 2 } }], { source: 'test' });
    const png = await renderContactSheet(s, [0, 0.5, 1, 1.5], { cellWidth: 160, columns: 2 });
    expect(png.subarray(1, 4).toString()).toBe('PNG');
    mkdirSync(join(s.dir, 'exports'), { recursive: true });
    writeFileSync(join(s.dir, 'exports', 'sheet.png'), png);
  });
});

/** Centre pixel of a PNG buffer. */
function pngCentre(png: Buffer, dir: string, w: number, h: number) {
  const file = join(dir, `px-${Math.random().toString(36).slice(2)}.png`);
  writeFileSync(file, png);
  return [...execFileSync('ffmpeg', ['-v', 'error', '-i', file, '-vf', `crop=1:1:${w / 2}:${h / 2}`, '-f', 'rawvideo', '-pix_fmt', 'rgb24', '-'])];
}

describe('phone video', () => {
  it('previews and exports rotated variable-frame-rate video upright, with the right timing', async () => {
    const src = rotatedVfrVideo();
    const dir = tempDir();
    const s = await ProjectStore.init(dir, { name: 'Phone', width: 360, height: 640 });
    const m = await s.importMedia(src); // with analysis: proxy for the studio preview
    expect([m.probe.width, m.probe.height]).toEqual([360, 640]);
    const proxy = ffprobe(join(dir, '.cache/proxies', `${m.id}.mp4`)).streams.find((x) => x.codec_type === 'video')!;
    expect(proxy.height!).toBeGreaterThan(proxy.width!);
    expect((await s.apply([{ op: 'clip.add', trackId: s.project.tracks[0].id, clip: { type: 'video', mediaId: m.id, start: 0 } }])).ok).toBe(true);
    const r = await exportProject(s, { preset: 'custom', workers: 2 });
    const v = ffprobe(r.file).streams.find((x) => x.codec_type === 'video')!;
    expect([v.width, v.height]).toEqual([360, 640]);
    expect(Math.abs(Number(ffprobe(r.file).format.duration) - 2)).toBeLessThanOrEqual(1 / 30 + 0.025); // ±1 frame (+ AAC priming)
    const frames = Number(execFileSync('ffprobe', ['-v', 'error', '-count_frames', '-select_streams', 'v', '-show_entries', 'stream=nb_read_frames', '-of', 'csv=p=0', r.file]).toString().trim());
    expect(Math.abs(frames - 60)).toBeLessThanOrEqual(1);
    // Orientation and timing against FFmpeg's own auto-rotated decode of the source.
    const reference = join(dir, 'reference.mp4');
    execFileSync('ffmpeg', ['-v', 'error', '-y', '-i', src, '-vf', 'fps=30', '-c:v', 'libx264', '-qp', '0', '-pix_fmt', 'yuv420p', reference]);
    for (const t of [0.5, 1.5]) {
      for (const [x, y] of [[180, 120], [180, 520]]) {
        const want = pixelAt(reference, t, x, y, 360);
        const got = pixelAt(r.file, t, x, y, 360);
        got.forEach((c, i) => expect(Math.abs(c - want[i]), `t=${t} (${x},${y}) got ${got} want ${want}`).toBeLessThan(40));
      }
    }
    s.close();
  });
});

describe('render sources', () => {
  const logoClip = (mediaId: string) => ({ type: 'image', mediaId, start: 0, duration: 1, fit: 'fill' });

  it('renders media that was linked in place instead of copied', async () => {
    const dir = tempDir();
    const s = await ProjectStore.init(dir, { name: 'Linked', width: 200, height: 200 });
    const logo = await s.importMedia(testMedia().logo, { copy: false, analyze: false });
    expect(isAbsolute(logo.path)).toBe(true);
    expect((await s.apply([{ op: 'clip.add', trackId: s.project.tracks[0].id, clip: logoClip(logo.id) }])).ok).toBe(true);
    const [r, g, b] = pngCentre(await renderStill(s, 0.5, { width: 200 }), dir, 200, 200);
    expect([r, g, b].map((v) => Math.round(v / 10))).toEqual([12, 6, 24]); // #7C3AED
    s.close();
  });

  it('converts TIFF images, which browsers cannot show, to PNG on import', async () => {
    const dir = tempDir();
    const tif = join(dir, 'photo.tif');
    execFileSync('ffmpeg', ['-v', 'error', '-y', '-i', testMedia().logo, tif]);
    const s = await ProjectStore.init(join(dir, 'p'), { name: 'Tiff', width: 200, height: 200 });
    const img = await s.importMedia(tif, { analyze: false });
    expect(img.path).toMatch(/\.png$/);
    expect((await s.apply([{ op: 'clip.add', trackId: s.project.tracks[0].id, clip: logoClip(img.id) }])).ok).toBe(true);
    const [r, , b] = pngCentre(await renderStill(s, 0.5, { width: 200 }), dir, 200, 200);
    expect(r).toBeGreaterThan(100);
    expect(b).toBeGreaterThan(200);
    s.close();
  });

  it('fails the render, naming the clip, when an image is missing instead of leaving it out', async () => {
    const dir = tempDir();
    const s = await ProjectStore.init(dir, { name: 'Missing', width: 200, height: 200 });
    const logo = await s.importMedia(testMedia().logo, { analyze: false });
    expect((await s.apply([{ op: 'clip.add', trackId: s.project.tracks[0].id, clip: logoClip(logo.id) }])).ok).toBe(true);
    rmSync(join(dir, logo.path));
    await expect(renderStill(s, 0.5, { width: 200 })).rejects.toThrow(new RegExp(logo.id));
    s.close();
  });

  it('fails the render when a custom scene throws, and picks up a fixed scene file', async () => {
    const dir = tempDir();
    const s = await ProjectStore.init(dir, { name: 'Scenes', width: 200, height: 200 });
    mkdirSync(join(dir, 'scenes'), { recursive: true });
    const scene = join(dir, 'scenes/box.js');
    const write = (body: string) => writeFileSync(scene, `export default function ({ THREE }) { ${body} }`);
    write(`throw new Error('scene is broken');`);
    expect((await s.apply([{ op: 'clip.add', trackId: s.project.tracks[0].id, clip: { type: 'three', scene: 'scenes/box.js', start: 0, duration: 1 } }])).ok).toBe(true);
    await expect(renderStill(s, 0.5, { width: 200 })).rejects.toThrow(/scenes\/box\.js.*scene is broken/s);
    const colour = (hex: string) => `const scene = new THREE.Scene(); scene.background = new THREE.Color('${hex}');
      return { scene, camera: new THREE.PerspectiveCamera(), update() {} };`;
    write(colour('#ff0000'));
    expect(pngCentre(await renderStill(s, 0.5, { width: 200 }), dir, 200, 200)[0]).toBeGreaterThan(200);
    // an agent edits the scene file and looks again: the new version must show
    await new Promise((r) => setTimeout(r, 20));
    write(colour('#0000ff'));
    const [r, , b] = pngCentre(await renderStill(s, 0.5, { width: 200 }), dir, 200, 200);
    expect(r).toBeLessThan(50);
    expect(b).toBeGreaterThan(200);
    s.close();
  });
});


describe('export with an AAC encoder that stalls', () => {
  it('encodes the sound again with the fast coder, and finishes', async () => {
    // FFmpeg 9.1's AAC encoder can loop forever on one frame while FFmpeg keeps reporting progress that
    // does not move. The first sound encode of this export is such an FFmpeg; the second is the real one.
    const { spawn: realSpawn } = await vi.importActual<typeof import('node:child_process')>('node:child_process');
    const stuck = "setInterval(() => process.stdout.write('frame=0\\ntotal_size=48\\nout_time_us=234667\\nprogress=continue\\n'), 20)";
    const encodes: string[][] = [];
    vi.mocked(spawn).mockImplementation(((cmd: string, args: string[], opts: object) => {
      if (args.includes('aac')) {
        encodes.push(args);
        if (encodes.length === 1) return realSpawn(process.execPath, ['-e', stuck], opts);
      }
      return realSpawn(cmd, args, opts);
    }) as typeof spawn);
    const limit = aacStallLimit.reports;
    aacStallLimit.reports = 4;
    try {
      const dir = tempDir();
      const clicks = join(dir, 'clicks.wav');
      writeFileSync(clicks, clickTrack(48000, 12, 0.25, 0.5));
      const s = await ProjectStore.init(join(dir, 'p'), { width: 160, height: 120 });
      const m = await s.importMedia(clicks, { analyze: false });
      await s.apply([{ op: 'clip.add', trackId: s.project.tracks[2].id, clip: { type: 'audio', mediaId: m.id, start: 0, duration: 12 } }], { source: 'test' });
      const r = await exportProject(s, { preset: 'custom', workers: 1 });
      expect(encodes).toHaveLength(2);
      expect(encodes[1].join(' ')).toContain('-c:a aac -aac_coder fast');
      const audio = ffprobe(r.file).streams.find((x) => x.codec_type === 'audio');
      expect(audio?.codec_name).toBe('aac');
      expect(Number(ffprobe(r.file).format.duration)).toBeCloseTo(12, 1);
      await s.close();
    } finally {
      aacStallLimit.reports = limit;
      vi.mocked(spawn).mockImplementation(realSpawn);
    }
  });
});

describe('export with noise removal', () => {
  async function denoiseProject(runner?: (args: string[]) => Promise<unknown>) {
    const dir = tempDir();
    const tone = join(dir, 'tone.wav');
    execFileSync('ffmpeg', ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'sine=frequency=1000:sample_rate=48000:duration=2', '-ac', '2', tone]);
    // as the studio and `lynk mcp` open it: an edit that sets "denoise" starts the run in the background
    const s = await ProjectStore.init(dir, { name: 'Denoise', width: 320, height: 568, background: true });
    const m = await s.importMedia(tone, { analyze: false });
    if (runner) s.denoiseRunner = runner;
    const r = await s.apply([{ op: 'clip.add', trackId: s.project.tracks[2].id, clip: { type: 'audio', mediaId: m.id, start: 0, duration: 2, denoise: true } }]);
    expect(r.ok, JSON.stringify(r)).toBe(true);
    return { s, m };
  }

  it('uses the cleaned file when it exists', async () => {
    const { s, m } = await denoiseProject();
    expect(await s.ensureDenoised(m.id)).toBe(true);
    const warnings: string[] = [];
    const clips = audibleClips(s.project, s, { start: 0, end: 2 }, new Map(), warnings);
    expect(clips.map((c) => c.file)).toEqual([s.paths.denoised(m.id)]);
    expect(warnings).toEqual([]);
    await s.close();
  });

  it('exports with the original audio and a warning when the file is missing and FFmpeg fails', async () => {
    // the edit starts the run; the export asks for the file itself (the run is already failing or failed)
    let runs = 0;
    const { s } = await denoiseProject(async () => { runs++; throw new Error('ffmpeg failed (stub)'); });
    await expect.poll(() => runs).toBe(1);
    await expect.poll(() => s.denoisingIds.length).toBe(0);
    const r = await exportProject(s, { preset: 'custom', workers: 1 });
    expect(statSync(r.file).size).toBeGreaterThan(0);
    expect(runs).toBe(2);
    expect(r.warnings.some((w) => w.startsWith('Noise removal was not ready'))).toBe(true);
    // the original tone is in the mix: the export is not silent
    const levels = rmsPer100ms(r.file);
    expect(Math.max(...levels)).toBeGreaterThan(-40);
    await s.close();
  });
});

/** RMS level in dB of each 100 ms window of an audio file, through FFmpeg's astats. */
function rmsPer100ms(file: string, filter = 'anull'): number[] {
  const r = execFileSync('ffmpeg', ['-v', 'error', '-i', file, '-af', `${filter},asetnsamples=n=4800:p=0,astats=metadata=1:reset=1,ametadata=print:key=lavfi.astats.Overall.RMS_level:file=-`, '-f', 'null', '-']).toString();
  return [...r.matchAll(/RMS_level=(-?[\d.]+|-inf)/g)].map((m) => (m[1] === '-inf' ? -120 : Number(m[1])));
}

/**
 * How deep FFmpeg's expression parser (libavutil/eval.c) builds the tree for `expr`, and how deeply its
 * parse_expr calls nest. eval.c's rules: a number or constant is depth 0; `+ - * / ^` make a node one deeper
 * than its deeper operand, chained left to right (`a+b+c` is `(a+b)+c`); a function call is one deeper than
 * its deepest argument; brackets add no depth. FFmpeg 9.1 refuses a node deeper than 100 (MAX_DEPTH). Every
 * bracket and every function argument is one more nested parse_expr, and every version refuses more
 * than 100 of those, the whole expression included (stack_index starts at 100).
 */
function exprDepth(expr: string): { depth: number; nesting: number } {
  let i = 0;
  let nesting = 0;
  let level = 0;
  const fail = (what: string) => { throw new Error(`${what} at ${i} in ${expr.slice(0, 80)}…`); };
  const parseExpr = (): number => {
    nesting = Math.max(nesting, ++level);
    let d = sub();
    while (expr[i] === ';') { i++; d = Math.max(d, sub()) + 1; }
    level--;
    return d;
  };
  const sub = (): number => {
    let d = term();
    while (expr[i] === '+' || expr[i] === '-') d = Math.max(d, term()) + 1; // the sign is read by the next factor
    return d;
  };
  const term = (): number => {
    let d = factor();
    while (expr[i] === '*' || expr[i] === '/') { i++; d = Math.max(d, factor()) + 1; }
    return d;
  };
  const factor = (): number => {
    let d = signed();
    while (expr[i] === '^') { i++; d = Math.max(d, signed()) + 1; }
    return d;
  };
  const signed = (): number => {
    if (expr[i] === '+' || expr[i] === '-') i++;
    return primary();
  };
  const primary = (): number => {
    const num = /^[-+]?(\d+\.?\d*|\.\d+)(e[-+]?\d+)?/i.exec(expr.slice(i)); // strtod takes a sign too: `+-12`
    if (num) { i += num[0].length; return 0; }
    const name = /^[a-z_]\w*/i.exec(expr.slice(i))?.[0] ?? '';
    i += name.length;
    if (expr[i] !== '(') { if (!name) fail('unexpected character'); return 0; }
    i++;
    if (!name) { // a bracket: no depth of its own
      const d = parseExpr();
      if (expr[i++] !== ')') fail("missing ')'");
      return d;
    }
    let d = parseExpr() + 1;
    while (expr[i] === ',') { i++; d = Math.max(d, parseExpr() + 1); }
    if (expr[i++] !== ')') fail("missing ')'");
    return d;
  };
  const d = parseExpr();
  if (i !== expr.length) fail('trailing text');
  return { depth: d, nesting };
}

describe('export audio gains', () => {
  it('measures expression depth the way FFmpeg 9.1 does', () => {
    expect(exprDepth('1')).toEqual({ depth: 0, nesting: 1 });
    expect(exprDepth('a+b+c+d')).toEqual({ depth: 3, nesting: 1 });
    expect(exprDepth('(a+b)+(c+d)')).toEqual({ depth: 2, nesting: 2 });
    expect(exprDepth('pow(10,(t-1)/20)')).toEqual({ depth: 3, nesting: 3 });
    expect(exprDepth('-t*2^-3')).toEqual({ depth: 2, nesting: 1 });
    expect(exprDepth('t+-12*2')).toEqual({ depth: 2, nesting: 1 });
  });

  it('keeps every expression of a long envelope far below the depth FFmpeg 9.1 accepts', () => {
    // 100 regions: 400 breakpoints, cut into filters of up to 200
    const regions = Array.from({ length: 100 }, (_, i) => ({ start: 2 + i * 1.5, end: 2.3 + i * 1.5 }));
    const bp = duckBreakpoints(regions, -12, { start: 0, end: 160 });
    expect(bp.length).toBe(400);
    const exprs = [...volumeExpr(-3, bp, 0).matchAll(/(?:volume|enable)='([^']*)'/g)].map((m) => m[1]);
    expect(exprs.length).toBeGreaterThan(2);
    for (const e of exprs) {
      const { depth, nesting } = exprDepth(e);
      expect(depth, e.slice(0, 60)).toBeLessThanOrEqual(60);
      expect(nesting, e.slice(0, 60)).toBeLessThanOrEqual(30);
    }
  });

  async function mixed(opts: { duck?: number; normalize?: boolean }) {
    const dir = tempDir();
    const tone = join(dir, 'tone.wav');
    const quiet = join(dir, 'quiet.wav');
    execFileSync('ffmpeg', ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'sine=frequency=1000:sample_rate=48000:duration=6', '-af', 'volume=-20dB', '-ac', '2', tone]);
    execFileSync('ffmpeg', ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'anullsrc=r=48000:cl=stereo', '-t', '6', quiet]);
    const s = await ProjectStore.init(dir, { name: 'Gains' });
    const music = await s.importMedia(tone, { analyze: false });
    const speech = await s.importMedia(quiet, { analyze: false });
    const audio = s.project.tracks[2].id;
    expect((await s.apply([{ op: 'track.add', kind: 'audio', name: 'Voice' }])).ok).toBe(true);
    const voice = s.project.tracks[s.project.tracks.length - 1].id;
    const r = await s.apply([
      { op: 'clip.add', trackId: audio, clip: { type: 'audio', mediaId: music.id, start: 0, duration: 6, ...(opts.duck !== undefined ? { duckUnderSpeech: opts.duck } : {}), ...(opts.normalize ? { normalize: true } : {}) } },
      { op: 'clip.add', trackId: voice, clip: { type: 'audio', mediaId: speech.id, start: 0, duration: 6 } },
    ]);
    expect(r.ok, JSON.stringify(r)).toBe(true);
    // the speech clip's source is silent, so only the music is audible in the mix; its words sit at 2-3 s
    s.transcripts[speech.id] = { format: 'lynkmotion.transcript', version: 1, mediaId: speech.id, provider: 'test', words: [{ id: 'w1', text: 'Hallo', start: 2, end: 2.5 }, { id: 'w2', text: 'daar', start: 2.5, end: 3 }] };
    s.analysis[music.id] = { format: 'lynkmotion.analysis', version: 1, mediaId: music.id, probe: music.probe, silences: [], scenes: [], loudness: { integrated: -20 } };
    const out = join(dir, 'mix.wav');
    await mixAudio(s.project, s, { start: 0, end: 6 }, out, { transcripts: s.transcripts, analysis: s.analysis });
    const envelopes = audioEnvelopes(s.project, { transcripts: s.transcripts, analysis: s.analysis });
    s.close();
    return { levels: rmsPer100ms(out), env: [...envelopes.values()][0] };
  }

  it('ducks the music under speech like the preview does', async () => {
    const { levels, env } = await mixed({ duck: -12 });
    const at = (t: number) => levels[Math.floor(t * 10)];
    // each 100 ms window is compared at its centre
    for (const t of [1.05, 2.55, 3.25, 4.05]) {
      expect(Math.abs(at(t) - at(0.5) - (dbAt(env.duck, t) - dbAt(env.duck, 0.5))), `t=${t}`).toBeLessThan(0.5);
    }
    expect(at(2.55) - at(1.05)).toBeLessThan(-11);
  });

  it('lifts a clip with even loudness by the dB its measured loudness is off target', async () => {
    const plain = await mixed({});
    const levelled = await mixed({ normalize: true });
    expect(Math.abs(levelled.levels[20] - plain.levels[20] - 6)).toBeLessThan(0.5);
  });

  it('applies nothing for a clip without an envelope', () => {
    expect(volumeExpr(0, [], 0)).toBe('');
  });

  it('follows a duck ramp closely whatever size of audio frames the decoder hands it', () => {
    // FFmpeg 9.1 decodes WAV in frames of 4096 samples (85 ms), 6.1 in 1024; the gain is computed once per frame
    const bp = duckBreakpoints([{ start: 2, end: 3 }], -12, { start: 0, end: 6 });
    const dir = tempDir();
    const out = join(dir, 'ramp.wav');
    execFileSync('ffmpeg', ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'sine=frequency=1000:sample_rate=48000:duration=6:samples_per_frame=4096', '-af', `volume=-20dB,${volumeExpr(0, bp, 0)}`, '-ac', '2', out]);
    const levels = rmsPer100ms(out);
    // on the 0.4 s release ramp; a window's RMS is close to the dB at its centre there
    for (const t of [2.55, 3.05, 3.15, 3.25, 3.35]) {
      expect(Math.abs(levels[Math.floor(t * 10)] - levels[5] - dbAt(bp, t)), `t=${t}`).toBeLessThan(0.5);
    }
  });

  it('splits an envelope with hundreds of breakpoints into filters FFmpeg accepts and follows', () => {
    const regions = Array.from({ length: 150 }, (_, i) => ({ start: 2 + i * 1.5, end: 2.3 + i * 1.5 }));
    const bp = duckBreakpoints(regions, -12, { start: 0, end: 230 });
    expect(bp.length).toBeGreaterThan(400);
    const expr = volumeExpr(0, bp, 0);
    expect(expr.split('volume=').length - 1).toBeGreaterThan(1);
    const dir = tempDir();
    const out = join(dir, 'long.wav');
    execFileSync('ffmpeg', ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'sine=frequency=1000:sample_rate=48000:duration=230', '-af', `volume=-20dB,${expr}`, '-ac', '2', out]);
    const levels = rmsPer100ms(out);
    for (const t of [1.05, 2.15, 101.25, 150.55, 226.05]) {
      expect(Math.abs(levels[Math.floor(t * 10)] - levels[5] - dbAt(bp, t)), `t=${t}`).toBeLessThan(0.5);
    }
  });
});

describe('export audio mix command line', () => {
  it('exports a ducked project with 150 speech regions, and the mix command line stays short', async () => {
    // Windows caps a command line at 32,767 characters; 150 regions made a 30,000-character volume expression
    const dir = tempDir();
    const tone = join(dir, 'tone.wav');
    const quiet = join(dir, 'quiet.wav');
    execFileSync('ffmpeg', ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'sine=frequency=1000:sample_rate=48000:duration=90', '-af', 'volume=-20dB', '-ac', '2', tone]);
    execFileSync('ffmpeg', ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'anullsrc=r=48000:cl=stereo', '-t', '90', quiet]);
    const s = await ProjectStore.init(dir, { name: 'Long talk', width: 160, height: 120, fps: 5 });
    const music = await s.importMedia(tone, { analyze: false });
    const speech = await s.importMedia(quiet, { analyze: false });
    expect((await s.apply([{ op: 'track.add', kind: 'audio', name: 'Voice' }])).ok).toBe(true);
    const voice = s.project.tracks[s.project.tracks.length - 1].id;
    const r = await s.apply([
      { op: 'clip.add', trackId: s.project.tracks[2].id, clip: { type: 'audio', mediaId: music.id, start: 0, duration: 90, duckUnderSpeech: -12 } },
      { op: 'clip.add', trackId: voice, clip: { type: 'audio', mediaId: speech.id, start: 0, duration: 90 } },
    ]);
    expect(r.ok, JSON.stringify(r)).toBe(true);
    // a word every 0.55 s: the gaps (0.45 s) are just long enough to keep 150 separate regions
    const words = Array.from({ length: 150 }, (_, i) => ({ id: `w${i}`, text: 'ja', start: 0.2 + i * 0.55, end: 0.3 + i * 0.55 }));
    s.transcripts[speech.id] = { format: 'lynkmotion.transcript', version: 1, mediaId: speech.id, provider: 'test', words };
    expect(audioEnvelopes(s.project, { transcripts: s.transcripts, analysis: s.analysis }).get(s.project.tracks[2].clips[0].id)!.duck.length).toBe(600);
    const before = vi.mocked(spawn).mock.calls.length;
    const out = await exportProject(s, { preset: 'custom', workers: 1, normalize: false });
    const mix = vi.mocked(spawn).mock.calls.slice(before).find(([, args]) => args?.includes('pcm_s16le'));
    expect(mix).toBeDefined();
    expect([mix![0], ...mix![1]!].join(' ').length).toBeLessThan(4_000);
    // the music is ducked by 12 dB while a word is held (39.8-39.9 s is one) and back up after the last (82.8 s)
    const levels = rmsPer100ms(out.file);
    expect(Math.abs(levels[398] - levels[880] + 12)).toBeLessThan(1);
    await s.close();
  }, 120_000);

  it('reads the graph file with -/filter_complex, or -filter_complex_script on an FFmpeg older than 7', async () => {
    const ok = { code: 0, stdout: Buffer.alloc(0), stderr: '' };
    // FFmpeg 7 and later (the bundled one has no -filter_complex_script)
    const modern = vi.fn(async (_args: string[]) => ok);
    await ffmpegWithGraphFile(['-i', 'a.wav'], 'g.txt', ['out.wav'], {}, modern);
    await ffmpegWithGraphFile(['-i', 'a.wav'], 'g.txt', ['out.wav'], {}, modern);
    expect(modern.mock.calls.map(([a]) => a)).toEqual([['-i', 'a.wav', '-/filter_complex', 'g.txt', 'out.wav'], ['-i', 'a.wav', '-/filter_complex', 'g.txt', 'out.wav']]);
    // FFmpeg 6: refuses -/filter_complex, once
    const old = vi.fn(async (args: string[]) => {
      if (args.includes('-/filter_complex')) throw new Error("ffmpeg failed (exit 8): Unrecognized option '/filter_complex'.\nError splitting the argument list: Option not found");
      return ok;
    });
    await ffmpegWithGraphFile(['-i', 'a.wav'], 'g.txt', ['out.wav'], {}, old);
    await ffmpegWithGraphFile(['-i', 'a.wav'], 'g.txt', ['out.wav'], {}, old);
    expect(old.mock.calls.map(([a]) => a[2])).toEqual(['-/filter_complex', '-filter_complex_script', '-filter_complex_script']);
    // any other failure is the mix's own
    const broken = vi.fn(async (_args: string[]) => { throw new Error('ffmpeg failed (exit 1): No such file'); });
    await expect(ffmpegWithGraphFile([], 'g.txt', [], {}, broken)).rejects.toThrow(/No such file/);
    expect(broken).toHaveBeenCalledTimes(1);
  });
});

describe('render browser', () => {
  async function textProject() {
    const s = await ProjectStore.init(tempDir(), { width: 160, height: 120 });
    await s.apply([{ op: 'clip.add', trackId: s.project.tracks[1].id, clip: { type: 'text', text: 'Again', start: 0, duration: 2 } }], { source: 'test' });
    return s;
  }

  it('renders again after its Chromium was closed between two renders', async () => {
    const s = await textProject();
    expect((await renderStill(s, 0.5)).length).toBeGreaterThan(100);
    await (await getBrowser()).close();
    expect((await renderStill(s, 0.5)).length).toBeGreaterThan(100);
    // and an export with worker pages (each worker browser closed as well)
    await exportProject(s, { preset: 'custom', workers: 2 });
    await closeRenderers();
    expect((await exportProject(s, { preset: 'custom', workers: 2 })).size).toBeGreaterThan(0);
    await s.close();
  });

  it('renders again after its render page crashed', async () => {
    const s = await textProject();
    const session = await getRenderSession(s);
    const crashed = new Promise((r) => session.page.once('crash', r));
    const cdp = await session.page.context().newCDPSession(session.page);
    void cdp.send('Page.crash').catch(() => undefined);
    await crashed;
    expect((await renderStill(s, 0.5)).length).toBeGreaterThan(100);
    await s.close();
  });

  it.runIf(process.platform === 'linux')('renders again after its Chromium crashed', async () => {
    const s = await textProject();
    await exportProject(s, { preset: 'custom', workers: 2 });
    const browsers = [...chromiumUnder().keys()];
    expect(browsers.length).toBeGreaterThan(0);
    for (const pid of browsers) { try { process.kill(pid, 'SIGKILL'); } catch { /* gone already */ } }
    await expect.poll(() => browsers.filter(running)).toEqual([]);
    expect((await renderStill(s, 0.5)).length).toBeGreaterThan(100);
    expect((await renderContactSheet(s, [0.5, 1.5])).length).toBeGreaterThan(100);
    expect((await exportProject(s, { preset: 'custom', workers: 2 })).size).toBeGreaterThan(0);
    await s.close();
  });
});

describe('stuck render page', () => {
  const defaults = { ...renderLimits };
  afterEach(() => { Object.assign(renderLimits, defaults); });

  /** A project whose only clip is a scene that never returns: its render page is stuck in every render. */
  async function stuckProject() {
    const dir = tempDir();
    const s = await ProjectStore.init(dir, { name: 'Stuck', width: 160, height: 120 });
    mkdirSync(join(dir, 'scenes'), { recursive: true });
    const scene = join(dir, 'scenes/stuck.js');
    writeFileSync(scene, 'export default function () { for (;;) {} }');
    expect((await s.apply([{ op: 'clip.add', trackId: s.project.tracks[0].id, clip: { type: 'three', scene: 'scenes/stuck.js', start: 0, duration: 1 } }])).ok).toBe(true);
    // the scene fixed: the project's next render must not wait behind the stuck page
    const fix = async () => {
      await new Promise((r) => setTimeout(r, 20));
      writeFileSync(scene, `export default function ({ THREE }) { const scene = new THREE.Scene(); scene.background = new THREE.Color('#ff0000');
        return { scene, camera: new THREE.PerspectiveCamera(), update() {} }; }`);
    };
    return { s, fix };
  }

  /** `p`, or 'still running' after `ms`. */
  const settledWithin = (p: Promise<unknown>, ms: number) => Promise.race([p.then(() => 'resolved', (e: Error) => e.message), new Promise((r) => setTimeout(() => r('still running'), ms))]);

  it('a cancelled export ends when its page is stuck, and the next render runs', async () => {
    renderLimits.stopGraceMs = 1_000;
    const { s, fix } = await stuckProject();
    const ac = new AbortController();
    const exporting = exportProject(s, { preset: 'custom', workers: 1, signal: ac.signal }, (p) => {
      if (p.stage === 'audio' && p.progress === 1) setTimeout(() => ac.abort(new Error('Export cancelled.')), 1_000);
    });
    expect(await settledWithin(exporting, 15_000)).toMatch(/cancelled/);
    await fix();
    expect((await settledWithin(renderStill(s, 0.5), 15_000))).toBe('resolved');
    await s.close();
  }, 60_000);

  it('an export whose page sends no frame for the time limit fails, and the next render runs', async () => {
    Object.assign(renderLimits, { frameMs: 2_000, firstFrameMs: 2_000 });
    const { s, fix } = await stuckProject();
    expect(await settledWithin(exportProject(s, { preset: 'custom', workers: 2 }), 15_000)).toMatch(/no new frame for 2 s/);
    await fix();
    expect(await settledWithin(exportProject(s, { preset: 'custom', workers: 2 }), 30_000)).toBe('resolved');
    await s.close();
  }, 60_000);

  it('a still or contact sheet that does not render in time fails, and the next render runs', async () => {
    Object.assign(renderLimits, { stillMs: 2_000, sheetBaseMs: 1_000, sheetPerFrameMs: 500 });
    const { s, fix } = await stuckProject();
    expect(await settledWithin(renderStill(s, 0.5), 15_000)).toMatch(/did not render within 2 s/);
    expect(await settledWithin(renderContactSheet(s, [0.2, 0.7]), 15_000)).toMatch(/did not render within 2 s/);
    await fix();
    expect(await settledWithin(renderStill(s, 0.5), 15_000)).toBe('resolved');
    expect(await settledWithin(renderContactSheet(s, [0.2, 0.7]), 15_000)).toBe('resolved');
    await s.close();
  }, 60_000);
});
