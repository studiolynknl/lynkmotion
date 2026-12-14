const ALPHABET = 'abcdefghijklmnopqrstuvwxyz0123456789';

/** Create a short, prefixed, human-readable id, e.g. `c_k3j9x0ab`. */
export function newId(prefix: string): string {
  let out = '';
  const bytes = new Uint8Array(8);
  globalThis.crypto.getRandomValues(bytes);
  for (const b of bytes) out += ALPHABET[b % ALPHABET.length];
  return `${prefix}_${out}`;
}
