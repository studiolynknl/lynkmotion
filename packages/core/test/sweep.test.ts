import { describe, expect, it } from 'vitest';
import { applyOps, parseTime, toTimecode, type Project } from '../src/index.ts';
import { fixtureProject, fixtureTranscript } from './fixtures.ts';

function ok(project: Project, ops: unknown[], ctx = {}) {
  const r = applyOps(project, ops as any, ctx);
  if (!r.ok) throw new Error(JSON.stringify(r.error));
  return r;
}
function err(project: Project, ops: unknown[], ctx = {}) {
  const r = applyOps(project, ops as any, ctx);
  if (r.ok) throw new Error('expected failure');
  return r.error;
}

describe('prototype safety (core-1, core-12)', () => {
  it('does not pollute Object.prototype through clip.update set', () => {
    const op = JSON.parse('{"op":"clip.update","id":"c_t","set":{"style":{"__proto__":{"polluted1":"yes"}}}}');
    applyOps(fixtureProject(), [op]);
    const op2 = JSON.parse('{"op":"clip.update","id":"c_t","set":{"__proto__":{"polluted2":"yes"}}}');
    applyOps(fixtureProject(), [op2]);
    expect(({} as any).polluted1).toBeUndefined();
    expect(({} as any).polluted2).toBeUndefined();
  });

  it('reports inherited names as unknown keys, not a TypeError', () => {
    for (const k of ['constructor', 'toString']) {
      const set = JSON.parse(`{"${k}":{"a":1}}`);
      const e = err(fixtureProject(), [{ op: 'clip.update', id: 'c_t', set }]);
      expect(e.code, k).toBe('INVALID');
    }
  });
});

describe('invalid times fail as BAD_TIME (core-3)', () => {
  it('clip.add duration', () => {
    const e = err(fixtureProject(), [{ op: 'clip.add', trackId: 't_over', clip: { type: 'text', text: 'hi', start: 0, duration: '3 seconds' } }]);
    expect(e.code).toBe('BAD_TIME');
    expect(e.opIndex).toBe(0);
    expect(e.path).toBeTruthy();
  });
  it('clip.update set.start', () => {
    const e = err(fixtureProject(), [{ op: 'clip.update', id: 'c_t', set: { start: 'abc' } }]);
    expect(e.code).toBe('BAD_TIME');
    expect(e.opIndex).toBe(0);
    expect(e.path).toBe('set.start');
  });
});

describe('timecode round trip (core-8)', () => {
  it('parseTime reads HH:MM:SS:FF as a frame count at 29.97', () => {
    for (const t of [0, 1.5, 600, 3600, 5000.2]) {
      const tc = toTimecode(t, 29.97);
      expect(toTimecode(parseTime(tc, 29.97), 29.97)).toBe(tc);
    }
  });
});
