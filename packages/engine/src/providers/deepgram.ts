import { readFile } from 'node:fs/promises';
import { httpError, requireEnv, type RawTranscript, type TranscriptionProvider } from './types.ts';

interface DeepgramResponse {
  results?: { channels?: { detected_language?: string; alternatives?: { words?: { word: string; punctuated_word?: string; start: number; end: number; confidence?: number; speaker?: number }[] }[] }[] };
}

export function parseDeepgram(json: DeepgramResponse): RawTranscript {
  const ch = json.results?.channels?.[0];
  const words = ch?.alternatives?.[0]?.words ?? [];
  return {
    language: ch?.detected_language,
    words: words.map((w) => ({ text: w.punctuated_word ?? w.word, start: w.start, end: w.end, confidence: w.confidence, speaker: w.speaker === undefined ? undefined : `S${w.speaker}` })),
  };
}

export const deepgramProvider: TranscriptionProvider = {
  name: 'deepgram',
  description: 'Deepgram Nova (punctuation, speaker diarization, many languages).',
  requires: 'DEEPGRAM_API_KEY',
  available: () => !!process.env.DEEPGRAM_API_KEY,
  async transcribe(file, opts) {
    const key = requireEnv('DEEPGRAM_API_KEY', 'deepgram');
    const q = new URLSearchParams({ model: opts.model ?? 'nova-3', smart_format: 'true', punctuate: 'true', diarize: 'true' });
    if (opts.language) q.set('language', opts.language);
    else q.set('detect_language', 'true');
    const res = await fetch(`https://api.deepgram.com/v1/listen?${q}`, {
      method: 'POST', headers: { Authorization: `Token ${key}`, 'Content-Type': 'audio/mpeg' }, body: await readFile(file), signal: opts.signal,
    });
    if (!res.ok) throw await httpError(res, 'Deepgram transcription');
    return parseDeepgram((await res.json()) as DeepgramResponse);
  },
};
