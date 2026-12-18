export interface RawWord { text: string; start: number; end: number; confidence?: number; speaker?: string }
export interface RawTranscript { language?: string; words: RawWord[] }

export interface TranscribeOptions { language?: string; model?: string; signal?: AbortSignal }

export interface TranscriptionProvider {
  name: string;
  description: string;
  /** Env vars / tools this provider needs, shown in errors and `lynk providers`. */
  requires: string;
  available(): boolean | Promise<boolean>;
  transcribe(audioFile: string, opts: TranscribeOptions): Promise<RawTranscript>;
}

/** `ms` as the time limit in an error message: seconds up to two minutes, minutes beyond. */
function duration(ms: number): string {
  return ms < 120_000 ? `${Math.round(ms / 1000)} s` : `${Math.round(ms / 60_000)} min`;
}

/**
 * Run `work` with a signal that aborts when `close` does (the project closed) or after `ms`; then
 * the error says that `what` did not finish within that time. The timer stops with the work.
 */
export async function withTimeLimit<T>(close: AbortSignal, ms: number, what: string, work: (signal: AbortSignal) => Promise<T>): Promise<T> {
  const late = new AbortController();
  const timer = setTimeout(() => late.abort(new Error(`${what} did not finish within ${duration(ms)}.`)), ms);
  try {
    return await work(AbortSignal.any([close, late.signal]));
  } finally {
    clearTimeout(timer);
  }
}

export function requireEnv(name: string, provider: string): string {
  const v = process.env[name];
  if (!v) throw new Error(`The ${provider} provider needs the ${name} environment variable (an API key).`);
  return v;
}

export async function httpError(res: Response, what: string): Promise<Error> {
  let body = '';
  try { body = (await res.text()).slice(0, 400); } catch { /* ignore */ }
  return new Error(`${what} failed: HTTP ${res.status} ${res.statusText}${body ? ` — ${body}` : ''}`);
}
