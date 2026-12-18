import { mkdir, readFile, rm } from 'node:fs/promises';
import { extname, join } from 'node:path';
import type { Transcript } from '@lynkmotion/core';
import { ffmpeg } from '../ffmpeg.ts';
import type { ProjectStore } from '../store.ts';
import { deepgramProvider } from './deepgram.ts';
import { elevenlabsProvider } from './elevenlabs.ts';
import { openaiProvider } from './openai.ts';
import { parseSubtitles, parseTranscriptJson } from './subtitles.ts';
import { withTimeLimit, type RawTranscript, type TranscriptionProvider } from './types.ts';
import { whisperLocalProvider } from './whisper-local.ts';

export const TRANSCRIPTION_PROVIDERS: Record<string, TranscriptionProvider> = {
  whisper: whisperLocalProvider,
  openai: openaiProvider,
  deepgram: deepgramProvider,
  elevenlabs: elevenlabsProvider,
};

/** Pick a provider: explicit name, LYNK_TRANSCRIBE_PROVIDER, or the first available. */
export async function resolveProvider(name?: string): Promise<TranscriptionProvider> {
  const wanted = name ?? process.env.LYNK_TRANSCRIBE_PROVIDER;
  if (wanted) {
    const p = TRANSCRIPTION_PROVIDERS[wanted];
    if (!p) throw new Error(`Unknown transcription provider "${wanted}". Options: ${Object.keys(TRANSCRIPTION_PROVIDERS).join(', ')}.`);
    return p;
  }
  for (const p of Object.values(TRANSCRIPTION_PROVIDERS)) if (await p.available()) return p;
  throw new Error(`No transcription provider available. Options:\n${Object.values(TRANSCRIPTION_PROVIDERS).map((p) => `- ${p.name}: ${p.description} Needs ${p.requires}.`).join('\n')}\nOr import subtitles: lynk transcribe <project> <mediaId> --from captions.srt`);
}

/** Give words stable ids w_<mediaShort>_<n> and clean timings. */
export function toTranscript(mediaId: string, raw: RawTranscript, provider: string): Transcript {
  const short = mediaId.replace(/^m_/, '').slice(0, 4);
  const words = raw.words
    .filter((w) => w.text && Number.isFinite(w.start) && Number.isFinite(w.end))
    .map((w, i) => ({
      id: `w_${short}${String(i).padStart(4, '0')}`,
      text: w.text,
      start: Math.max(0, +w.start.toFixed(3)),
      end: Math.max(+w.start.toFixed(3), +w.end.toFixed(3)),
      ...(w.confidence !== undefined ? { confidence: Math.max(0, Math.min(1, w.confidence)) } : {}),
      ...(w.speaker !== undefined ? { speaker: w.speaker } : {}),
    }));
  return { format: 'lynkmotion.transcript', version: 1, mediaId, language: raw.language, provider, words };
}

/** Extract mono 16 kHz audio suited for speech APIs. */
export async function extractSpeechAudio(input: string, outDir: string, format: 'wav' | 'mp3', signal?: AbortSignal): Promise<string> {
  await mkdir(outDir, { recursive: true });
  const out = join(outDir, `speech-${Date.now()}-${Math.random().toString(36).slice(2, 6)}.${format}`);
  const codec = format === 'wav' ? ['-c:a', 'pcm_s16le'] : ['-c:a', 'libmp3lame', '-b:a', '64k'];
  try {
    await ffmpeg(['-y', '-i', input, '-vn', '-ac', '1', '-ar', '16000', ...codec, out], { signal });
  } catch (e) {
    await rm(out, { force: true });
    throw e;
  }
  return out;
}

/**
 * How long a transcription may run before it is stopped: an hour (a model download included), plus
 * 4 s per second of audio, about 4 times local whisper's large model on a slow CPU. Closing the
 * project stops it sooner. Tests lower them.
 */
export const transcribeLimits = { baseMs: 60 * 60_000, perSecondMs: 4_000 };

export interface TranscribeMediaOptions {
  provider?: string; language?: string; model?: string; from?: string;
  /** Replace an existing transcript. Without it, transcribing media that already has one fails, so hand corrections are never lost by accident. */
  force?: boolean;
  /** Who asked, for the change event: 'studio', 'mcp', 'cli'. Default 'transcribe'. */
  source?: string;
}

/** Transcribe a media asset (or import subtitles) and save transcripts/<id>.json. */
export async function transcribeMedia(store: ProjectStore, mediaId: string, opts: TranscribeMediaOptions = {}): Promise<Transcript> {
  const asset = store.project.media.find((m) => m.id === mediaId);
  if (!asset) throw new Error(`Media ${mediaId} not found.`);
  const existing = store.transcripts[mediaId];
  if (existing && !opts.force) {
    throw new Error(`Media ${mediaId} already has a transcript (${existing.words.length} words, ${existing.provider}). Replacing it loses any hand corrections; pass force (CLI: --force) to replace it anyway.`);
  }
  let raw: RawTranscript;
  let providerName: string;
  if (opts.from) {
    const text = await readFile(opts.from, 'utf8');
    raw = extname(opts.from).toLowerCase() === '.json' ? parseTranscriptJson(JSON.parse(text)) : parseSubtitles(text);
    providerName = `import:${extname(opts.from).slice(1)}`;
  } else {
    if (!asset.probe.hasAudio) throw new Error(`Media ${mediaId} has no audio to transcribe.`);
    const provider = await resolveProvider(opts.provider);
    const limit = transcribeLimits.baseMs + (asset.probe.duration ?? 0) * transcribeLimits.perSecondMs;
    // closing the project stops it (the API call, or whisper-cli and its CPU), and so does the time limit
    raw = await withTimeLimit(store.closeSignal, limit, 'Transcription', async (signal) => {
      const audio = await extractSpeechAudio(store.mediaPath(asset), store.paths.tmp, provider.name === 'whisper' ? 'wav' : 'mp3', signal);
      try {
        return await provider.transcribe(audio, { language: opts.language, model: opts.model, signal });
      } finally {
        await rm(audio, { force: true });
      }
    });
    providerName = provider.name;
  }
  if (opts.language) raw.language = opts.language;
  const transcript = toTranscript(mediaId, raw, providerName);
  await store.saveTranscript(mediaId, transcript, opts.source);
  return transcript;
}
