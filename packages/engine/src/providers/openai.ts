import { readFile } from 'node:fs/promises';
import { basename } from 'node:path';
import { httpError, requireEnv, type RawTranscript, type TranscriptionProvider } from './types.ts';

interface OpenAIVerbose { language?: string; text?: string; words?: { word: string; start: number; end: number }[]; segments?: { text: string }[] }

/** Whisper word lists carry no punctuation; copy it back from the segment text. */
export function restorePunctuation(words: { word: string; start: number; end: number }[], text: string): RawTranscript['words'] {
  const tokens = text.split(/\s+/).filter(Boolean);
  const norm = (s: string) => s.toLowerCase().replace(/[^\p{L}\p{N}']+/gu, '');
  let ti = 0;
  return words.map((w) => {
    const target = norm(w.word);
    for (let k = ti; k < Math.min(tokens.length, ti + 4); k++) {
      if (norm(tokens[k]) === target) {
        ti = k + 1;
        return { text: tokens[k], start: w.start, end: w.end };
      }
    }
    return { text: w.word.trim(), start: w.start, end: w.end };
  });
}

export function parseOpenAI(json: OpenAIVerbose): RawTranscript {
  const text = json.text ?? (json.segments ?? []).map((s) => s.text).join(' ');
  return { language: json.language, words: restorePunctuation(json.words ?? [], text) };
}

export const openaiProvider: TranscriptionProvider = {
  name: 'openai',
  description: 'OpenAI Whisper API (whisper-1, word timestamps).',
  requires: 'OPENAI_API_KEY',
  available: () => !!process.env.OPENAI_API_KEY,
  async transcribe(file, opts) {
    const key = requireEnv('OPENAI_API_KEY', 'openai');
    const form = new FormData();
    form.append('file', new Blob([await readFile(file)]), basename(file));
    form.append('model', opts.model ?? 'whisper-1');
    form.append('response_format', 'verbose_json');
    form.append('timestamp_granularities[]', 'word');
    form.append('timestamp_granularities[]', 'segment');
    if (opts.language) form.append('language', opts.language);
    const res = await fetch(`${process.env.OPENAI_BASE_URL ?? 'https://api.openai.com/v1'}/audio/transcriptions`, {
      method: 'POST', headers: { Authorization: `Bearer ${key}` }, body: form, signal: opts.signal,
    });
    if (!res.ok) throw await httpError(res, 'OpenAI transcription');
    return parseOpenAI((await res.json()) as OpenAIVerbose);
  },
};
