import { beforeEach, describe, expect, it } from 'vitest';
import type { Progress, Project } from '@lynkmotion/core';
import { evaluateStage, onEvent, resetJourney, useStudio } from '../src/lib/store.ts';

const steps = ['a', 'b', 'c', 'd', 'e', 'f'];
const progress = (current: number, done = false): Progress => ({ steps, current: done ? 6 : current, done, source: 'mcp' });
const project = (clips: number) => ({ revision: 1, tracks: [{ id: 't', clips: Array.from({ length: clips }, (_, i) => ({ id: `c${i}` })) }] }) as unknown as Project;
const hello = (clips: number, p: Progress | null = null, at: number | null = null) =>
  onEvent({ type: 'hello', project: project(clips), transcripts: {}, analysis: {}, analyzing: [], canUndo: false, canRedo: false, fonts: [], jobs: [], progress: p, progressAt: at } as never);

beforeEach(() => resetJourney());

describe('store journey', () => {
  it('progress events update progress and progressAt', () => {
    hello(0);
    onEvent({ type: 'progress', progress: progress(1), at: 1234 });
    expect(useStudio.getState().progress).toEqual(progress(1));
    expect(useStudio.getState().progressAt).toBe(1234);
  });

  it('skipToEditor goes straight to editing', () => {
    hello(0);
    expect(useStudio.getState().stage).toBe('waiting');
    useStudio.getState().skipToEditor();
    expect(useStudio.getState().stage).toBe('editing');
    evaluateStage(Date.now() + 5000);
    expect(useStudio.getState().stage).toBe('editing');
  });

  it('finishHandover moves handover to editing and keeps stoppedAt on later ticks', () => {
    const t0 = Date.now();
    hello(1, progress(2), t0);
    expect(useStudio.getState().stage).toBe('working');
    evaluateStage(t0 + 130_000);
    expect(useStudio.getState().stage).toBe('handover');
    expect(useStudio.getState().stoppedAt).toEqual({ step: 3, total: 6 });
    useStudio.getState().finishHandover();
    expect(useStudio.getState().stage).toBe('editing');
    evaluateStage(t0 + 131_000);
    expect(useStudio.getState().stoppedAt).toEqual({ step: 3, total: 6 });
  });

  it('finishHandover does nothing outside handover', () => {
    hello(0);
    useStudio.getState().finishHandover();
    expect(useStudio.getState().stage).toBe('waiting');
  });
});
