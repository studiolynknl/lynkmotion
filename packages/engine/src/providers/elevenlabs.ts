import { readFile } from 'node:fs/promises';
import { basename } from 'node:path';
import { httpError, requireEnv, type RawTranscript, type TranscriptionProvider } from './types.ts';

interface ScribeResponse { language_code?: string; words?: { text: string; start: number; end: number; type?: string; speaker_id?: string; logprob?: number }[] }

export function parseElevenLabs(json: ScribeResponse): RawTranscript {
  return {
    language: json.language_code,
    words: (json.words ?? []).filter((w) => (w.type ?? 'word') === 'word' && w.text.trim()).map((w) => ({ text: w.text.trim(), start: w.start, end: w.end, speaker: w.speaker_id })),
  };
}

export const elevenlabsProvider: TranscriptionProvider = {
  name: 'elevenlabs',
  description: 'ElevenLabs Scribe (word timestamps, diarization, 99 languages).',
  requires: 'ELEVENLABS_API_KEY',
  available: () => !!process.env.ELEVENLABS_API_KEY,
  async transcribe(file, opts) {
    const key = requireEnv('ELEVENLABS_API_KEY', 'elevenlabs');
    const form = new FormData();
    form.append('file', new Blob([await readFile(file)]), basename(file));
    form.append('model_id', opts.model ?? process.env.LYNK_ELEVENLABS_MODEL ?? 'scribe_v1');
    form.append('diarize', 'true');
    if (opts.language) form.append('language_code', opts.language);
    const res = await fetch('https://api.elevenlabs.io/v1/speech-to-text', { method: 'POST', headers: { 'xi-api-key': key }, body: form, signal: opts.signal });
    if (!res.ok) throw await httpError(res, 'ElevenLabs transcription');
    return parseElevenLabs((await res.json()) as ScribeResponse);
  },
};
