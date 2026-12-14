import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, existsSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const CACHE = join(tmpdir(), 'lynk-test-media');

function ff(args: string[]) {
  execFileSync('ffmpeg', ['-v', 'error', '-y', ...args]);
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
  mkdirSync(CACHE, { recursive: true });
  const p = (n: string) => join(CACHE, n);
  if (!existsSync(p('talk.mp4'))) {
    ff(['-f', 'lavfi', '-i', 'testsrc2=size=1080x1920:rate=30:duration=6', '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=48000:duration=6',
      '-af', "volume=enable='between(t,2,3)+between(t,4.5,5)':volume=0", '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-shortest', p('talk.mp4')]);
  }
  if (!existsSync(p('wide.mp4'))) {
    ff(['-f', 'lavfi', '-i', 'testsrc2=size=1920x1080:rate=25:duration=3', '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p', p('wide.mp4')]);
  }
  if (!existsSync(p('rotated.mp4'))) {
    ff(['-f', 'lavfi', '-i', 'testsrc2=size=640x360:rate=30:duration=2', '-f', 'lavfi', '-i', 'sine=frequency=300:duration=2', '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-shortest', p('rot-src.mp4')]);
    ff(['-display_rotation:v:0', '90', '-i', p('rot-src.mp4'), '-c', 'copy', p('rotated.mp4')]);
  }
  if (!existsSync(p('music.m4a'))) {
    ff(['-f', 'lavfi', '-i', 'sine=frequency=220:sample_rate=48000:duration=8', '-ac', '2', '-c:a', 'aac', p('music.m4a')]);
  }
  if (!existsSync(p('logo.png'))) {
    ff(['-f', 'lavfi', '-i', 'color=c=0x7C3AED:size=400x200:duration=1', '-frames:v', '1', p('logo.png')]);
  }
  return { talk: p('talk.mp4'), wide: p('wide.mp4'), rotated: p('rotated.mp4'), music: p('music.m4a'), logo: p('logo.png') };
}

export function tempDir(prefix = 'lynk-') {
  return mkdtempSync(join(tmpdir(), prefix));
}

/** Synthetic speech (ffmpeg flite) with a pause, 16 kHz, plus a matching 1080x1920 video. */
export function speechVideo() {
  mkdirSync(CACHE, { recursive: true });
  const out = join(CACHE, 'speech.mp4');
  if (!existsSync(out)) {
    const a = join(CACHE, 'speech-a.wav');
    const b = join(CACHE, 'speech-b.wav');
    ff(['-f', 'lavfi', '-i', "flite=text='Hello everyone. Welcome to Lynk Motion.':voice=slt", '-ar', '48000', a]);
    ff(['-f', 'lavfi', '-i', "flite=text='Today I will show you three tips for better reels.':voice=slt", '-ar', '48000', b]);
    ff(['-i', a, '-f', 'lavfi', '-t', '1.5', '-i', 'anullsrc=r=48000:cl=mono', '-i', b, '-filter_complex', '[0:a][1:a][2:a]concat=n=3:v=0:a=1[a]', '-map', '[a]', join(CACHE, 'speech.wav')]);
    ff(['-f', 'lavfi', '-i', 'testsrc2=size=1080x1920:rate=30', '-i', join(CACHE, 'speech.wav'), '-shortest', '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p', '-c:a', 'aac', out]);
  }
  return out;
}

/**
 * Phone-style video: stored 640×360 with a 90° display rotation, variable frame rate
 * (1 s at 30 fps red|blue, then 1 s at 12 fps green|yellow), with audio.
 */
export function rotatedVfrVideo() {
  mkdirSync(CACHE, { recursive: true });
  const out = join(CACHE, 'rotated-vfr.mp4');
  if (existsSync(out)) return out;
  const seg = (name: string, left: string, right: string, fps: number) => {
    const file = join(CACHE, name);
    ff(['-f', 'lavfi', '-i', `color=${left}:s=320x360:r=${fps}:d=1`, '-f', 'lavfi', '-i', `color=${right}:s=320x360:r=${fps}:d=1`,
      '-f', 'lavfi', '-i', 'sine=frequency=330:sample_rate=48000:duration=1',
      '-filter_complex', '[0:v][1:v]hstack=inputs=2[v]', '-map', '[v]', '-map', '2:a', '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p',
      '-video_track_timescale', '90000', '-c:a', 'aac', '-shortest', file]);
    return file;
  };
  const a = seg('vfr-a.mp4', 'red', 'blue', 30);
  const b = seg('vfr-b.mp4', 'green', 'yellow', 12);
  const list = join(CACHE, 'vfr.txt');
  writeFileSync(list, `file '${a}'\nfile '${b}'\n`);
  const vfr = join(CACHE, 'vfr.mp4');
  ff(['-f', 'concat', '-safe', '0', '-i', list, '-c', 'copy', vfr]);
  ff(['-display_rotation:v:0', '90', '-i', vfr, '-c', 'copy', out]);
  return out;
}
