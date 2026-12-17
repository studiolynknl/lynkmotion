import { appendFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { appendActivity, readActivity, type ActivityEntry } from '../src/activity.ts';
import { tempDir } from './fixtures.ts';

const entry = (n: number): ActivityEntry => ({ id: `id${n}`, at: n, app: 'claude', name: 'Claude', tool: 'apply_ops', status: 'done', label: { key: 'ops', count: n } });

describe('activity log', () => {
  it('reads back what was appended, in order', () => {
    const f = join(tempDir(), 'a.jsonl');
    for (const n of [1, 2, 3]) appendActivity(f, entry(n));
    expect(readActivity(f).map((e) => e.id)).toEqual(['id1', 'id2', 'id3']);
    expect(readActivity(f, 2).map((e) => e.id)).toEqual(['id2', 'id3']);
    expect(readActivity(join(tempDir(), 'none.jsonl'))).toEqual([]);
  });

  it('rewrites itself with the last 200 lines once past 400', () => {
    const f = join(tempDir(), 'a.jsonl');
    for (let n = 1; n <= 401; n++) appendActivity(f, entry(n));
    const all = readActivity(f, 1000);
    expect(all).toHaveLength(200);
    expect(all.at(-1)?.id).toBe('id401');
    expect(all[0].id).toBe('id202');
  });

  it('skips a broken line and keeps the rest', () => {
    const f = join(tempDir(), 'a.jsonl');
    appendActivity(f, entry(1));
    appendFileSync(f, '{"broken\n');
    appendActivity(f, entry(2));
    appendFileSync(f, '{"id":5}\n');
    expect(readActivity(f).map((e) => e.id)).toEqual(['id1', 'id2']);
  });
});
