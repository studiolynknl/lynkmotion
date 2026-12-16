// Fetch the tools the desktop app ships with into apps/desktop/vendor/tools:
//   ffmpeg/   ffmpeg, ffprobe (+ licence)            — GPL build with libx264
//   chromium/ chrome-headless-shell and its files   — Playwright's build for our playwright-core
//   whisper/  whisper-cli (+ DLLs on Windows)        — whisper.cpp
// On Windows it downloads pinned builds. On macOS it builds FFmpeg with x264 and whisper.cpp from
// pinned source, linked statically, because there is no official build of either. The Mac app is an
// Intel (x86_64) build, which Apple Silicon Macs run through Rosetta 2; it needs nasm to build.
// The release workflow runs it on both. `--from-system` instead links the tools found on this
// machine, for packaging tests on Linux.
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { cpSync, createWriteStream, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const vendor = join(root, 'vendor');
const tools = join(vendor, 'tools');

/** Pinned downloads. sha256 is checked when set; otherwise it is printed so it can be pinned. */
export const PINNED = {
  ffmpeg: {
    version: '9.1',
    url: 'https://github.com/GyanD/codexffmpeg/releases/download/9.1/ffmpeg-9.1-essentials_build.zip',
    sha256: 'b9bbbb3acece000cbeec994f856649354e52c773807841e78908374b24d658fd',
  },
  whisper: {
    version: '1.9.0',
    url: 'https://github.com/ggml-org/whisper.cpp/releases/download/v1.9.0/whisper-bin-x64.zip',
    sha256: '00c4304b6be363a224a4b69829df49009f74131df8c3ce6a5878b89a11cd26ef',
  },
};

/** Pinned source for the macOS build: the same FFmpeg and whisper.cpp versions as on Windows. */
export const PINNED_SOURCE = {
  ffmpeg: {
    version: '9.1',
    url: 'https://ffmpeg.org/releases/ffmpeg-9.1.tar.xz',
    sha256: '1a4d394ae63d190a526cd052eb4415c156b5c5e2df37efab41a7de0b8fde2433',
  },
  x264: { repo: 'https://code.videolan.org/videolan/x264.git', commit: 'b35605ace3ddf7c1a5d67a2eb553f034aef41d55' },
  whisper: { version: '1.9.0', repo: 'https://github.com/ggml-org/whisper.cpp.git', commit: '86c40c3bd6fc86f1187fb751d111b49e0fc18e84' },
};

/** macOS version the tools are built for (Electron's minimum). */
const MACOS_TARGET = '12.0';

function find(dir, name) {
  for (const entry of readdirSync(dir)) {
    const p = join(dir, entry);
    if (statSync(p).isDirectory()) {
      const hit = find(p, name);
      if (hit) return hit;
    } else if (entry.toLowerCase() === name.toLowerCase()) return p;
  }
  return null;
}

async function download(url, file) {
  const res = await fetch(url);
  if (!res.ok || !res.body) throw new Error(`Download failed (${res.status}): ${url}`);
  await pipeline(Readable.fromWeb(res.body), createWriteStream(file));
}

function sha256(file) {
  return createHash('sha256').update(readFileSync(file)).digest('hex');
}

async function fetchZip(name, pin) {
  const work = join(vendor, 'downloads', name);
  rmSync(work, { recursive: true, force: true });
  mkdirSync(work, { recursive: true });
  const zip = join(work, `${name}.zip`);
  await download(pin.url, zip);
  const sum = sha256(zip);
  if (pin.sha256 && pin.sha256 !== sum) throw new Error(`${name} ${pin.version}: sha256 ${sum} does not match the pinned ${pin.sha256}`);
  console.log(`${name} ${pin.version}: sha256 ${sum}${pin.sha256 ? ' (verified)' : ' (not pinned yet)'}`);
  const out = join(work, 'x');
  mkdirSync(out);
  // Windows 10+ ships bsdtar, which reads zip files. Call it by its full path:
  // Git for Windows puts GNU tar first on PATH, and GNU tar reads "D:" as a host
  // and cannot unpack zip files.
  if (process.platform === 'win32') {
    const bsdtar = join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'tar.exe');
    execFileSync(bsdtar, ['-xf', zip, '-C', out]);
  }
  else execFileSync('unzip', ['-q', zip, '-d', out]);
  return out;
}

/** The headless shell that matches the bundled playwright-core, copied to tools/chromium. */
function fetchChromium(binary) {
  const pwCache = join(vendor, 'downloads', 'playwright');
  const require = createRequire(join(root, 'package.json'));
  const pwCli = join(dirname(require.resolve('playwright-core/package.json')), 'cli.js');
  execFileSync(process.execPath, [pwCli, 'install', 'chromium-headless-shell'], { stdio: 'inherit', env: { ...process.env, PLAYWRIGHT_BROWSERS_PATH: pwCache } });
  const shell = find(pwCache, binary);
  if (!shell) throw new Error(`${binary} not found after the Playwright install`);
  cpSync(dirname(shell), join(tools, 'chromium'), { recursive: true, verbatimSymlinks: true });
}

async function fetchWindows() {
  rmSync(tools, { recursive: true, force: true });

  const ff = await fetchZip('ffmpeg', PINNED.ffmpeg);
  const ffmpeg = find(ff, 'ffmpeg.exe');
  if (!ffmpeg) throw new Error('ffmpeg.exe not found in the FFmpeg download');
  mkdirSync(join(tools, 'ffmpeg'), { recursive: true });
  for (const f of ['ffmpeg.exe', 'ffprobe.exe']) cpSync(join(dirname(ffmpeg), f), join(tools, 'ffmpeg', f));
  const licence = find(ff, 'LICENSE') ?? find(ff, 'LICENSE.txt');
  if (licence) cpSync(licence, join(tools, 'ffmpeg', 'LICENSE.txt'));
  writeFileSync(join(tools, 'ffmpeg', 'SOURCE.txt'), `FFmpeg ${PINNED.ffmpeg.version}, GPL build by Gyan Doshi.\nDownloaded from ${PINNED.ffmpeg.url}\nSource code: https://ffmpeg.org/download.html and https://github.com/GyanD/codexffmpeg\n`);

  const wh = await fetchZip('whisper', PINNED.whisper);
  const cli = find(wh, 'whisper-cli.exe');
  if (!cli) throw new Error('whisper-cli.exe not found in the whisper.cpp download');
  cpSync(dirname(cli), join(tools, 'whisper'), { recursive: true });

  fetchChromium('chrome-headless-shell.exe');

  rmSync(join(vendor, 'downloads'), { recursive: true, force: true });
}

/** Run a command in `cwd`, showing its output. */
function run(cmd, args, cwd, env = {}) {
  console.log(`$ ${cmd} ${args.join(' ')}`);
  execFileSync(cmd, args, { cwd, stdio: 'inherit', env: { ...process.env, ...env } });
}

/** Check out exactly `commit` of `repo` into `dir`. */
function gitAt(repo, commit, dir) {
  mkdirSync(dir, { recursive: true });
  run('git', ['init', '-q'], dir);
  run('git', ['fetch', '-q', '--depth', '1', repo, commit], dir);
  run('git', ['checkout', '-q', 'FETCH_HEAD'], dir);
  const head = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: dir, encoding: 'utf8' }).trim();
  if (head !== commit) throw new Error(`${repo}: checked out ${head}, expected ${commit}`);
}

/** A tool may only link to macOS itself, never to Homebrew or other libraries on the build machine. */
function checkSelfContained(binary) {
  const libs = execFileSync('otool', ['-L', binary], { encoding: 'utf8' }).split('\n').slice(1).map((l) => l.trim().split(' ')[0]).filter(Boolean);
  const foreign = libs.filter((l) => !l.startsWith('/usr/lib/') && !l.startsWith('/System/'));
  if (foreign.length) throw new Error(`${binary} links to libraries that are not part of macOS: ${foreign.join(', ')}`);
}

/**
 * Exports on a Mac encode with h264_videotoolbox. --disable-autodetect turns VideoToolbox off unless
 * it is enabled by name, and configure drops it quietly when the SDK lacks what it needs, so check
 * the configured build. Read from the configure output, not by running the binary, so this also
 * holds for a build made for another architecture.
 */
function checkVideoToolbox(ffSource) {
  const config = ['config_components.h', 'config.h'].map((f) => join(ffSource, f)).filter((f) => existsSync(f)).map((f) => readFileSync(f, 'utf8')).join('\n');
  if (!/^#define CONFIG_H264_VIDEOTOOLBOX_ENCODER 1$/m.test(config)) throw new Error('FFmpeg was configured without the h264_videotoolbox encoder: check --enable-videotoolbox and the macOS SDK');
  console.log('FFmpeg: h264_videotoolbox encoder enabled');
}

async function fetchMac() {
  if (process.arch !== 'x64') throw new Error('The macOS tools are built for Intel (x86_64), the architecture of the Mac app: run on an Intel Mac.');
  rmSync(tools, { recursive: true, force: true });
  const work = join(vendor, 'downloads', 'build');
  rmSync(work, { recursive: true, force: true });
  mkdirSync(work, { recursive: true });
  const prefix = join(work, 'prefix');
  const jobs = String(Math.max(2, Number(execFileSync('sysctl', ['-n', 'hw.ncpu'], { encoding: 'utf8' }).trim()) || 2));
  const env = { MACOSX_DEPLOYMENT_TARGET: MACOS_TARGET, PKG_CONFIG_PATH: join(prefix, 'lib', 'pkgconfig') };

  // x264, static, for FFmpeg's libx264 encoder
  const x264 = join(work, 'x264');
  gitAt(PINNED_SOURCE.x264.repo, PINNED_SOURCE.x264.commit, x264);
  run('./configure', [`--prefix=${prefix}`, '--enable-static', '--enable-pic', '--disable-cli', '--disable-opencl'], x264, env);
  run('make', [`-j${jobs}`], x264, env);
  run('make', ['install'], x264, env);

  // FFmpeg: nothing picked up from the build machine (--disable-autodetect), only macOS libraries
  const ffTar = join(work, 'ffmpeg.tar.xz');
  await download(PINNED_SOURCE.ffmpeg.url, ffTar);
  const sum = sha256(ffTar);
  if (sum !== PINNED_SOURCE.ffmpeg.sha256) throw new Error(`FFmpeg ${PINNED_SOURCE.ffmpeg.version} source: sha256 ${sum} does not match the pinned ${PINNED_SOURCE.ffmpeg.sha256}`);
  run('tar', ['-xJf', ffTar], work);
  const ff = join(work, `ffmpeg-${PINNED_SOURCE.ffmpeg.version}`);
  run('./configure', [
    `--prefix=${prefix}`, '--pkg-config-flags=--static',
    `--extra-cflags=-I${join(prefix, 'include')} -mmacosx-version-min=${MACOS_TARGET}`,
    `--extra-ldflags=-L${join(prefix, 'lib')} -mmacosx-version-min=${MACOS_TARGET}`,
    '--enable-gpl', '--enable-libx264', '--disable-autodetect',
    '--enable-zlib', '--enable-bzlib', '--enable-videotoolbox', '--enable-audiotoolbox',
    // no iconv: only subtitle charset conversion uses it, and on macOS it needs libiconv linked in
    '--disable-iconv',
    '--disable-doc', '--disable-ffplay', '--disable-debug',
  ], ff, env);
  run('make', [`-j${jobs}`], ff, env);
  checkVideoToolbox(ff);
  mkdirSync(join(tools, 'ffmpeg'), { recursive: true });
  for (const f of ['ffmpeg', 'ffprobe']) {
    cpSync(join(ff, f), join(tools, 'ffmpeg', f));
    checkSelfContained(join(tools, 'ffmpeg', f));
  }
  cpSync(join(ff, 'COPYING.GPLv2'), join(tools, 'ffmpeg', 'LICENSE.txt'));
  cpSync(join(x264, 'COPYING'), join(tools, 'ffmpeg', 'LICENSE-x264.txt'));
  writeFileSync(join(tools, 'ffmpeg', 'SOURCE.txt'), `FFmpeg ${PINNED_SOURCE.ffmpeg.version} with x264 (${PINNED_SOURCE.x264.commit}), GPL, built for Lynk Motion.\nSource code: ${PINNED_SOURCE.ffmpeg.url} and ${PINNED_SOURCE.x264.repo}\n`);

  // whisper.cpp: whisper-cli, static, with Metal (GPU) and Accelerate. CPU code up to SSE4.2 only:
  // Rosetta 2 runs AVX only from macOS 15 on, and Apple Silicon Macs run this build through Rosetta.
  const wh = join(work, 'whisper.cpp');
  gitAt(PINNED_SOURCE.whisper.repo, PINNED_SOURCE.whisper.commit, wh);
  run('cmake', [
    '-S', '.', '-B', 'build', '-DCMAKE_BUILD_TYPE=Release', '-DBUILD_SHARED_LIBS=OFF',
    '-DCMAKE_OSX_ARCHITECTURES=x86_64', `-DCMAKE_OSX_DEPLOYMENT_TARGET=${MACOS_TARGET}`,
    '-DGGML_NATIVE=OFF', '-DGGML_SSE42=ON', '-DGGML_AVX=OFF', '-DGGML_AVX2=OFF', '-DGGML_AVX512=OFF', '-DGGML_FMA=OFF', '-DGGML_F16C=OFF', '-DGGML_BMI2=OFF',
    '-DGGML_OPENMP=OFF', '-DGGML_METAL=ON', '-DGGML_METAL_EMBED_LIBRARY=ON',
    '-DWHISPER_BUILD_TESTS=OFF', '-DWHISPER_BUILD_SERVER=OFF', '-DWHISPER_SDL2=OFF',
  ], wh, env);
  run('cmake', ['--build', 'build', '--config', 'Release', '-j', jobs, '--target', 'whisper-cli'], wh, env);
  const cli = join(wh, 'build', 'bin', 'whisper-cli');
  if (!existsSync(cli)) throw new Error('whisper-cli not found after the whisper.cpp build');
  mkdirSync(join(tools, 'whisper'), { recursive: true });
  cpSync(cli, join(tools, 'whisper', 'whisper-cli'));
  checkSelfContained(join(tools, 'whisper', 'whisper-cli'));
  cpSync(join(wh, 'LICENSE'), join(tools, 'whisper', 'LICENSE.txt'));

  fetchChromium('chrome-headless-shell');

  rmSync(join(vendor, 'downloads'), { recursive: true, force: true });
}

/** Link the tools on this machine into vendor/tools (Linux packaging tests). */
function linkSystem() {
  rmSync(tools, { recursive: true, force: true });
  const which = (bin) => execFileSync('sh', ['-c', `command -v ${bin}`], { encoding: 'utf8' }).trim();
  mkdirSync(join(tools, 'ffmpeg'), { recursive: true });
  for (const bin of ['ffmpeg', 'ffprobe']) symlinkSync(which(bin), join(tools, 'ffmpeg', bin));
  const shell = process.env.LYNK_CHROMIUM_PATH;
  if (shell && existsSync(shell)) {
    mkdirSync(join(tools, 'chromium'), { recursive: true });
    symlinkSync(shell, join(tools, 'chromium', 'chrome-headless-shell'));
  }
}

if (process.argv.includes('--from-system')) linkSystem();
else if (process.platform === 'win32') await fetchWindows();
else if (process.platform === 'darwin') await fetchMac();
else throw new Error('Fetching the tools runs on Windows or macOS; use --from-system on other systems.');
console.log(`Tools in ${tools}: ${readdirSync(tools).join(', ')}`);
