/**
 * main.log, written off main's thread: a line is queued and the call returns; the queue goes to disk in
 * one asynchronous append at a time, in order, so a chatty server process (the assistant at work)
 * never holds up the window. `flush()` waits until everything queued is on disk: main calls it when a
 * project closes and before the app quits.
 *
 * No API key is ever written: every key main has decrypted is replaced, and so is anything shaped like
 * a provider key (`sk-…`), whoever printed it.
 */
import { appendFile, mkdir } from 'node:fs/promises';
import { dirname } from 'node:path';

export interface Log {
  (message: string): void;
  /** A value that must never reach the log (a key main has decrypted). */
  secret(value: string): void;
  /** Resolves once every line logged so far is on disk (or could not be written). */
  flush(): Promise<void>;
}

const HIDDEN = '[key hidden]';
/** Anthropic's and OpenAI's key shapes: sk-ant-…, sk-proj-…, sk-… */
const KEY_SHAPE = /\bsk-[A-Za-z0-9][A-Za-z0-9_-]{11,}/g;

export function redact(text: string, secrets: Iterable<string>): string {
  let out = text;
  for (const s of secrets) if (out.includes(s)) out = out.split(s).join(HIDDEN);
  return out.replace(KEY_SHAPE, HIDDEN);
}

export function createLog(file: string, opts: { append?: (file: string, text: string) => Promise<void> } = {}): Log {
  const append = opts.append ?? ((f: string, text: string) => appendFile(f, text));
  const secrets = new Set<string>();
  let queue: string[] = [];
  let writing: Promise<void> | null = null;
  let folder: Promise<unknown> | null = null;

  const drain = async () => {
    while (queue.length) {
      const text = queue.join('');
      queue = [];
      try {
        folder ??= mkdir(dirname(file), { recursive: true });
        await folder;
        await append(file, text);
      } catch {
        // logging must never take the app down
      }
    }
    writing = null;
  };

  const log = ((message: string) => {
    queue.push(`${new Date().toISOString()} ${redact(message, secrets)}\n`);
    writing ??= drain();
  }) as Log;
  log.secret = (value) => {
    // a short value would hide ordinary words
    if (value.length >= 8) secrets.add(value);
  };
  log.flush = async () => {
    while (writing) await writing;
  };
  return log;
}
