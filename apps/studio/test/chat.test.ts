import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Progress, Project } from '@lynkmotion/core';
import type { ChatMessage, ChatReply } from '../src/lib/api.ts';
import { planReplyIndex, replyPlan, replyUndo, showSuggestions } from '../src/lib/chat.ts';
import { chatLayout } from '../src/lib/chatLayout.ts';
import { evaluateStage, onEvent, resetJourney, useStudio } from '../src/lib/store.ts';

const reply = (o: Partial<ChatReply> = {}): ChatReply => ({
  role: 'assistant', replyId: 'r_1', provider: 'claude', text: '', tools: [], revisionBefore: 3, revisionAfter: 4, changed: true, at: 0, ...o,
});
const plan = (o: Partial<Progress> = {}): Progress => ({ steps: ['a', 'b', 'c'], current: 1, done: false, source: 'assistant', ...o });

describe('chat: the plan, the undo and the suggestions of a reply', () => {
  it('the plan belongs to the last reply that reported progress, and only to the assistant\'s', () => {
    const chat: ChatMessage[] = [
      { role: 'user', text: 'a', at: 0 },
      reply({ replyId: 'r_1', tools: [{ name: 'report_progress', status: 'done' }] }),
      { role: 'user', text: 'b', at: 0 },
      reply({ replyId: 'r_2', tools: [{ name: 'apply_ops', status: 'done' }] }),
    ];
    expect(planReplyIndex(chat, plan())).toBe(1);
    expect(planReplyIndex([...chat, reply({ replyId: 'r_3', pending: true, plan: true })], plan())).toBe(4);
    expect(planReplyIndex(chat, plan({ source: 'mcp' }))).toBe(-1);
    expect(planReplyIndex(chat, null)).toBe(-1);
  });

  it('a plan is live while its reply runs, done when it says so, and otherwise stopped where it was', () => {
    expect(replyPlan(reply({ pending: true }), plan())).toEqual({ finished: false, stoppedAt: null });
    expect(replyPlan(reply(), plan({ done: true, current: 3 }))).toEqual({ finished: true, stoppedAt: null });
    expect(replyPlan(reply({ stopped: true }), plan({ stopped: true }))).toEqual({ finished: false, stoppedAt: { step: 2, total: 3 } });
    // a reply that ended without finishing its plan
    expect(replyPlan(reply(), plan())).toEqual({ finished: false, stoppedAt: { step: 2, total: 3 } });
  });

  it('Ongedaan maken: only for a reply that changed the project, only while it is the latest change', () => {
    expect(replyUndo(reply({ changed: false }), 4)).toBe('none');
    expect(replyUndo(reply({ pending: true }), 4)).toBe('none');
    expect(replyUndo(reply(), 4)).toBe('ready');
    expect(replyUndo(reply(), 5)).toBe('later');
    expect(replyUndo(reply({ mixed: true }), 4)).toBe('mixed');
    expect(replyUndo(reply({ undone: true }), 5)).toBe('undone');
  });

  it('suggestions follow a finished reply, not her message or a running reply', () => {
    expect(showSuggestions([])).toBe(false);
    expect(showSuggestions([{ role: 'user', text: 'a', at: 0 }])).toBe(false);
    expect(showSuggestions([reply({ pending: true })])).toBe(false);
    expect(showSuggestions([reply()])).toBe(true);
    // after an error the suggestions make no sense ("Andere muziek" under "Claude heeft eerst je sleutel nodig")
    expect(showSuggestions([reply({ error: 'missing', changed: false })])).toBe(false);
  });
});

describe('chat layout in the editor', () => {
  it('360 px beside the stage at 1440, 320 px for 4:5, floating where the stage would get too narrow', () => {
    expect(chatLayout(1440, 9 / 16)).toEqual({ width: 360, narrow: false, floating: false });
    expect(chatLayout(1440, 4 / 5)).toEqual({ width: 320, narrow: true, floating: false });
    expect(chatLayout(1920, 16 / 9)).toEqual({ width: 320, narrow: true, floating: false });
    expect(chatLayout(1280, 9 / 16)).toEqual({ width: 320, narrow: true, floating: true });
    expect(chatLayout(1100, 4 / 5)).toEqual({ width: 320, narrow: true, floating: true });
  });
});

describe('store: the chat', () => {
  const project = (revision: number, clips = 0) => ({ revision, settings: { width: 1080, height: 1920 }, tracks: [{ id: 't', clips: Array.from({ length: clips }, (_, i) => ({ id: `c${i}` })) }] }) as unknown as Project;
  const hello = (o: Record<string, unknown> = {}) =>
    onEvent({ type: 'hello', project: project(1), transcripts: {}, analysis: {}, analyzing: [], canUndo: false, canRedo: false, fonts: [], jobs: [], progress: null, progressAt: null, ...o } as never);

  beforeEach(() => resetJourney());
  afterEach(() => vi.unstubAllGlobals());

  it('her message and its reply show at once, and the reply\'s events fill it', async () => {
    hello();
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ ok: true, replyId: 'r_9' }), { status: 202 })));
    const sent = useStudio.getState().sendChat('Maak een Reel', 'nl');
    expect(useStudio.getState().chat.map((m) => m.role)).toEqual(['user', 'assistant']);
    await sent;
    onEvent({ type: 'chat', event: { type: 'text', delta: 'Leuk!' } });
    onEvent({ type: 'chat', event: { type: 'tool', name: 'report_progress', status: 'start' } });
    onEvent({ type: 'chat', event: { type: 'tool', name: 'report_progress', status: 'done' } });
    onEvent({ type: 'chat', event: { type: 'progress' } });
    onEvent({ type: 'chat', event: { type: 'text', delta: 'Dit ga ik doen:' } });
    onEvent({ type: 'chat', event: { type: 'error', code: 'rate-limited' } });
    onEvent({ type: 'chat', event: { type: 'done', replyId: 'r_9', revisionBefore: 1, revisionAfter: 2, changed: true, stopped: true } });
    const r = useStudio.getState().chat[1] as ChatReply;
    expect(r).toMatchObject({ replyId: 'r_9', text: 'Leuk!\n\nDit ga ik doen:', tools: [{ name: 'report_progress', status: 'done' }], plan: true, error: 'rate-limited', changed: true, stopped: true, revisionAfter: 2 });
    expect(r.pending).toBeUndefined();
  });

  it('a failed reply keeps its redacted details for the Details toggle; an odd shape is dropped', async () => {
    hello();
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ ok: true, replyId: 'r_8' }), { status: 202 })));
    await useStudio.getState().sendChat('Hoi', 'nl');
    onEvent({ type: 'chat', event: { type: 'error', code: 'failed', details: { status: 400, type: 'invalid_request_error', message: 'bad •••' } } });
    expect((useStudio.getState().chat[1] as ChatReply).details).toEqual({ status: 400, type: 'invalid_request_error', message: 'bad •••' });
    onEvent({ type: 'chat', event: { type: 'error', code: 'stuck', details: { message: 7 } } });
    expect((useStudio.getState().chat[1] as ChatReply)).toMatchObject({ error: 'stuck' });
    expect((useStudio.getState().chat[1] as ChatReply).details).toBeUndefined();
  });

  it('a refused message leaves nothing in the chat', async () => {
    hello();
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ ok: false, error: { code: 'BUSY' } }), { status: 409 })));
    await useStudio.getState().sendChat('Hoi', 'nl');
    expect(useStudio.getState().chat).toEqual([]);
  });

  it('the assistant at work opens the chat, which the editor keeps after the handover; another agent does not', async () => {
    hello({ ui: { chatOpen: false } });
    const fetch = vi.fn(async () => new Response(JSON.stringify({ ok: true, replyId: 'r_1' }), { status: 202 }));
    vi.stubGlobal('fetch', fetch);
    await useStudio.getState().sendChat('Maak een Reel', 'nl');
    expect(useStudio.getState()).toMatchObject({ stage: 'working', workingBy: 'assistant', chatOpen: true });
    // kept for this project
    expect(fetch.mock.calls.some((c) => (c as unknown as [string, RequestInit])[0] === '/api/ui' && (c as unknown as [string, RequestInit])[1].body === '{"chatOpen":true}')).toBe(true);
    onEvent({ type: 'chat', event: { type: 'done', replyId: 'r_1' } });
    expect(useStudio.getState()).toMatchObject({ stage: 'handover', workingBy: 'assistant', chatOpen: true });

    resetJourney();
    hello({ ui: { chatOpen: false } });
    onEvent({ type: 'progress', progress: { steps: ['a'], current: 0, done: false, source: 'mcp' }, at: Date.now() });
    expect(useStudio.getState()).toMatchObject({ stage: 'working', workingBy: 'agent', chatOpen: false });
    evaluateStage();
    expect(useStudio.getState().chatOpen).toBe(false);
  });

  it('a reload while a reply runs keeps the chat as she left it: closed stays closed', () => {
    const fetch = vi.fn(async () => new Response(JSON.stringify({ ok: true }), { status: 200 }));
    vi.stubGlobal('fetch', fetch);
    hello({ chatRunning: true, ui: { chatOpen: false } });
    expect(useStudio.getState()).toMatchObject({ stage: 'working', workingBy: 'assistant', chatOpen: false });
    evaluateStage();
    expect(useStudio.getState().chatOpen).toBe(false);
    expect(fetch.mock.calls.some((c) => (c as unknown as [string])[0] === '/api/ui')).toBe(false);
  });

  it('a reply started in another window is fetched once, then followed from its events', async () => {
    hello();
    await new Promise((r) => setTimeout(r, 0));
    const log = { running: true, provider: 'claude', messages: [{ role: 'user', text: 'Maak een Reel', at: 0 }, reply({ replyId: 'r_5', text: 'Leuk!', pending: true, changed: false })] };
    const fetch = vi.fn(async (url: string) => new Response(JSON.stringify(url === '/api/chat' ? log : { ok: true }), { status: 200 }));
    vi.stubGlobal('fetch', fetch);
    const gets = () => fetch.mock.calls.filter((c) => (c as unknown as [string])[0] === '/api/chat').length;
    const settle = () => new Promise((r) => setTimeout(r, 0));
    onEvent({ type: 'chat', event: { type: 'text', delta: 'Leuk!' } });
    await settle();
    expect(gets()).toBe(1);
    onEvent({ type: 'chat', event: { type: 'tool', name: 'report_progress', status: 'start' } });
    onEvent({ type: 'chat', event: { type: 'tool', name: 'report_progress', status: 'done' } });
    onEvent({ type: 'chat', event: { type: 'progress' } });
    onEvent({ type: 'chat', event: { type: 'text', delta: 'Dit ga ik doen:' } });
    onEvent({ type: 'chat', event: { type: 'tool', name: 'apply_ops', status: 'done' } });
    onEvent({ type: 'chat', event: { type: 'text', delta: 'Klaar.' } });
    onEvent({ type: 'chat', event: { type: 'done', replyId: 'r_5', revisionBefore: 1, revisionAfter: 3, changed: true } });
    await settle();
    expect(gets()).toBe(1);
    expect(useStudio.getState().chat[1]).toMatchObject({ replyId: 'r_5', text: 'Leuk!\n\nDit ga ik doen:\n\nKlaar.', plan: true, changed: true });
  });

  it('events that come while the conversation is being fetched cost one more fetch, not one each', async () => {
    hello();
    await new Promise((r) => setTimeout(r, 0));
    const log = { running: true, provider: 'claude', messages: [{ role: 'user', text: 'Maak een Reel', at: 0 }, reply({ replyId: 'r_6', pending: true, changed: false })] };
    const fetch = vi.fn(async (url: string) => new Response(JSON.stringify(url === '/api/chat' ? log : { ok: true }), { status: 200 }));
    vi.stubGlobal('fetch', fetch);
    for (let i = 0; i < 6; i++) onEvent({ type: 'chat', event: { type: 'text', delta: `stuk ${i}` } });
    await new Promise((r) => setTimeout(r, 0));
    await new Promise((r) => setTimeout(r, 0));
    expect(fetch.mock.calls.filter((c) => (c as unknown as [string])[0] === '/api/chat').length).toBe(2);
  });

  it('the panel opens as she left it in this project', () => {
    hello({ ui: { chatOpen: true }, project: project(1, 1) });
    expect(useStudio.getState()).toMatchObject({ stage: 'editing', chatOpen: true });
  });
});
