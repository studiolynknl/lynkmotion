import { execFileSync } from 'node:child_process';
import { readFileSync, statSync, writeFileSync, mkdirSync, rmSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import {
  closeRenderers, exportProject, PLATFORM_PRESETS, ProjectStore, renderContactSheet, renderStill, resolveExportSettings,
} from '../src/index.ts';
import { rotatedVfrVideo, tempDir, testMedia } from './fixtures.ts';

function ffprobe(file: string) {
  return JSON.parse(execFileSync('ffprobe', ['-v', 'error', '-print_format', 'json', '-show_format', '-show_streams', file]).toString()) as {
    format: { duration: string; size: string; bit_rate: string };
    streams: { codec_type: string; codec_name: string; profile?: string; pix_fmt?: string; width?: number; height?: number; color_space?: string; color_primaries?: string; sample_rate?: string; avg_frame_rate?: string }[];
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

afterAll(async () => { await closeRenderers(); });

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
    const s = await ProjectStore.init(tempDir(), {});
    const talk = await s.importMedia(m.talk, { analyze: false });
    await s.apply([{ op: 'clip.add', trackId: s.project.tracks[0].id, clip: { type: 'video', mediaId: talk.id, start: 0, duration: 6 } }], { source: 'test' });
    const result = await exportProject(s, { preset: 'custom', targetSizeMB: 0.5 });
    expect(result.size / 1024 / 1024).toBeLessThan(0.55);
    expect(result.size / 1024 / 1024).toBeGreaterThan(0.3);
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

