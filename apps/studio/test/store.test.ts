import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Progress, Project } from '@lynkmotion/core';
import { evaluateStage, loadChat, onEvent, resetJourney, useStudio } from '../src/lib/store.ts';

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

  it('the stored conversation says whether a reply runs: a hello older than the reply\'s end does not keep the composer off', async () => {
    // a hello that says running, built before the reply ended; its done came first and is not replayed
    onEvent({ type: 'hello', project: project(1), transcripts: {}, analysis: {}, analyzing: [], canUndo: false, canRedo: false, fonts: [], jobs: [], progress: null, progressAt: null, chatRunning: true } as never);
    expect(useStudio.getState().chatRunning).toBe(true);
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ messages: [], running: false, provider: { id: 'claude', name: 'Claude' } }), { status: 200 })));
    try {
      await loadChat();
      expect(useStudio.getState().chatRunning).toBe(false);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('her message to the assistant moves the start screen to working at once, and the reply\'s end hands over', async () => {
    hello(0);
    const fetch = vi.fn(async () => new Response(JSON.stringify({ ok: true, replyId: 'r_1' }), { status: 202 }));
    vi.stubGlobal('fetch', fetch);
    try {
      expect(await useStudio.getState().sendChat('Maak een Reel', 'nl')).toEqual({ ok: true, replyId: 'r_1' });
      expect(JSON.parse((fetch.mock.calls[0] as unknown as [string, RequestInit])[1].body as string)).toEqual({ text: 'Maak een Reel', lang: 'nl' });
      expect(useStudio.getState().stage).toBe('working');
      onEvent({ type: 'chat', event: { type: 'tool' } });
      evaluateStage(Date.now() + 300_000);
      expect(useStudio.getState().stage).toBe('working');
      onEvent({ type: 'chat', event: { type: 'done', replyId: 'r_1' } });
      expect(useStudio.getState().chatRunning).toBe(false);
      expect(useStudio.getState().stage).toBe('handover');
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('a reply that ended before the answer to her message came is not running', async () => {
    hello(0);
    let answer!: (r: Response) => void;
    vi.stubGlobal('fetch', vi.fn(() => new Promise<Response>((r) => { answer = r; })));
    try {
      const sent = useStudio.getState().sendChat('Hoi', 'nl');
      onEvent({ type: 'chat', event: { type: 'done', replyId: 'r_2' } });
      answer(new Response(JSON.stringify({ ok: true, replyId: 'r_2' }), { status: 202 }));
      await sent;
      expect(useStudio.getState().chatRunning).toBe(false);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('a refused message says why and starts nothing', async () => {
    hello(0);
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ ok: false, error: { code: 'BUSY', message: 'busy' } }), { status: 409 })));
    try {
      expect(await useStudio.getState().sendChat('Hoi', 'nl')).toEqual({ ok: false, code: 'BUSY' });
      expect(useStudio.getState().stage).toBe('waiting');
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('a message the server finds too long says so, not "try again"', async () => {
    hello(0);
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ ok: false, error: { code: 'BAD_TEXT', message: 'too long' } }), { status: 400 })));
    try {
      expect(await useStudio.getState().sendChat('x'.repeat(20_001), 'nl')).toEqual({ ok: false, code: 'TOO_LONG' });
      expect(useStudio.getState().stage).toBe('waiting');
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('a reply still running after a reload shows working', () => {
    onEvent({ type: 'hello', project: project(0), transcripts: {}, analysis: {}, analyzing: [], canUndo: false, canRedo: false, fonts: [], jobs: [], progress: null, progressAt: null, chatRunning: true } as never);
    expect(useStudio.getState().stage).toBe('working');
  });

  it('finishHandover does nothing outside handover', () => {
    hello(0);
    useStudio.getState().finishHandover();
    expect(useStudio.getState().stage).toBe('waiting');
  });
});

describe('store: test hooks', () => {
  it('exposes the store and the playhead only when the server runs for tests and the page asks with ?lynk-test', () => {
    const g = globalThis as { window?: { __lynk?: unknown }; location?: { search: string } };
    const helloWith = (testHooks: boolean) =>
      onEvent({ type: 'hello', project: project(0), transcripts: {}, analysis: {}, analyzing: [], canUndo: false, canRedo: false, fonts: [], jobs: [], progress: null, progressAt: null, ...(testHooks ? { testHooks } : {}) } as never);
    g.window = {};
    try {
      g.location = { search: '?lynk-test' };
      // a production server: no hooks, even when the page asks
      helloWith(false);
      expect(g.window.__lynk).toBeUndefined();
      // a server started for tests, and a page that does not ask
      g.location = { search: '' };
      helloWith(true);
      expect(g.window.__lynk).toBeUndefined();
      g.location = { search: '?lynk-test' };
      helloWith(true);
      expect(g.window.__lynk).toEqual({ useStudio, playhead: expect.anything(), previewGain: expect.any(Function) });
    } finally {
      delete g.window;
      delete g.location;
    }
  });
});

const change = (source: string, revision: number) =>
  onEvent({ type: 'change', kind: 'ops', source, revision, project: { ...project(1), revision }, transcripts: {}, canUndo: true, canRedo: false } as never);
const job = (id: string, status: 'running' | 'done' | 'error') => ({ id, status, stage: status === 'running' ? 'render' : 'done', progress: status === 'running' ? 0.4 : 1 });

describe('store: hello after a reconnect', () => {
  it('drops selected clips the project no longer has and keeps the time inside it', () => {
    const timed = (ids: string[]) => ({ revision: 3, tracks: [{ id: 't', clips: ids.map((id, i) => ({ id, start: i * 2, duration: 2 })) }] }) as unknown as Project;
    onEvent({ type: 'hello', project: timed(['a', 'b', 'c']), transcripts: {}, analysis: {}, analyzing: [], canUndo: false, canRedo: false, fonts: [], jobs: [] } as never);
    useStudio.setState({ selection: ['a', 'c'], time: 5 });
    // while the socket was away an agent deleted c: the project is now 4 s long
    onEvent({ type: 'hello', project: timed(['a', 'b']), transcripts: {}, analysis: {}, analyzing: [], canUndo: false, canRedo: false, fonts: [], jobs: [] } as never);
    expect(useStudio.getState().selection).toEqual(['a']);
    expect(useStudio.getState().time).toBe(4);
  });
});

describe('store: export jobs', () => {
  beforeEach(() => useStudio.setState({ exportJob: null, exportOpen: false, activity: [], jobs: {} }));

  it('follows a running export again after a reload, not a finished one', () => {
    onEvent({ type: 'hello', project: project(1), transcripts: {}, analysis: {}, analyzing: [], canUndo: false, canRedo: false, fonts: [], jobs: [job('old', 'done'), job('now', 'running')] } as never);
    expect(useStudio.getState().exportJob).toBe('now');
    useStudio.setState({ exportJob: null });
    onEvent({ type: 'hello', project: project(1), transcripts: {}, analysis: {}, analyzing: [], canUndo: false, canRedo: false, fonts: [], jobs: [job('old', 'done')] } as never);
    expect(useStudio.getState().exportJob).toBeNull();
  });

  it('closing the export dialog forgets a finished job but keeps a running one', () => {
    useStudio.setState({ jobs: { a: job('a', 'running') as never }, exportJob: 'a', exportOpen: true });
    useStudio.getState().closeExport();
    expect(useStudio.getState()).toMatchObject({ exportOpen: false, exportJob: 'a' });
    useStudio.setState({ jobs: { a: job('a', 'done') as never }, exportOpen: true });
    useStudio.getState().closeExport();
    expect(useStudio.getState()).toMatchObject({ exportOpen: false, exportJob: null });
  });
});

describe('store: edits arrive once', () => {
  const realFetch = globalThis.fetch;
  afterEach(() => { globalThis.fetch = realFetch; });

  /** The server's answer to /api/ops: the revision, not the project. */
  const reply = (body: unknown) => vi.fn(async () => new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } }));

  it('applies each revision once', async () => {
    hello(1);
    useStudio.setState({ connected: true });
    const seen: number[] = [];
    const stop = useStudio.subscribe((s, prev) => { if (s.project !== prev.project) seen.push(s.project!.revision); });
    try {
      globalThis.fetch = reply({ ok: true, revision: 2, created: ['c_new'], warnings: [] }) as never;
      let settled = false;
      const applied = useStudio.getState().apply([{ op: 'clip.add' }]).then((r) => { settled = true; return r; });
      await new Promise((r) => setTimeout(r, 20));
      // the reply came first: the edit is not done until its project has arrived
      expect(settled).toBe(false);
      change('studio', 2);
      expect(await applied).toEqual({ ok: true, created: ['c_new'], warnings: [] });
      // the same revision again (a second broadcast) changes nothing
      change('studio', 2);
      change('studio', 1);
      expect(seen).toEqual([2]);
      expect(useStudio.getState().project?.revision).toBe(2);
      // undo and redo come as new revisions, so they still apply
      change('studio', 3);
      expect(seen).toEqual([2, 3]);
    } finally {
      stop();
    }
  });

  it('fetches the project when its broadcast does not come', async () => {
    hello(1);
    useStudio.setState({ connected: true });
    const fetch = vi.fn(async (url: string) => {
      const body = url === '/api/ops' ? { ok: true, revision: 2, created: [], warnings: [] } : { project: { ...project(2), revision: 2 }, fonts: [] };
      return new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });
    });
    globalThis.fetch = fetch as never;
    vi.useFakeTimers();
    try {
      const applied = useStudio.getState().apply([{ op: 'clip.add' }]);
      await vi.advanceTimersByTimeAsync(5_000);
      expect(await applied).toEqual({ ok: true, created: [], warnings: [] });
      expect(fetch.mock.calls.map((c) => c[0])).toEqual(['/api/ops', '/api/project']);
      expect(useStudio.getState().project?.revision).toBe(2);
      expect(useStudio.getState().project?.tracks[0].clips).toHaveLength(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it('fetches the project at once while the socket is reconnecting', async () => {
    hello(1);
    useStudio.setState({ connected: false });
    const fetch = vi.fn(async (url: string) => {
      const body = url === '/api/ops' ? { ok: true, revision: 2, created: ['c1'], warnings: [] } : { project: { ...project(2), revision: 2 }, fonts: [] };
      return new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });
    });
    globalThis.fetch = fetch as never;
    vi.useFakeTimers();
    try {
      let settled = false;
      const applied = useStudio.getState().apply([{ op: 'clip.add' }]).finally(() => { settled = true; });
      // well before the broadcast wait would run out
      await vi.advanceTimersByTimeAsync(50);
      expect(settled).toBe(true);
      expect(await applied).toEqual({ ok: true, created: ['c1'], warnings: [] });
      expect(fetch.mock.calls.map((c) => c[0])).toEqual(['/api/ops', '/api/project']);
      expect(useStudio.getState().project?.revision).toBe(2);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('store denoising', () => {
  const ev = (status: 'running' | 'done' | 'error') => onEvent({ type: 'denoise', mediaId: 'm1', status } as never);
  const helloWith = (extra: object) => onEvent({ type: 'hello', project: project(0), transcripts: {}, analysis: {}, analyzing: [], canUndo: false, canRedo: false, fonts: [], jobs: [], ...extra } as never);

  it('hello fills denoising from the server, or empties it', () => {
    helloWith({ denoising: ['m1'] });
    expect(useStudio.getState().denoising).toEqual(['m1']);
    helloWith({});
    expect(useStudio.getState().denoising).toEqual([]);
  });

  it('adds on running, and done moves it to denoised', () => {
    helloWith({});
    ev('running');
    expect(useStudio.getState().denoising).toEqual(['m1']);
    ev('done');
    expect(useStudio.getState().denoising).toEqual([]);
    expect(useStudio.getState().denoised).toEqual(['m1']);
  });

  it('removes on error and does not mark the media ready', () => {
    helloWith({});
    ev('running');
    ev('error');
    expect(useStudio.getState().denoising).toEqual([]);
    expect(useStudio.getState().denoised).toEqual([]);
  });
});
