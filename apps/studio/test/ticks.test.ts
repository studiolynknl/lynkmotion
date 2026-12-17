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

import { tickLefts } from '../src/lib/ticks.ts';

describe('tickLefts', () => {
  const o = { clipStart: 10, start: 10, width: 100, zoom: 20, moving: false };
  it('places ticks from the clip start', () => {
    expect(tickLefts([11, 13], o)).toEqual([20, 60]);
  });
  it('a move drag carries the ticks along with the clip', () => {
    expect(tickLefts([11, 13], { ...o, start: 12.5, moving: true })).toEqual([20, 60]);
  });
  it('a left trim keeps the ticks on their content', () => {
    expect(tickLefts([11, 13], { ...o, start: 12, width: 60 })).toEqual([20]);
  });
  it('drops ticks outside the visible clip', () => {
    expect(tickLefts([11, 13, 16], { ...o, start: 12, width: 60 })).toEqual([20]);
    expect(tickLefts([11, 13], { ...o, width: 30 })).toEqual([20]);
  });
});
