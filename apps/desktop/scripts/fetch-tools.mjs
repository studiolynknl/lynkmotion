// Fetch the tools the Windows app ships with into apps/desktop/vendor/tools:
//   ffmpeg/   ffmpeg.exe, ffprobe.exe (+ licence)        — pinned GPL build with libx264
//   chromium/ chrome-headless-shell.exe and its files     — Playwright's build for our playwright-core
//   whisper/  whisper-cli.exe and its DLLs               — pinned whisper.cpp release
// Run on Windows (the release workflow does). `--from-system` instead links the tools found on this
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

  // the headless shell that matches the bundled playwright-core
  const pwCache = join(vendor, 'downloads', 'playwright');
  const require = createRequire(join(root, 'package.json'));
  const pwCli = join(dirname(require.resolve('playwright-core/package.json')), 'cli.js');
  execFileSync(process.execPath, [pwCli, 'install', 'chromium-headless-shell'], { stdio: 'inherit', env: { ...process.env, PLAYWRIGHT_BROWSERS_PATH: pwCache } });
  const shell = find(pwCache, 'chrome-headless-shell.exe');
  if (!shell) throw new Error('chrome-headless-shell.exe not found after the Playwright install');
  cpSync(dirname(shell), join(tools, 'chromium'), { recursive: true });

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
else throw new Error('Fetching the Windows tools runs on Windows; use --from-system on other systems.');
console.log(`Tools in ${tools}: ${readdirSync(tools).join(', ')}`);
