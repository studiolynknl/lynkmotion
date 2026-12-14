import { describe, expect, it } from 'vitest';
import { cssVar } from '../src/lib/cssVar.ts';

describe('cssVar', () => {
  it('returns the fallback where there is no document', () => {
    expect(cssVar('--white', 'white')).toBe('white');
    expect(cssVar('--white')).toBe('');
  });
});
