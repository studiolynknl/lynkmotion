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
