import { existsSync } from 'node:fs';
import { readFile, rm } from 'node:fs/promises';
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

async function hasPywhispercpp() {
  try {
    const r = await run(PYTHON, ['-c', 'import pywhispercpp']);
    return r.code === 0;
  } catch {
    return false;
  }
}

export const whisperLocalProvider: TranscriptionProvider = {
  name: 'whisper',
  description: 'Local whisper.cpp — free and offline. Uses LYNK_WHISPER_BIN (whisper-cli) or Python pywhispercpp.',
  requires: 'whisper-cli (LYNK_WHISPER_BIN + LYNK_WHISPER_MODEL) or `pip install pywhispercpp`',
  async available() {
    return (!!process.env.LYNK_WHISPER_BIN && !!process.env.LYNK_WHISPER_MODEL) || (await hasPywhispercpp());
  },
  async transcribe(file, opts) {
    const model = opts.model ?? process.env.LYNK_WHISPER_MODEL ?? (opts.language && opts.language !== 'en' ? 'base' : 'base.en');
    const bin = process.env.LYNK_WHISPER_BIN;
    if (bin) {
      const outBase = `${file}.whisper`;
      const r = await run(bin, ['-m', model, '-f', file, '-oj', '-of', outBase, '-ml', '1', '-sow', '-l', opts.language ?? 'auto', '-np']);
      if (r.code !== 0 || !existsSync(`${outBase}.json`)) throw new Error(`whisper-cli failed: ${r.stderr.trim().split('\n').pop()}`);
      const json = JSON.parse(await readFile(`${outBase}.json`, 'utf8'));
      await rm(`${outBase}.json`, { force: true });
      return parseWhisperCppJson(json);
    }
    if (!(await hasPywhispercpp())) {
      throw new Error('Local transcription needs whisper.cpp: `pip install pywhispercpp` (models download automatically), or set LYNK_WHISPER_BIN to whisper-cli and LYNK_WHISPER_MODEL to a ggml model file.');
    }
    const r = await run(PYTHON, [SCRIPT, file, model, opts.language ?? ''], { signal: opts.signal });
    if (r.code !== 0) throw new Error(`Local whisper failed: ${r.stderr.trim().split('\n').slice(-3).join(' ')}`);
    const parsed = JSON.parse(r.stdout.toString()) as RawTranscript;
    return { language: opts.language ?? parsed.language, words: parsed.words };
  },
};
