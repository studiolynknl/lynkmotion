import { createWriteStream, existsSync } from 'node:fs';
import { mkdir, readFile, rename, rm } from 'node:fs/promises';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { run } from '../ffmpeg.ts';
import type { RawTranscript, TranscriptionProvider } from './types.ts';

const SCRIPT = join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'scripts', 'whisper_transcribe.py');
const PYTHON = process.env.LYNK_PYTHON || 'python3';

/** whisper.cpp CLI JSON (-oj with -ml 1 -sow): one segment per word. */
export function parseWhisperCppJson(json: { result?: { language?: string }; transcription?: { offsets: { from: number; to: number }; text: string }[] }): RawTranscript {
  return {
    language: json.result?.language,
    words: (json.transcription ?? []).map((s) => ({ text: s.text.trim(), start: s.offsets.from / 1000, end: s.offsets.to / 1000 })).filter((w) => w.text && !/^\[.*\]$/.test(w.text)),
  };
}

const MODEL_URL = 'https://huggingface.co/ggerganov/whisper.cpp/resolve/main/';
const MODEL_NAME = /^(tiny|base|small|medium|large)[a-z0-9._-]*$/;

/**
 * A whisper.cpp model as a file path. A path to an existing file is returned as is; a model name
 * (`base`, `base.en`, `small`, `large-v3-turbo`, …) is downloaded once into `dir` as ggml-<name>.bin.
 */
export async function resolveWhisperModel(model: string, opts: { dir?: string; fetch?: typeof fetch; signal?: AbortSignal } = {}): Promise<string> {
  if (existsSync(model)) return model;
  if (!MODEL_NAME.test(model) || model.includes('..')) {
    throw new Error(`Unknown whisper model "${model}". Use a ggml model file or a name such as base, base.en, small or large-v3-turbo.`);
  }
  if (!opts.dir) throw new Error(`Whisper model "${model}" is not a file. Set LYNK_WHISPER_MODELS to a folder so models can be downloaded, or LYNK_WHISPER_MODEL to a ggml model file.`);
  const file = join(opts.dir, `ggml-${model}.bin`);
  if (existsSync(file)) return file;
  await mkdir(opts.dir, { recursive: true });
  const part = `${file}.${process.pid}.part`;
  try {
    const res = await (opts.fetch ?? fetch)(`${MODEL_URL}ggml-${model}.bin`, { signal: opts.signal });
    if (!res.ok || !res.body) throw new Error(`HTTP ${res.status}`);
    await pipeline(Readable.fromWeb(res.body as import('node:stream/web').ReadableStream), createWriteStream(part), { signal: opts.signal });
    await rename(part, file);
  } catch (e) {
    await rm(part, { force: true });
    throw new Error(`Could not download whisper model "${model}": ${(e as Error).message}`);
  }
  return file;
}

/**
 * Local whisper.cpp: whisper-cli (LYNK_WHISPER_BIN), or else Python pywhispercpp through `script`. The
 * script ships with the sources only, not in the desktop app's bundle: without it there is no fallback,
 * and the error names whisper.cpp.
 */
export function whisperLocal(opts: { script?: string; python?: string } = {}): TranscriptionProvider {
  const script = opts.script ?? SCRIPT;
  const python = opts.python ?? PYTHON;
  const hasPywhispercpp = async () => {
    if (!existsSync(script)) return false;
    try {
      const r = await run(python, ['-c', 'import pywhispercpp']);
      return r.code === 0;
    } catch {
      return false;
    }
  };
  return {
    name: 'whisper',
    description: 'Local whisper.cpp, free and offline. Uses LYNK_WHISPER_BIN (whisper-cli) or Python pywhispercpp.',
    requires: 'whisper-cli (LYNK_WHISPER_BIN, plus LYNK_WHISPER_MODEL or a LYNK_WHISPER_MODELS download folder) or `pip install pywhispercpp`',
    async available() {
      return (!!process.env.LYNK_WHISPER_BIN && !!(process.env.LYNK_WHISPER_MODEL || process.env.LYNK_WHISPER_MODELS)) || (await hasPywhispercpp());
    },
    async transcribe(file, o) {
      const model = o.model ?? process.env.LYNK_WHISPER_MODEL ?? (o.language === 'en' ? 'base.en' : 'base');
      const bin = process.env.LYNK_WHISPER_BIN;
      if (bin) {
        const modelFile = await resolveWhisperModel(model, { dir: process.env.LYNK_WHISPER_MODELS, signal: o.signal });
        const outBase = `${file}.whisper`;
        // the signal (project closed, or the time limit) kills whisper-cli
        const r = await run(bin, ['-m', modelFile, '-f', file, '-oj', '-of', outBase, '-ml', '1', '-sow', '-l', o.language ?? 'auto', '-np'], { signal: o.signal });
        if (r.code !== 0 || !existsSync(`${outBase}.json`)) throw new Error(`whisper-cli failed: ${r.stderr.trim().split('\n').pop()}`);
        const json = JSON.parse(await readFile(`${outBase}.json`, 'utf8'));
        await rm(`${outBase}.json`, { force: true });
        return parseWhisperCppJson(json);
      }
      if (!existsSync(script)) {
        throw new Error('Local transcription needs whisper.cpp: set LYNK_WHISPER_BIN to whisper-cli, and LYNK_WHISPER_MODEL to a ggml model file or LYNK_WHISPER_MODELS to a folder for downloaded models.');
      }
      if (!(await hasPywhispercpp())) {
        throw new Error('Local transcription needs whisper.cpp: `pip install pywhispercpp` (models download automatically), or set LYNK_WHISPER_BIN to whisper-cli and LYNK_WHISPER_MODEL to a ggml model file.');
      }
      const r = await run(python, [script, file, model, o.language ?? ''], { signal: o.signal });
      if (r.code !== 0) throw new Error(`Local whisper failed: ${r.stderr.trim().split('\n').slice(-3).join(' ')}`);
      const parsed = JSON.parse(r.stdout.toString()) as RawTranscript;
      return { language: o.language ?? parsed.language, words: parsed.words };
    },
  };
}

export const whisperLocalProvider: TranscriptionProvider = whisperLocal();
