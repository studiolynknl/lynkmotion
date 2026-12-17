/**
 * Text from a provider's error, made safe to show and to log: a provider's own message can repeat the
 * key it was sent. Everything that leaves the provider module as text goes through here first.
 */

/** The longest text shown or logged from a provider error. */
export const REDACT_MAX = 300;

/**
 * `text` without the key (when given), anything shaped like a key (`sk-…`), a `Bearer` value and any
 * long token-like run (base64, ids), each replaced by `•••`; cut to 300 characters after replacing, so
 * the cut never leaves half a key.
 */
export function redact(text: string, key: string | undefined): string {
  let out = text;
  if (key) out = out.split(key).join('•••');
  out = out
    .replace(/sk-[A-Za-z0-9_-]{8,}/g, '•••')
    .replace(/Bearer\s+\S+/gi, '•••')
    .replace(/[A-Za-z0-9+/=_-]{32,}/g, '•••');
  return out.slice(0, REDACT_MAX);
}

/**
 * `text` for a log line: only the given keys, `sk-…` shapes and `Bearer` values replaced by `•••`.
 * Not cut and without the long-run rule, so a crash stack keeps its length and its long paths.
 */
export function redactKeys(text: string, keys: readonly (string | undefined)[]): string {
  let out = text;
  for (const key of keys) if (key) out = out.split(key).join('•••');
  return out.replace(/sk-[A-Za-z0-9_-]{8,}/g, '•••').replace(/Bearer\s+\S+/gi, '•••');
}

/**
 * `text` made safe with the key the provider already holds (its own `redact`): the full redaction for
 * what the page shows, or with `log` the key-only one for a log line. A provider without a key (a
 * scripted one) gets the patterns alone.
 */
export function redactFor(provider: { redact?(text: string, log?: boolean): string } | undefined, text: string, log = false): string {
  if (provider?.redact) return provider.redact(text, log);
  return log ? redactKeys(text, []) : redact(text, undefined);
}
