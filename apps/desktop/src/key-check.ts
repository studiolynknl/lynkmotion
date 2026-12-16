/**
 * Checks one assistant key for main (see keys.ts checkKey), in a short-lived utility process so main
 * never loads a provider SDK. The key arrives by message, the status goes back the same way, and main
 * then stops this process. Nothing is logged. Tests run this file with Node's fork.
 */
import { createProvider } from '@lynkmotion/cli/assistant';
import { isProviderId, type KeyStatus } from '@lynkmotion/cli/assistant/keys';

interface Check { type: 'check'; provider: unknown; key: unknown; baseURL?: unknown }

const parent = process.parentPort
  ? { post: (m: unknown) => process.parentPort.postMessage(m), on: (fn: (m: Check) => void) => process.parentPort.on('message', (e) => fn(e.data as Check)) }
  : { post: (m: unknown) => void process.send?.(m), on: (fn: (m: Check) => void) => void process.on('message', (m) => fn(m as Check)) };

// main stops this process once it has the answer; it never outlives a lost main
setTimeout(() => process.exit(0), 60_000).unref();

parent.on((m) => {
  if (m?.type !== 'check') return;
  const check = async (): Promise<KeyStatus> => {
    if (!isProviderId(m.provider) || typeof m.key !== 'string') return 'invalid';
    try {
      return await createProvider(m.provider, { key: m.key, baseURL: typeof m.baseURL === 'string' ? m.baseURL : undefined }).check();
    } catch {
      return 'offline';
    }
  };
  void check().then((status) => parent.post({ type: 'checked', status }));
});
