import { chmodSync, existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  ProjectStore, parseDeepgram, parseElevenLabs, parseOpenAI, parseSubtitles, parseTranscriptJson, parseWhisperCppJson,
  resolveProvider, resolveWhisperModel, toTranscript, transcribeMedia, whisperLocal, whisperLocalProvider, removeBgProvider,
  cutoutLimits, cutoutMedia, transcribeLimits,
} from '../src/index.ts';
import { speechVideo, tempDir, testMedia } from './fixtures.ts';

describe('provider response parsing', () => {
  it('openai: restores punctuation from the segment text', () => {
    const r = parseOpenAI({ language: 'english', text: 'Hello, world. Bye!', words: [{ word: 'Hello', start: 0, end: 0.4 }, { word: 'world', start: 0.5, end: 0.9 }, { word: 'Bye', start: 1.2, end: 1.5 }] });
    expect(r.words.map((w) => w.text)).toEqual(['Hello,', 'world.', 'Bye!']);
  });

  it('deepgram: punctuated words and speakers', () => {
    const r = parseDeepgram({ results: { channels: [{ detected_language: 'nl', alternatives: [{ words: [{ word: 'hallo', punctuated_word: 'Hallo,', start: 0.1, end: 0.4, confidence: 0.9, speaker: 1 }] }] }] } });
    expect(r).toEqual({ language: 'nl', words: [{ text: 'Hallo,', start: 0.1, end: 0.4, confidence: 0.9, speaker: 'S1' }] });
  });

  it('elevenlabs: keeps only word tokens', () => {
    const r = parseElevenLabs({ language_code: 'en', words: [{ text: 'Hi', start: 0, end: 0.2, type: 'word' }, { text: ' ', start: 0.2, end: 0.3, type: 'spacing' }, { text: '(laughs)', start: 0.3, end: 0.8, type: 'audio_event' }] });
    expect(r.words.map((w) => w.text)).toEqual(['Hi']);
  });

  it('whisper.cpp JSON: one segment per word, milliseconds', () => {
    const r = parseWhisperCppJson({ result: { language: 'en' }, transcription: [{ offsets: { from: 0, to: 320 }, text: ' Hello' }, { offsets: { from: 320, to: 600 }, text: ' [BLANK_AUDIO]' }] });
    expect(r.words).toEqual([{ text: 'Hello', start: 0, end: 0.32 }]);
  });

  it('SRT/VTT: cues are split into evenly timed words', () => {
    const srt = '1\n00:00:01,000 --> 00:00:02,000\nHello big world\n\n2\n00:00:03,000 --> 00:00:03,500\n<i>Bye</i>\n';
    const r = parseSubtitles(srt);
    expect(r.words.map((w) => w.text)).toEqual(['Hello', 'big', 'world', 'Bye']);
    expect(r.words[0].start).toBe(1);
    expect(r.words[2].end).toBeLessThanOrEqual(2);
    expect(r.words[3].start).toBe(3);
    expect(parseSubtitles('WEBVTT\n\n00:01.000 --> 00:02.000\nHi there').words).toHaveLength(2);
  });

  it('transcript JSON import accepts several shapes', () => {
    expect(parseTranscriptJson({ words: [{ word: 'a', start: 0, end: 1 }] }).words[0].text).toBe('a');
    expect(() => parseTranscriptJson({ foo: 1 })).toThrow(/Unrecognised/);
  });

  it('assigns stable word ids', () => {
    const t = toTranscript('m_abcdefgh', { words: [{ text: 'x', start: 0.1234, end: 0.2 }] }, 'test');
    expect(t.words[0].id).toBe('w_abcd0000');
    expect(t.words[0].start).toBe(0.123);
  });
});

describe('provider selection and errors', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('names the missing env var', async () => {
    const old = process.env.REMOVEBG_API_KEY;
    delete process.env.REMOVEBG_API_KEY;
    await expect(removeBgProvider.cutout('x.png', tempDir())).rejects.toThrow(/REMOVEBG_API_KEY/);
    if (old) process.env.REMOVEBG_API_KEY = old;
  });

  it('rejects unknown provider names with the options', async () => {
    await expect(resolveProvider('nope')).rejects.toThrow(/whisper, openai, deepgram, elevenlabs/);
  });

  it('openai provider sends a multipart request and maps the answer', async () => {
    process.env.OPENAI_API_KEY = 'test-key';
    const calls: { url: string; init: RequestInit }[] = [];
    vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
      calls.push({ url, init });
      return new Response(JSON.stringify({ language: 'en', text: 'Hi.', words: [{ word: 'Hi', start: 0, end: 0.3 }] }), { status: 200 });
    });
    const dir = tempDir();
    const audio = join(dir, 'a.mp3');
    writeFileSync(audio, 'fake');
    const { openaiProvider } = await import('../src/index.ts');
    const r = await openaiProvider.transcribe(audio, {});
    expect(calls[0].url).toMatch(/audio\/transcriptions$/);
    expect((calls[0].init.headers as Record<string, string>).Authorization).toBe('Bearer test-key');
    expect((calls[0].init.body as FormData).getAll('timestamp_granularities[]')).toContain('word');
    expect(r.words[0].text).toBe('Hi.');
    delete process.env.OPENAI_API_KEY;
  });
});

describe('whisper models by name', () => {
  const okFetch = (calls: string[]) => (async (url: string) => {
    calls.push(String(url));
    return new Response(new Uint8Array([1, 2, 3]), { status: 200 });
  }) as unknown as typeof fetch;

  it('downloads a named ggml model once into the models folder', async () => {
    const dir = tempDir();
    const calls: string[] = [];
    const path = await resolveWhisperModel('base', { dir, fetch: okFetch(calls) });
    expect(path).toBe(join(dir, 'ggml-base.bin'));
    expect([...readFileSync(path)]).toEqual([1, 2, 3]);
    expect(calls).toEqual(['https://huggingface.co/ggerganov/whisper.cpp/resolve/main/ggml-base.bin']);
    await resolveWhisperModel('base', { dir, fetch: okFetch(calls) });
    expect(calls).toHaveLength(1);
  });

  it('returns a model file path unchanged', async () => {
    const file = join(tempDir(), 'my model.bin');
    writeFileSync(file, 'x');
    expect(await resolveWhisperModel(file, { fetch: okFetch([]) })).toBe(file);
  });

  it('leaves no partial file when the download fails, and rejects unknown names', async () => {
    const dir = tempDir();
    const failing = (async () => new Response('nope', { status: 404 })) as unknown as typeof fetch;
    await expect(resolveWhisperModel('base', { dir, fetch: failing })).rejects.toThrow(/Could not download whisper model "base".*404/);
    expect(readdirSync(dir)).toEqual([]);
    await expect(resolveWhisperModel('../../evil', { dir, fetch: okFetch([]) })).rejects.toThrow(/Unknown whisper model/);
    expect(existsSync(join(dir, 'ggml-base.bin'))).toBe(false);
  });
});

describe('local whisper without whisper-cli', () => {
  const prev = process.env.LYNK_WHISPER_BIN;
  afterEach(() => { if (prev === undefined) delete process.env.LYNK_WHISPER_BIN; else process.env.LYNK_WHISPER_BIN = prev; });

  it.runIf(process.platform !== 'win32')('falls back to pywhispercpp only when its script is there, and otherwise names whisper.cpp', async () => {
    delete process.env.LYNK_WHISPER_BIN;
    const dir = tempDir();
    // a Python that has every module: it notes each run
    const runs = join(dir, 'runs.log');
    const python = join(dir, 'python3');
    writeFileSync(python, `#!/bin/sh\necho "$@" >> "${runs}"\necho '{"words":[]}'\n`);
    chmodSync(python, 0o755);
    // the desktop app's bundle has no scripts/whisper_transcribe.py
    const bundled = whisperLocal({ script: join(dir, 'scripts', 'whisper_transcribe.py'), python });
    expect(await bundled.available()).toBe(false);
    const err = await bundled.transcribe(join(dir, 'a.wav'), { language: 'en' }).then(() => null, (e: Error) => e.message);
    expect(err).toMatch(/whisper\.cpp/);
    expect(err).toMatch(/LYNK_WHISPER_BIN/);
    expect(err).not.toMatch(/pywhispercpp/);
    expect(existsSync(runs)).toBe(false);
    // from the sources, where the script is, pywhispercpp still works
    const script = join(dir, 'whisper_transcribe.py');
    writeFileSync(script, '');
    const source = whisperLocal({ script, python });
    expect(await source.available()).toBe(true);
    expect(await source.transcribe(join(dir, 'a.wav'), { language: 'en' })).toEqual({ language: 'en', words: [] });
  });
});

const localWhisper = await whisperLocalProvider.available();

describe('transcribeMedia', () => {
  it('imports an SRT as the transcript of a media asset', async () => {
    const dir = tempDir();
    const s = await ProjectStore.init(dir, {});
    const a = await s.importMedia(testMedia().talk, { analyze: false });
    const srt = join(dir, 'c.srt');
    writeFileSync(srt, '1\n00:00:00,500 --> 00:00:01,500\nHallo daar\n');
    const t = await transcribeMedia(s, a.id, { from: srt });
    expect(t.words.map((w) => w.text)).toEqual(['Hallo', 'daar']);
    expect(s.transcripts[a.id].provider).toBe('import:srt');
  });

  it('keeps an existing transcript (and its hand corrections) unless forced', async () => {
    const dir = tempDir();
    const s = await ProjectStore.init(dir, {});
    const a = await s.importMedia(testMedia().talk, { analyze: false });
    const first = join(dir, 'a.srt');
    const second = join(dir, 'b.srt');
    writeFileSync(first, '1\n00:00:00,500 --> 00:00:01,500\nHallo daar\n');
    writeFileSync(second, '1\n00:00:00,500 --> 00:00:01,500\nTotaal anders\n');
    await transcribeMedia(s, a.id, { from: first });
    await expect(transcribeMedia(s, a.id, { from: second })).rejects.toThrow(/already has a transcript.*force/s);
    expect(s.transcripts[a.id].words.map((w) => w.text)).toEqual(['Hallo', 'daar']);
    const t = await transcribeMedia(s, a.id, { from: second, force: true });
    expect(t.words.map((w) => w.text)).toEqual(['Totaal', 'anders']);
  });

  it.runIf(localWhisper)('transcribes real speech locally with word timestamps', async () => {
    const s = await ProjectStore.init(tempDir(), {});
    const a = await s.importMedia(speechVideo(), { analyze: false });
    const t = await transcribeMedia(s, a.id, { provider: 'whisper', language: 'en' });
    const text = t.words.map((w) => w.text.toLowerCase()).join(' ');
    expect(text).toMatch(/hello/);
    expect(text).toMatch(/better reels/);
    const tips = t.words.find((w) => /better/i.test(w.text))!;
    expect(tips.start).toBeGreaterThan(3); // after the first sentence + 1.5 s pause
    for (let i = 1; i < t.words.length; i++) expect(t.words[i].start).toBeGreaterThanOrEqual(t.words[i - 1].start);
  });
});

describe('stopping transcription and cut-out', () => {
  const saved = { bin: process.env.LYNK_WHISPER_BIN, model: process.env.LYNK_WHISPER_MODEL, key: process.env.REMOVEBG_API_KEY };
  const defaults = { transcribe: { ...transcribeLimits }, cutout: { ...cutoutLimits } };
  afterEach(() => {
    for (const [name, v] of [['LYNK_WHISPER_BIN', saved.bin], ['LYNK_WHISPER_MODEL', saved.model], ['REMOVEBG_API_KEY', saved.key]] as const) {
      if (v === undefined) delete process.env[name]; else process.env[name] = v;
    }
    Object.assign(transcribeLimits, defaults.transcribe);
    Object.assign(cutoutLimits, defaults.cutout);
    vi.unstubAllGlobals();
  });

  /** A whisper-cli that notes its pid and then runs for a minute. */
  function slowWhisper(dir: string) {
    const pidFile = join(dir, 'whisper.pid');
    const bin = join(dir, 'whisper-cli');
    writeFileSync(bin, `#!/bin/sh\necho $$ > "${pidFile}"\nexec sleep 60\n`);
    chmodSync(bin, 0o755);
    const model = join(dir, 'ggml-test.bin');
    writeFileSync(model, '');
    process.env.LYNK_WHISPER_BIN = bin;
    process.env.LYNK_WHISPER_MODEL = model;
    return pidFile;
  }

  /** `p` settled, or 'still running' after `ms`. */
  const settledWithin = (p: Promise<unknown>, ms: number) => Promise.race([p.then(() => 'resolved', (e: Error) => e.message), new Promise((r) => setTimeout(() => r('still running'), ms))]);

  it.runIf(process.platform === 'linux')('closing the project stops a running local transcription', async () => {
    const dir = tempDir();
    const pidFile = slowWhisper(dir);
    const s = await ProjectStore.init(join(dir, 'p'), {});
    const a = await s.importMedia(testMedia().talk, { analyze: false });
    const running = transcribeMedia(s, a.id, { provider: 'whisper' });
    await expect.poll(() => existsSync(pidFile), { timeout: 10_000 }).toBe(true);
    const pid = Number(readFileSync(pidFile, 'utf8'));
    await s.close();
    expect(await settledWithin(running, 5_000)).toMatch(/closed/);
    expect(alive(pid)).toBe(false);
    expect(s.transcripts[a.id]).toBeUndefined();
  });

  it.runIf(process.platform === 'linux')('stops a transcription that runs past its time limit', async () => {
    const dir = tempDir();
    const pidFile = slowWhisper(dir);
    Object.assign(transcribeLimits, { baseMs: 1_000, perSecondMs: 0 });
    const s = await ProjectStore.init(join(dir, 'p'), {});
    const a = await s.importMedia(testMedia().talk, { analyze: false });
    expect(await settledWithin(transcribeMedia(s, a.id, { provider: 'whisper' }), 10_000)).toMatch(/did not finish within 1 s/);
    expect(alive(Number(readFileSync(pidFile, 'utf8')))).toBe(false);
    await s.close();
  });

  it('closing the project or a time limit stops a cut-out', async () => {
    process.env.REMOVEBG_API_KEY = 'test-key';
    // remove.bg never answers
    vi.stubGlobal('fetch', (_url: string, init: RequestInit) => new Promise((_, reject) => init.signal?.addEventListener('abort', () => reject(init.signal!.reason))));
    const s = await ProjectStore.init(tempDir(), {});
    const logo = await s.importMedia(testMedia().logo, { analyze: false });
    const cutting = cutoutMedia(s, logo.id, 'removebg');
    await new Promise((r) => setTimeout(r, 200));
    await s.close();
    expect(await settledWithin(cutting, 5_000)).toMatch(/closed/);

    cutoutLimits.ms = 500;
    const s2 = await ProjectStore.init(tempDir(), {});
    const logo2 = await s2.importMedia(testMedia().logo, { analyze: false });
    expect(await settledWithin(cutoutMedia(s2, logo2.id, 'removebg'), 5_000)).toMatch(/did not finish within/);
    await s2.close();
  });
});

/** Whether process `pid` still runs (a zombie has ended). */
function alive(pid: number): boolean {
  try {
    return readFileSync(`/proc/${pid}/stat`, 'utf8').split(') ')[1]?.[0] !== 'Z';
  } catch {
    return false;
  }
}
