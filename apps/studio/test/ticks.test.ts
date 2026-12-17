import { describe, expect, it } from 'vitest';
import { visibleTicks } from '../src/lib/ticks.ts';

describe('visibleTicks', () => {
  it('hides ticks that would sit closer than 4 px', () => {
    expect(visibleTicks([0, 0.1], 20)).toEqual([]);
  });
  it('keeps ticks that are far enough apart', () => {
    expect(visibleTicks([0, 0.5], 20)).toEqual([0, 0.5]);
  });
  it('depends on the zoom and on minPx', () => {
    expect(visibleTicks([0, 0.1], 100)).toEqual([0, 0.1]);
    expect(visibleTicks([0, 0.5], 20, 20)).toEqual([]);
  });
  it('handles unsorted input and none', () => {
    expect(visibleTicks([], 20)).toEqual([]);
    expect(visibleTicks([1, 0], 20)).toEqual([0, 1]);
  });
});
