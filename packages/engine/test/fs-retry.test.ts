import { describe, expect, it } from 'vitest';
import { renameRetry, renameRetrySync, retryDelayMs } from '../src/fs-retry.ts';

const busy = (code: string) => Object.assign(new Error(`${code}: busy`), { code });

describe('renameRetry', () => {
  it('retries while Windows reports the target as in use (EPERM/EBUSY/EACCES), then succeeds', async () => {
    const codes = ['EPERM', 'EBUSY', 'EACCES'];
    let calls = 0;
    await renameRetry('a', 'b', { rename: async () => { if (calls < codes.length) throw busy(codes[calls++]); calls++; }, delayMs: 1 });
    expect(calls).toBe(4);
  });

  it('gives up after its attempts and throws the last error', async () => {
    let calls = 0;
    await expect(renameRetry('a', 'b', { rename: async () => { calls++; throw busy('EPERM'); }, delayMs: 1, attempts: 5 })).rejects.toThrow(/EPERM/);
    expect(calls).toBe(5);
  });

  it('retries within a few milliseconds first, and still waits out a lock of seconds', () => {
    const waits = Array.from({ length: 19 }, (_, i) => retryDelayMs(i + 1));
    expect(waits[0]).toBeLessThanOrEqual(5);
    expect(waits.slice(0, 3).reduce((a, b) => a + b)).toBeLessThan(50);
    for (let i = 1; i < waits.length; i++) expect(waits[i]).toBeGreaterThanOrEqual(waits[i - 1]);
    expect(Math.max(...waits)).toBeLessThanOrEqual(300);
    // as long in all as the earlier fixed steps (50, 100, 150, 200, then 250 ms: 4,250 ms)
    expect(waits.reduce((a, b) => a + b)).toBeGreaterThanOrEqual(4200);
  });

  it('does not retry other errors', async () => {
    let calls = 0;
    await expect(renameRetry('a', 'b', { rename: async () => { calls++; throw busy('ENOENT'); }, delayMs: 1 })).rejects.toThrow(/ENOENT/);
    expect(calls).toBe(1);
  });
});

describe('renameRetrySync', () => {
  it('retries busy errors like renameRetry, for callers that must stay synchronous', () => {
    let calls = 0;
    renameRetrySync('a', 'b', { rename: () => { if (calls < 2) { calls++; throw busy('EPERM'); } calls++; }, delayMs: 1 });
    expect(calls).toBe(3);
  });

  it('gives up after its attempts and does not retry other errors', () => {
    let calls = 0;
    expect(() => renameRetrySync('a', 'b', { rename: () => { calls++; throw busy('EBUSY'); }, delayMs: 1, attempts: 4 })).toThrow(/EBUSY/);
    expect(calls).toBe(4);
    calls = 0;
    expect(() => renameRetrySync('a', 'b', { rename: () => { calls++; throw busy('ENOENT'); }, delayMs: 1 })).toThrow(/ENOENT/);
    expect(calls).toBe(1);
  });
});
