import { describe, expect, it } from 'vitest';
import type { Progress } from '@lynkmotion/core';
import { progressView } from '../src/lib/progressView.ts';
import { nl } from '../src/strings/index.ts';

const w = nl.stage.working;
const plan = (current: number, done = false, etaSeconds?: number): Progress =>
  ({ steps: ['a', 'b', 'c', 'd', 'e', 'f'], current: done ? 6 : current, done, source: 'mcp', ...(etaSeconds === undefined ? {} : { etaSeconds }) });

describe('progress card view', () => {
  it('while Claude works through a plan: step, percentage, eta, breathing', () => {
    const v = progressView(w, plan(2, false, 120));
    expect(v).toMatchObject({ title: w.title, sub: 'Stap 3 van 6', pct: 33, indeterminate: false, breathing: true, eta: 'Nog ongeveer 2 minuten' });
    expect(v.steps).toEqual(['done', 'done', 'current', 'todo', 'todo', 'todo']);
  });

  it('without a plan: indeterminate bar and the unknown eta line', () => {
    expect(progressView(w, null)).toMatchObject({ title: w.title, sub: w.unknownEta, pct: null, indeterminate: true, breathing: true, steps: [] });
  });

  it('a finished plan: done title, all steps done, full bar, still', () => {
    const v = progressView(w, plan(5, true), { finished: true });
    expect(v).toMatchObject({ title: w.doneTitle, sub: 'Alle 6 stappen gedaan', pct: 100, indeterminate: false, breathing: false, eta: null });
    expect(v.steps.every((s) => s === 'done')).toBe(true);
  });

  it('the 30 s fallback without a plan: done title and a full static bar, no empty line', () => {
    expect(progressView(w, null, { finished: true })).toMatchObject({ title: w.doneTitle, sub: null, pct: 100, indeterminate: false, breathing: false });
  });

  it('a stalled plan that is leaving: the stopped text, no breathing, the bar where it stopped', () => {
    const v = progressView(w, plan(2), { stoppedAt: { step: 3, total: 6 } });
    expect(v).toMatchObject({ title: w.title, sub: 'Claude is gestopt bij stap 3 van 6', pct: 33, indeterminate: false, breathing: false, eta: null });
    expect(v.steps).toEqual(['done', 'done', 'stopped', 'todo', 'todo', 'todo']);
  });
});
