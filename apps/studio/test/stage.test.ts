import { describe, expect, it } from 'vitest';
import type { Progress } from '@lynkmotion/core';
import { deriveStage, type StageInput } from '../src/lib/stage.ts';

const steps = ['a', 'b', 'c', 'd', 'e', 'f'];
const plan = (current: number, done = false): Progress => ({ steps, current: done ? steps.length : current, done, source: 'mcp' });

const base: StageInput = {
  hasClips: false, progress: null, lastAgentEditAt: null, lastProgressAt: null,
  openedAt: 1_000_000, now: 1_000_000, skipped: false, previous: null,
};
const d = (o: Partial<StageInput>) => deriveStage({ ...base, ...o });

describe('deriveStage', () => {
  it('waiting: empty project, no activity', () => {
    expect(d({})).toEqual({ stage: 'waiting' });
    expect(d({ previous: 'waiting', now: 1_500_000 })).toEqual({ stage: 'waiting' });
  });

  it('working: a plan that is not done and is fresh', () => {
    expect(d({ progress: plan(1), lastProgressAt: 1_000_000, now: 1_010_000, previous: 'waiting' }).stage).toBe('working');
  });

  it('working: agent edits within 30 s without a plan', () => {
    expect(d({ lastAgentEditAt: 1_005_000, now: 1_020_000, previous: 'waiting' }).stage).toBe('working');
  });

  it('editing: skipped goes straight to the editor, even while working', () => {
    const r = d({ progress: plan(1), lastProgressAt: 1_000_000, now: 1_005_000, previous: 'working', skipped: true });
    expect(r).toEqual({ stage: 'editing' });
  });

  it('handover: working plan that finishes', () => {
    expect(d({ progress: plan(0, true), lastProgressAt: 1_050_000, now: 1_051_000, previous: 'working' })).toEqual({ stage: 'handover' });
  });

  it('handover lasts until finished, and stays handover meanwhile', () => {
    expect(d({ progress: plan(0, true), lastProgressAt: 1_050_000, now: 1_200_000, previous: 'handover' }).stage).toBe('handover');
  });

  it('editing never goes back to working', () => {
    const r = d({ hasClips: true, progress: plan(2), lastProgressAt: 1_100_000, lastAgentEditAt: 1_100_000, now: 1_101_000, previous: 'editing' });
    expect(r.stage).toBe('editing');
  });

  it('stoppedAt.step is 1-based and capped at the total', () => {
    const r = d({ progress: plan(2), lastProgressAt: 1_000_000, now: 1_130_000, previous: 'working' });
    expect(r.stoppedAt).toEqual({ step: 3, total: 6 });
    const capped = d({ progress: { steps, current: 6, done: false, source: 'mcp' }, lastProgressAt: 1_000_000, now: 1_130_000, previous: 'working' });
    expect(capped.stoppedAt).toEqual({ step: 6, total: 6 });
  });

  it('progressAt of 0 counts as unknown and older than every window', () => {
    const r = d({ hasClips: true, progress: plan(1), lastProgressAt: 0, now: 1_001_000, previous: null });
    expect(r.stage).toBe('editing');
  });

  // Review Focus 1: an agent that never reports progress.
  it('no plan: working while edits arrive, hands over after 30 s without edits', () => {
    const edit = 1_010_000;
    expect(d({ hasClips: true, lastAgentEditAt: edit, now: edit + 29_000, previous: 'working' }).stage).toBe('working');
    const r = d({ hasClips: true, lastAgentEditAt: edit, now: edit + 30_000, previous: 'working' });
    expect(r).toEqual({ stage: 'handover' });
  });

  // Review Focus 2: plan announced, then the agent stops.
  it('stalled plan: after 120 s without progress or edits, handover with stoppedAt', () => {
    const p = plan(2);
    const before = d({ progress: p, lastProgressAt: 1_010_000, lastAgentEditAt: 1_040_000, now: 1_159_000, previous: 'working' });
    expect(before.stage).toBe('working');
    const after = d({ progress: p, lastProgressAt: 1_010_000, lastAgentEditAt: 1_040_000, now: 1_160_000, previous: 'working' });
    expect(after).toEqual({ stage: 'handover', stoppedAt: { step: 3, total: 6 } });
  });

  // Review Focus 3: reopening.
  it('reopen: finished project with clips lands in editing, no handover', () => {
    expect(d({ hasClips: true, progress: plan(0, true), lastProgressAt: 1_000_000, now: 1_000_100 })).toEqual({ stage: 'editing' });
  });
  it('reopen: stale progress lands in editing', () => {
    expect(d({ hasClips: true, progress: plan(0, true), lastProgressAt: 500_000 }).stage).toBe('editing');
  });
  it('reopen: a plan that was already stale opens the editor and says where it stopped, not that it finished', () => {
    const r = d({ hasClips: true, progress: plan(2), lastProgressAt: 800_000, now: 1_000_000 });
    expect(r).toEqual({ stage: 'editing', stoppedAt: { step: 3, total: 6 } });
    expect(d({ progress: plan(2), lastProgressAt: 800_000, now: 1_000_000 })).toEqual({ stage: 'waiting' });
  });
  it('a plan that ended as stopped is stopped at once: handover while working, the editor on reopen', () => {
    const stopped = { ...plan(1), stopped: true };
    expect(d({ hasClips: true, progress: stopped, lastProgressAt: 1_009_000, now: 1_010_000, previous: 'working' }))
      .toEqual({ stage: 'handover', stoppedAt: { step: 2, total: 6 } });
    // just stopped when she opens the project again: the editor, not "Claude is bezig"
    expect(d({ hasClips: true, progress: stopped, lastProgressAt: 999_000, now: 1_000_000 })).toEqual({ stage: 'editing', stoppedAt: { step: 2, total: 6 } });
    expect(d({ progress: stopped, lastProgressAt: 999_000, now: 1_000_000 })).toEqual({ stage: 'waiting' });
  });
  it('reopen: existing project with clips, no agent, no progress lands in editing', () => {
    expect(d({ hasClips: true })).toEqual({ stage: 'editing' });
  });
  it('reopen while the agent is mid-plan with fresh progress shows working', () => {
    expect(d({ hasClips: true, progress: plan(1), lastProgressAt: 999_000, now: 1_000_000 }).stage).toBe('working');
  });

  // Review Focus 4: skip during work, later edits still arrive.
  it('skip during work stays in editing as agent edits keep arriving', () => {
    const r = d({ skipped: true, hasClips: true, progress: plan(1), lastProgressAt: 1_020_000, lastAgentEditAt: 1_021_000, now: 1_022_000, previous: 'editing' });
    expect(r.stage).toBe('editing');
  });

  // Review Focus 5: empty project waits.
  it('waiting with an empty project stays waiting, even after a long time', () => {
    expect(d({ now: 5_000_000, previous: 'waiting' }).stage).toBe('waiting');
  });
  it('a clip she adds herself, with no agent activity, opens the editor', () => {
    expect(d({ hasClips: true, previous: 'waiting', now: 1_020_000 }).stage).toBe('editing');
  });

  // stoppedAt must survive the evaluations after it is first set.
  it('reopen stale plan: stoppedAt stays on later ticks, in editing; none while waiting', () => {
    const first = d({ hasClips: true, progress: plan(2), lastProgressAt: 800_000, now: 1_000_000 });
    const second = d({ hasClips: true, progress: plan(2), lastProgressAt: 800_000, now: 1_001_000, previous: first.stage, previousStoppedAt: first.stoppedAt });
    expect(second).toEqual({ stage: 'editing', stoppedAt: { step: 3, total: 6 } });
    const later = d({ hasClips: true, progress: plan(2), lastProgressAt: 800_000, now: 2_000_000, previous: 'editing', previousStoppedAt: null });
    expect(later).toEqual({ stage: 'editing', stoppedAt: { step: 3, total: 6 } });
    const waiting = d({ progress: plan(2), lastProgressAt: 800_000, now: 2_000_000, previous: 'waiting' });
    expect(waiting).toEqual({ stage: 'waiting' });
  });
  it('a plan that was fresh at open and then stalls during the session does show stoppedAt', () => {
    // reported 10 s before she opened the studio, then nothing for 120 s
    const r = d({ hasClips: true, progress: plan(2), lastProgressAt: 990_000, now: 1_110_000, previous: 'working' });
    expect(r).toEqual({ stage: 'handover', stoppedAt: { step: 3, total: 6 } });
    const e = d({ hasClips: true, progress: plan(2), lastProgressAt: 990_000, now: 1_200_000, previous: 'editing' });
    expect(e).toEqual({ stage: 'editing', stoppedAt: { step: 3, total: 6 } });
  });
  it('a stale plan from before that gets a new report during the session counts again', () => {
    const r = d({ hasClips: true, progress: plan(3), lastProgressAt: 1_050_000, now: 1_200_000, previous: 'editing' });
    expect(r).toEqual({ stage: 'editing', stoppedAt: { step: 4, total: 6 } });
  });
  it('stalled plan: handover, then finishHandover, then next tick keeps stoppedAt', () => {
    const p = plan(2);
    const h = d({ progress: p, lastProgressAt: 1_010_000, now: 1_130_000, previous: 'working' });
    const h2 = d({ progress: p, lastProgressAt: 1_010_000, now: 1_131_000, previous: h.stage, previousStoppedAt: h.stoppedAt });
    expect(h2).toEqual({ stage: 'handover', stoppedAt: { step: 3, total: 6 } });
    const e = d({ progress: p, lastProgressAt: 1_010_000, now: 1_132_000, previous: 'editing', previousStoppedAt: h2.stoppedAt });
    expect(e).toEqual({ stage: 'editing', stoppedAt: { step: 3, total: 6 } });
  });
  it('stoppedAt clears when the agent resumes with a fresh plan, stage stays editing', () => {
    const r = d({ progress: plan(3), lastProgressAt: 1_200_000, now: 1_201_000, previous: 'editing', previousStoppedAt: { step: 3, total: 6 } });
    expect(r).toEqual({ stage: 'editing' });
  });
  it('stoppedAt clears when the plan finishes', () => {
    const r = d({ progress: plan(0, true), lastProgressAt: 1_200_000, now: 1_201_000, previous: 'editing', previousStoppedAt: { step: 3, total: 6 } });
    expect(r).toEqual({ stage: 'editing' });
  });
  // The in-app assistant: her message from "Wat wil je maken?" starts a reply before any plan or edit.
  describe('while the in-app assistant replies', () => {
    it('her message moves the start screen to working at once, also after a long time', () => {
      expect(d({ replying: true, previous: 'waiting', now: 5_000_000 }).stage).toBe('working');
      expect(d({ replying: true, previous: 'working', now: 5_000_000 }).stage).toBe('working');
    });
    it('a reply that is still running when the studio opens shows working', () => {
      expect(d({ replying: true }).stage).toBe('working');
    });
    it('a plan from before that stopped does not hold her new reply on the start screen', () => {
      const stopped: Progress = { ...plan(1), stopped: true };
      expect(d({ replying: true, progress: stopped, lastProgressAt: 800_000, previous: 'waiting' })).toEqual({ stage: 'working' });
    });
    it('a plan that does not move while the reply runs is not stalled', () => {
      expect(d({ replying: true, progress: plan(1), lastProgressAt: 1_000_000, now: 1_500_000, previous: 'working' })).toEqual({ stage: 'working' });
    });
    it('the reply ends: done hands over, as for any agent', () => {
      expect(d({ progress: plan(0, true), lastProgressAt: 1_010_000, now: 1_011_000, previous: 'working' }).stage).toBe('handover');
      expect(d({ now: 1_011_000, previous: 'working' }).stage).toBe('handover');
    });
    it('the editor stays the editor while she asks for more', () => {
      expect(d({ replying: true, hasClips: true, previous: 'editing' }).stage).toBe('editing');
    });
  });
});
