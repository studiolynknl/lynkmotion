import { describe, expect, it } from 'vitest';
import { parseTime, snapTime, toTimecode, newId } from '../src/index.ts';

describe('time utilities', () => {
  it('formats timecode HH:MM:SS:FF', () => {
    expect(toTimecode(1.5, 30)).toBe('00:00:01:15');
    expect(toTimecode(3661 + 2 / 30, 30)).toBe('01:01:01:02');
    expect(toTimecode(0, 25)).toBe('00:00:00:00');
  });

  it('parses numbers, seconds strings, timecode and m:ss', () => {
    expect(parseTime('00:00:01:15', 30)).toBe(1.5);
    expect(parseTime(2.25, 30)).toBe(2.25);
    expect(parseTime('1.5s', 30)).toBe(1.5);
    expect(parseTime('1:02.5', 30)).toBe(62.5);
    expect(() => parseTime('banana', 30)).toThrow(/time/i);
  });

  it('snaps to the frame grid', () => {
    expect(snapTime(0.0333, 30)).toBeCloseTo(1 / 30, 10);
    expect(snapTime(1.49, 30)).toBeCloseTo(45 / 30, 10);
    expect(snapTime(-0.001, 30)).toBe(0);
  });

  it('creates prefixed ids', () => {
    expect(newId('c')).toMatch(/^c_[a-z0-9]{8}$/);
    expect(newId('c')).not.toBe(newId('c'));
  });
});
