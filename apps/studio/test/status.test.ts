import { describe, expect, it } from 'vitest';
import type { Progress } from '@lynkmotion/core';
import { statusBy, statusOf } from '../src/lib/status.ts';

const plan = (done = false): Progress => ({ steps: ['a', 'b', 'c'], current: done ? 3 : 1, done, source: 'cli' });
const base = { stage: 'editing' as const, lastAgentEditAt: null, progress: null, progressAt: null, stoppedAt: null, now: 1_000_000 };

describe('status line', () => {
  it('is live while Claude works', () => {
    expect(statusOf({ ...base, stage: 'working' })).toEqual({ kind: 'live' });
  });

  it('stays live in the editor while a plan is open (she skipped ahead)', () => {
    expect(statusOf({ ...base, progress: plan(), progressAt: base.now - 5000 })).toEqual({ kind: 'live' });
  });

  it('stays live in the editor for 30 s after an agent edit', () => {
    expect(statusOf({ ...base, lastAgentEditAt: base.now - 10_000 })).toEqual({ kind: 'live' });
    expect(statusOf({ ...base, lastAgentEditAt: base.now - 31_000 })).toEqual({ kind: 'doneAt', at: base.now - 31_000 });
  });

  it('follows the in-app assistant\'s reply: live while it runs, not live once it has ended', () => {
    // her message is on its way: live before the first plan or edit
    expect(statusOf({ ...base, replying: true })).toEqual({ kind: 'live' });
    // the reply ended (an error, a stop, or done): its last edit does not keep the line live for 30 s
    expect(statusOf({ ...base, lastAgentEditAt: base.now - 2000, lastEditByAssistant: true, replying: false })).toEqual({ kind: 'doneAt', at: base.now - 2000 });
    // another agent's edit still does
    expect(statusOf({ ...base, lastAgentEditAt: base.now - 2000, lastEditByAssistant: false, replying: false })).toEqual({ kind: 'live' });
  });

  it('names the in-app assistant\'s work after its provider, and another agent\'s as before', () => {
    const mine = (o: Record<string, unknown>) => { const i = { ...base, ...o }; return statusBy(i, statusOf(i)); };
    const assistantPlan = (done = false): Progress => ({ ...plan(done), source: 'assistant' });
    expect(mine({ stage: 'working', workingBy: 'assistant' })).toBe('assistant');
    expect(mine({ stage: 'working', workingBy: 'agent' })).toBe('agent');
    expect(mine({ replying: true })).toBe('assistant');
    expect(mine({ progress: assistantPlan(), progressAt: base.now - 5000 })).toBe('assistant');
    expect(mine({ progress: plan(), progressAt: base.now - 5000 })).toBe('agent');
    expect(mine({ stoppedAt: { step: 2, total: 3 }, progress: { ...assistantPlan(), stopped: true } })).toBe('assistant');
    // done: whoever did the last thing
    expect(mine({ lastAgentEditAt: base.now - 60_000, lastEditByAssistant: true })).toBe('assistant');
    expect(mine({ lastAgentEditAt: base.now - 60_000, lastEditByAssistant: false })).toBe('agent');
    expect(mine({ lastAgentEditAt: base.now - 90_000, progress: assistantPlan(true), progressAt: base.now - 60_000 })).toBe('assistant');
    expect(mine({ lastAgentEditAt: base.now - 60_000, lastEditByAssistant: true, progress: plan(true), progressAt: base.now - 90_000 })).toBe('assistant');
    expect(mine({})).toBe('agent');
  });

  it('says where Claude stopped', () => {
    expect(statusOf({ ...base, progress: plan(), progressAt: base.now - 200_000, stoppedAt: { step: 2, total: 3 } }))
      .toEqual({ kind: 'stopped', step: 2, total: 3 });
  });

  it('a finished plan counts as done at its last update', () => {
    expect(statusOf({ ...base, progress: plan(true), progressAt: base.now - 60_000 })).toEqual({ kind: 'doneAt', at: base.now - 60_000 });
    expect(statusOf({ ...base, progress: plan(true), progressAt: base.now - 60_000, lastAgentEditAt: base.now - 40_000 }))
      .toEqual({ kind: 'doneAt', at: base.now - 40_000 });
  });

  it('a plan marked done after the last edit is done at once, not live for 30 s', () => {
    expect(statusOf({ ...base, progress: plan(true), progressAt: base.now - 1000, lastAgentEditAt: base.now - 3000 }))
      .toEqual({ kind: 'doneAt', at: base.now - 1000 });
    // an edit after the plan finished is new work
    expect(statusOf({ ...base, progress: plan(true), progressAt: base.now - 5000, lastAgentEditAt: base.now - 1000 })).toEqual({ kind: 'live' });
  });

  it('a plan that was already stale when the studio opened says where it stopped, not live and not done', () => {
    const at = base.now - 300_000;
    expect(statusOf({ ...base, progress: plan(), progressAt: at, openedAt: base.now - 1000 })).toEqual({ kind: 'stopped', step: 2, total: 3 });
    // also while the project still waits (no stoppedAt from the stage there)
    expect(statusOf({ ...base, stage: 'waiting', progress: plan(), progressAt: at, openedAt: base.now - 1000 })).toEqual({ kind: 'stopped', step: 2, total: 3 });
    // a plan that ended as stopped says so at once
    expect(statusOf({ ...base, progress: { ...plan(), stopped: true }, progressAt: base.now - 1000, openedAt: base.now - 500 })).toEqual({ kind: 'stopped', step: 2, total: 3 });
    // one that was fresh at open is still live
    expect(statusOf({ ...base, progress: plan(), progressAt: base.now - 5000, openedAt: base.now - 1000 })).toEqual({ kind: 'live' });
  });

  it('has not started without plan or edits', () => {
    expect(statusOf({ ...base, stage: 'waiting' })).toEqual({ kind: 'notStarted' });
  });
});
