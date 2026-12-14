import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const CACHE = process.env.LYNK_TEST_MEDIA ?? join(tmpdir(), 'lynk-test-media');

function ff(args: string[]) {
  execFileSync('ffmpeg', ['-v', 'error', '-y', ...args]);
}

/**
 * Return CACHE/name, building it first if needed. Test files run in parallel processes, so a file is
 * built in a private folder (with its intermediate files) and then renamed into the cache: other
 * processes see either no file or a complete one, never a half-written one.
 */
function cached(name: string, build: (out: string, dir: string) => void): string {
  const final = join(CACHE, name);
  if (existsSync(final)) return final;
  mkdirSync(CACHE, { recursive: true });
  const dir = mkdtempSync(join(CACHE, '.build-'));
  try {
    const out = join(dir, name);
    build(out, dir);
    renameSync(out, final);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
  return final;
}

/**
 * Generated test media (cached per machine):
 * - talk.mp4: 1080x1920 30fps 6s, 440 Hz tone with silences at 2.0–3.0 s and 4.5–5.0 s
 * - wide.mp4: 1920x1080 25fps 3s, no audio
 * - rotated.mp4: 640x360 stored, display rotation 90 → 360x640, 2s with audio
 * - music.m4a: 8s stereo tone
 * - logo.png: 400x200 image
 */
export function testMedia() {
  const talk = cached('talk.mp4', (out) => ff(['-f', 'lavfi', '-i', 'testsrc2=size=1080x1920:rate=30:duration=6', '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=48000:duration=6',
    '-af', "volume=enable='between(t,2,3)+between(t,4.5,5)':volume=0", '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-shortest', out]));
  const wide = cached('wide.mp4', (out) => ff(['-f', 'lavfi', '-i', 'testsrc2=size=1920x1080:rate=25:duration=3', '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p', out]));
  const rotated = cached('rotated.mp4', (out, dir) => {
    const src = join(dir, 'rot-src.mp4');
    ff(['-f', 'lavfi', '-i', 'testsrc2=size=640x360:rate=30:duration=2', '-f', 'lavfi', '-i', 'sine=frequency=300:duration=2', '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-shortest', src]);
    ff(['-display_rotation:v:0', '90', '-i', src, '-c', 'copy', out]);
  });
  const music = cached('music.m4a', (out) => ff(['-f', 'lavfi', '-i', 'sine=frequency=220:sample_rate=48000:duration=8', '-ac', '2', '-c:a', 'aac', out]));
  const logo = cached('logo.png', (out) => ff(['-f', 'lavfi', '-i', 'color=c=0x7C3AED:size=400x200:duration=1', '-frames:v', '1', out]));
  return { talk, wide, rotated, music, logo };
}

export function tempDir(prefix = 'lynk-') {
  return mkdtempSync(join(tmpdir(), prefix));
}

/** Synthetic speech (ffmpeg flite) with a pause, 16 kHz, plus a matching 1080x1920 video. */
export function speechVideo() {
  return cached('speech.mp4', (out, dir) => {
    const a = join(dir, 'speech-a.wav');
    const b = join(dir, 'speech-b.wav');
    const wav = join(dir, 'speech.wav');
    ff(['-f', 'lavfi', '-i', "flite=text='Hello everyone. Welcome to Lynk Motion.':voice=slt", '-ar', '48000', a]);
    ff(['-f', 'lavfi', '-i', "flite=text='Today I will show you three tips for better reels.':voice=slt", '-ar', '48000', b]);
    ff(['-i', a, '-f', 'lavfi', '-t', '1.5', '-i', 'anullsrc=r=48000:cl=mono', '-i', b, '-filter_complex', '[0:a][1:a][2:a]concat=n=3:v=0:a=1[a]', '-map', '[a]', wav]);
    ff(['-f', 'lavfi', '-i', 'testsrc2=size=1080x1920:rate=30', '-i', wav, '-shortest', '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p', '-c:a', 'aac', out]);
  });
}

/**
 * Phone-style video: stored 640×360 with a 90° display rotation, variable frame rate
 * (1 s at 30 fps red|blue, then 1 s at 12 fps green|yellow), with audio.
 */
export function rotatedVfrVideo() {
  return cached('rotated-vfr.mp4', (out, dir) => {
    const seg = (name: string, left: string, right: string, fps: number) => {
      const file = join(dir, name);
      ff(['-f', 'lavfi', '-i', `color=${left}:s=320x360:r=${fps}:d=1`, '-f', 'lavfi', '-i', `color=${right}:s=320x360:r=${fps}:d=1`,
        '-f', 'lavfi', '-i', 'sine=frequency=330:sample_rate=48000:duration=1',
        '-filter_complex', '[0:v][1:v]hstack=inputs=2[v]', '-map', '[v]', '-map', '2:a', '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p',
        '-video_track_timescale', '90000', '-c:a', 'aac', '-shortest', file]);
      return file;
    };
    const a = seg('vfr-a.mp4', 'red', 'blue', 30);
    const b = seg('vfr-b.mp4', 'green', 'yellow', 12);
    const list = join(dir, 'vfr.txt');
    writeFileSync(list, `file '${a}'\nfile '${b}'\n`);
    const vfr = join(dir, 'vfr.mp4');
    ff(['-f', 'concat', '-safe', '0', '-i', list, '-c', 'copy', vfr]);
    ff(['-display_rotation:v:0', '90', '-i', vfr, '-c', 'copy', out]);
  });
}

/** The public-domain portrait (see fixtures/README.md) centred in a 1280×720 frame, 2 s at 25 fps, no audio. */
export function faceVideo() {
  const portrait = join(dirname(fileURLToPath(import.meta.url)), 'fixtures', 'portrait.jpg');
  return cached('face.mp4', (out) => ff(['-loop', '1', '-i', portrait, '-t', '2', '-r', '25',
    '-vf', 'scale=-2:720,pad=1280:720:(ow-iw)/2:0:color=gray,format=yuv420p', '-c:v', 'libx264', '-preset', 'ultrafast', out]));
}
