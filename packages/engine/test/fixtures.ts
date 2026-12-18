import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const CACHE = process.env.LYNK_TEST_MEDIA ?? join(tmpdir(), 'lynk-test-media');

/** Synchronous, so it blocks the test worker: the limit makes a stalled FFmpeg fail instead of hanging the file. */
function ff(args: string[]) {
  execFileSync('ffmpeg', ['-v', 'error', '-nostdin', '-y', ...args], { timeout: 120_000 });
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

/** The folders tempDir() made in this test file, removed when the file's tests have run. */
const madeDirs = new Set<string>();

/** Remove this test file's temporary folders; LYNK_KEEP_TEST_DIRS=1 keeps them to look at a failure. */
export function removeTempDirs() {
  if (process.env.LYNK_KEEP_TEST_DIRS === '1') {
    if (madeDirs.size) console.log(`[lynk] kept ${madeDirs.size} test folders (LYNK_KEEP_TEST_DIRS=1), e.g. ${[...madeDirs][0]}`);
    return;
  }
  for (const dir of madeDirs) {
    // a folder still held open (Windows) is left behind rather than failing the run
    try { rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); } catch { /* left */ }
  }
  madeDirs.clear();
}

// Each test file imports this module afresh (vitest isolates files), so the hook belongs to that file and
// runs after its last test. Outside a vitest test file (a bench run by tsx, a process a test starts,
// which inherits VITEST) nothing is registered.
if (process.env.VITEST) {
  try {
    const { afterAll } = await import('vitest');
    afterAll(removeTempDirs);
  } catch { /* not in a test file: its folders stay, as a script's own output */ }
}

/** A new empty folder in the system's temp folder, removed after the test file (see removeTempDirs). */
export function tempDir(prefix = 'lynk-') {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  madeDirs.add(dir);
  return dir;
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

const WORDS = ['so', 'today', 'we', 'look', 'at', 'three', 'ways', 'to', 'cut', 'a', 'reel', 'that', 'people', 'actually', 'watch', 'until', 'the', 'end.'];

/**
 * A project like a long interview edit: three 40-minute sources, each with a 6,000-word transcript,
 * and a clip of each on the main track. Built with the store's own API, so it works on any version.
 * The clips are 20 s each; `full`: each source lies whole on the timeline (3 × 40 minutes), so every
 * word of the three transcripts is in the context.
 */
export async function longTranscriptProject(dir: string, words = 6000, opts: { full?: boolean } = {}) {
  const { ProjectStore } = await import('../src/index.ts');
  const s = await ProjectStore.init(dir, { name: 'Long' });
  const ids = ['m_long1', 'm_long2', 'm_long3'];
  const main = s.project.tracks[0].id;
  const r = await s.apply(ids.flatMap((id, i) => [
    { op: 'media.add', asset: { id, kind: 'video', path: `media/${id}.mp4`, name: `${id}.mp4`, probe: { duration: 2400, width: 1080, height: 1920, fps: 30, hasVideo: true, hasAudio: true } } },
    { op: 'clip.add', trackId: main, clip: { type: 'video', mediaId: id, start: i * (opts.full ? 2400 : 20), in: 0, duration: opts.full ? 2400 : 20 } },
  ]), { source: 'test' });
  if (!r.ok) throw new Error(r.error.message);
  for (const id of ids) {
    await s.saveTranscript(id, {
      format: 'lynkmotion.transcript', version: 1, mediaId: id, provider: 'test', language: 'en',
      words: Array.from({ length: words }, (_, k) => ({ id: `w_${k + 1}`, text: WORDS[k % WORDS.length], start: k * 0.4, end: k * 0.4 + 0.3, confidence: 0.93 })),
    });
  }
  return { store: s, mediaIds: ids };
}

export function median(xs: number[]): number {
  const s = [...xs].sort((a, b) => a - b);
  return s.length % 2 ? s[(s.length - 1) / 2] : (s[s.length / 2 - 1] + s[s.length / 2]) / 2;
}

/**
 * The processes this test process started that are still running, as "pid name" (`ps` on Linux and
 * macOS, CIM on Windows). Only direct children: what this process spawned and did not stop.
 */
export function childProcesses(): string[] {
  if (process.platform === 'win32') {
    const out = execFileSync('powershell', ['-NoProfile', '-NonInteractive', '-Command',
      `Get-CimInstance Win32_Process -Filter "ParentProcessId=${process.pid}" | ForEach-Object { "$($_.ProcessId) $($_.Name)" }`], { encoding: 'utf8' });
    return out.split(/\r?\n/).filter(Boolean).filter((l) => !/ (powershell|conhost)(\.exe)?$/i.test(l));
  }
  return execFileSync('ps', ['-A', '-o', 'pid=,ppid=,comm='], { encoding: 'utf8' }).split('\n').map((l) => l.trim().split(/\s+/))
    .filter(([, ppid, comm]) => ppid === String(process.pid) && comm && !/(^|\/)ps$/.test(comm)).map(([pid, , comm]) => `${pid} ${comm}`);
}

/** 1080x1920 30fps 64 s with a 440 Hz tone, the source for the 200-cut playback project. */
export function longTalkVideo() {
  return cached('long-talk.mp4', (out) => ff(['-f', 'lavfi', '-i', 'testsrc2=size=1080x1920:rate=30:duration=64', '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=48000:duration=64',
    '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-shortest', out]));
}

/**
 * 128x128 at 30 fps, 40 s, no audio, where every frame shows its own number N: the left half has
 * luma 16 + 4·(N mod 50), the right half 16 + 8·floor(N / 50) (limited range). Lossless, a keyframe
 * every second. Read it back with `codedFrame`.
 */
export function frameCodedVideo() {
  return cached('frame-coded.mp4', (out) => ff(['-f', 'lavfi', '-i', 'nullsrc=size=128x128:rate=30:duration=40',
    '-vf', "geq=lum='if(lt(X,W/2),16+4*mod(N,50),16+8*floor(N/50))':cb=128:cr=128,format=yuv420p", '-c:v', 'libx264', '-qp', '0', '-g', '30', out]));
}

/** The frame number `frameCodedVideo` shows, from limited-range luma sampled in its left and right halves. */
export function codedFrame(left: number, right: number): number {
  return Math.round((right - 16) / 8) * 50 + Math.round((left - 16) / 4);
}

/** Chromium processes started under process `root`, by pid: browsers and their helpers (Linux, from /proc). */
export function chromiumUnder(root = process.pid): Map<number, string> {
  const parent = new Map<number, number>();
  const comm = new Map<number, string>();
  for (const name of readdirSync('/proc')) {
    if (!/^\d+$/.test(name)) continue;
    try {
      const stat = readFileSync(`/proc/${name}/stat`, 'utf8');
      const close = stat.lastIndexOf(')');
      parent.set(Number(name), Number(stat.slice(close + 2).split(' ')[1]));
      comm.set(Number(name), stat.slice(stat.indexOf('(') + 1, close));
    } catch { /* gone meanwhile */ }
  }
  const under = (pid: number): boolean => {
    for (let p = parent.get(pid); p && p > 1; p = parent.get(p)) if (p === root) return true;
    return false;
  };
  return new Map([...comm].filter(([pid, c]) => /chrom/i.test(c) && under(pid)));
}

/** Whether process `pid` still runs (Linux; a zombie waiting to be reaped has ended). */
export function running(pid: number): boolean {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
    return stat[stat.lastIndexOf(')') + 2] !== 'Z';
  } catch {
    return false;
  }
}

/**
 * 16-bit mono WAV of `seconds` at `rate`, each sample from `at(t)` in -1..1. Beat tests write their
 * audio as WAV, not AAC: the analysis then reads exactly the samples the test wrote, and no encoder
 * runs (FFmpeg 9.1's AAC encoder can stall on a click track in mono at 192 kb/s).
 */
export function wavOf(rate: number, seconds: number, at: (t: number) => number): Buffer {
  const n = rate * seconds;
  const data = Buffer.alloc(n * 2);
  for (let i = 0; i < n; i++) data.writeInt16LE(Math.round(32767 * at(i / rate)), i * 2);
  const head = Buffer.alloc(44);
  head.write('RIFF', 0); head.writeUInt32LE(36 + data.length, 4); head.write('WAVE', 8);
  head.write('fmt ', 12); head.writeUInt32LE(16, 16); head.writeUInt16LE(1, 20); head.writeUInt16LE(1, 22);
  head.writeUInt32LE(rate, 24); head.writeUInt32LE(rate * 2, 28); head.writeUInt16LE(2, 32); head.writeUInt16LE(16, 34);
  head.write('data', 36); head.writeUInt32LE(data.length, 40);
  return Buffer.concat([head, data]);
}

/** A 5 ms 2 kHz click at 0.8 every `every` s from `first` s on (120 BPM for every = 0.5). */
export function clickTrack(rate: number, seconds: number, first: number, every: number): Buffer {
  return wavOf(rate, seconds, (t) => (t >= first && (t - first) % every < 0.005 ? 0.8 * Math.sin(2 * Math.PI * 2000 * t) : 0));
}

/** A steady 220 Hz tone at 0.5: no pulse. */
export function steadyTone(rate: number, seconds: number): Buffer {
  return wavOf(rate, seconds, (t) => 0.5 * Math.sin(2 * Math.PI * 220 * t));
}
