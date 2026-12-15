import { describe, expect, it } from 'vitest';
import { renameRetry, renameRetrySync } from '../src/fs-retry.ts';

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
