import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Project } from '@lynkmotion/core';
import { installShortcuts } from '../src/lib/shortcuts.ts';
import { useStudio } from '../src/lib/store.ts';

const project = { revision: 1, settings: { fps: 30 }, tracks: [{ id: 't', clips: [{ id: 'c', type: 'text', start: 0, duration: 10 }] }], media: [], markers: [] } as unknown as Project;

let uninstall: () => void;
beforeAll(() => {
  // the keys arrive at the window; in Node an EventTarget stands in for it
  (globalThis as { window?: unknown }).window = new EventTarget();
  uninstall = installShortcuts();
});
afterAll(() => {
  uninstall();
  delete (globalThis as { window?: unknown }).window;
});

const press = (key: string) => (globalThis as unknown as { window: EventTarget }).window.dispatchEvent(Object.assign(new Event('keydown', { cancelable: true }), { key }));
const state = () => { const s = useStudio.getState(); return { playing: s.playing, rate: s.rate }; };

describe('shortcuts', () => {
  it('J, K and L shuttle', () => {
    useStudio.setState({ project, stage: 'editing', exportOpen: false, dialog: null, playing: false, rate: 1, time: 2 });
    // L plays, and each L again plays faster: 1, 2, 4
    press('l');
    expect(state()).toEqual({ playing: true, rate: 1 });
    press('l');
    expect(state()).toEqual({ playing: true, rate: 2 });
    press('L');
    expect(state()).toEqual({ playing: true, rate: 4 });
    press('l');
    expect(state()).toEqual({ playing: true, rate: 4 });
    // J steps back down the same ladder, and on into backwards
    press('j');
    expect(state()).toEqual({ playing: true, rate: 2 });
    press('j');
    expect(state()).toEqual({ playing: true, rate: 1 });
    press('J');
    expect(state()).toEqual({ playing: true, rate: -1 });
    press('j');
    expect(state()).toEqual({ playing: true, rate: -1 });
    // K pauses; the next play is at normal speed
    press('k');
    expect(state()).toEqual({ playing: false, rate: 1 });
    // J while paused plays backwards
    press('j');
    expect(state()).toEqual({ playing: true, rate: -1 });
    press('K');
    expect(state()).toEqual({ playing: false, rate: 1 });
    // space plays forwards at normal speed, whatever the shuttle did
    press('j');
    press('k');
    useStudio.getState().setRate(-1);
    press(' ');
    expect(state()).toEqual({ playing: true, rate: 1 });
    press('k');
  });

  it('J while paused at 0 does nothing', () => {
    useStudio.setState({ project, stage: 'editing', exportOpen: false, dialog: null, playing: false, rate: 1, time: 0 });
    press('j');
    expect(state()).toEqual({ playing: false, rate: 1 });
    expect(useStudio.getState().time).toBe(0);
    // nor does playing backwards from 0 by any other way
    useStudio.getState().setRate(-1);
    useStudio.getState().setPlaying(true);
    expect(useStudio.getState().playing).toBe(false);
    expect(useStudio.getState().time).toBe(0);
    useStudio.getState().setRate(1);
  });

  it('J from the end plays backwards from the end; L from the end starts again at 0', () => {
    useStudio.setState({ project, stage: 'editing', exportOpen: false, dialog: null, playing: false, rate: 1, time: 10 });
    press('j');
    expect(state()).toEqual({ playing: true, rate: -1 });
    expect(useStudio.getState().time).toBe(10);
    press('k');
    useStudio.getState().setTime(10);
    press('l');
    expect(state()).toEqual({ playing: true, rate: 1 });
    expect(useStudio.getState().time).toBe(0);
    press('k');
  });

  it('refuses a rate that is not a finite number', () => {
    useStudio.setState({ rate: 2 });
    for (const bad of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
      useStudio.getState().setRate(bad);
      expect(useStudio.getState().rate).toBe(2);
    }
    useStudio.getState().setRate(-1);
    expect(useStudio.getState().rate).toBe(-1);
  });
});
