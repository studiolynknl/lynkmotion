/**
 * The in-app assistant's loop: one chat reply against the open project, with a scripted provider (the
 * provider interface, no network) and, where the real provider path matters, the fake API.
 */
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import WebSocket from 'ws';
import type { Progress } from '@lynkmotion/core';
import { closeRenderers, ProjectStore, type ChangeEvent } from '@lynkmotion/engine';
import { longTranscriptProject, tempDir } from '../../../packages/engine/test/fixtures.ts';
import { replyPlan } from '../../studio/src/lib/chat.ts';
import { deriveStage } from '../../studio/src/lib/stage.ts';
import { evaluateStage, onEvent, resetJourney, useStudio } from '../../studio/src/lib/store.ts';
import { createProvider, type ChatMessage, type Provider, type ToolCall, type TurnRequest, type TurnResult } from '../src/assistant/providers.ts';
import { boundHistory, capResult, CHARS_PER_TOKEN, estimateTokens, fitMessages, HISTORY_CHARS, replaceOlderReads, REQUEST_TOKENS, RESULT_CHARS } from '../src/assistant/budget.ts';
import { memoryKeyStore } from '../src/assistant/keys.ts';
import { runReply, MAX_TOOL_ROUNDS, type ChatEvent } from '../src/assistant/loop.ts';
import { createChat } from '../src/assistant/chat-store.ts';
import { inputSchema } from '../src/assistant/wire.ts';
import { currentProjectFile, writeCurrentProject } from '../src/current.ts';
import { assistantTools, runTool, TOOLS } from '../src/tools.ts';
import { startStudioServer } from '../src/server.ts';
import { anthropicError, startFakeApi, type Reply } from './fake-providers.ts';

// the servers started here write in the user config folder (who is connected, keys): a folder of this file's own
process.env.LYNK_CONFIG_DIR = tempDir('lynk-config-');

afterAll(async () => { await closeRenderers(); });
beforeEach(() => resetJourney());

let seq = 0;
const call = (name: string, input: unknown): ToolCall => ({ id: `call_${++seq}`, name, input });
const tools = (...calls: ToolCall[]): TurnResult => ({ text: '', calls, stop: 'tools', raw: { provider: 'claude', content: [] } });
const end = (text: string): TurnResult => ({ text, calls: [], stop: 'end', raw: { provider: 'claude', content: [] } });

type Step = TurnResult | ((req: TurnRequest) => TurnResult | Promise<TurnResult>);

/** A provider that answers each request with the next scripted step, and records what it was sent. */
function scripted(steps: Step[] | ((n: number) => Step)): Provider & { requests: TurnRequest[] } {
  const requests: TurnRequest[] = [];
  return {
    id: 'claude',
    name: 'Claude',
    requests,
    async turn(req) {
      // a copy: the loop keeps adding to its own list
      requests.push({ ...req, messages: [...req.messages] });
      const step = typeof steps === 'function' ? steps(requests.length - 1) : steps[requests.length - 1];
      if (!step) throw new Error(`no scripted step ${requests.length}`);
      return typeof step === 'function' ? step(req) : step;
    },
    async check() { return 'ok'; },
  };
}

async function collect(it: AsyncIterable<ChatEvent>, onEach?: (e: ChatEvent) => void): Promise<ChatEvent[]> {
  const out: ChatEvent[] = [];
  for await (const e of it) {
    out.push(e);
    onEach?.(e);
  }
  return out;
}

async function project(name = 'Assistent') {
  const store = await ProjectStore.init(tempDir(), { name, width: 360, height: 640 });
  return store;
}

const textClip = (store: ProjectStore, id: string, text = 'Hallo', start = 0) =>
  ({ op: 'clip.add' as const, trackId: store.project.tracks[1].id, clip: { id, type: 'text' as const, text, start, duration: 2 } });

/** Every change and progress report of the store, as the studio receives them over its socket. */
function studioFollows(store: ProjectStore) {
  onEvent({ type: 'hello', project: store.project, transcripts: {}, analysis: {}, analyzing: [], canUndo: false, canRedo: false, fonts: [], jobs: [], progress: store.progress, progressAt: store.progressAt } as never);
  const stages: string[] = [useStudio.getState().stage];
  const note = () => { if (stages.at(-1) !== useStudio.getState().stage) stages.push(useStudio.getState().stage); };
  store.on('change', (ev: ChangeEvent) => {
    onEvent({ type: 'change', kind: ev.kind, source: ev.source, revision: ev.revision, project: ev.project, transcripts: {}, canUndo: store.canUndo, canRedo: store.canRedo } as never);
    note();
  });
  store.on('progress', (ev: { progress: Progress | null; at: number }) => {
    onEvent({ type: 'progress', progress: ev.progress, at: ev.at } as never);
    note();
  });
  return { stages, tick: (now: number) => { evaluateStage(now); note(); } };
}

describe('what the assistant sends the model (budget.ts)', () => {
  const result = (id: string, text: string): ChatMessage[] => [
    { role: 'assistant', text: '', calls: [{ id, name: 'get_reference', input: {} }] },
    { role: 'tool', results: [{ callId: id, text }] },
  ];

  it('the oldest results make way, as one-line notes, while the messages are over their budget', () => {
    const messages: ChatMessage[] = [{ role: 'user', text: 'Hoi' }, ...result('a', 'x'.repeat(30_000)), ...result('b', 'y'.repeat(30_000)), ...result('c', 'z'.repeat(30_000))];
    fitMessages(messages, 70_000);
    const texts = messages.flatMap((m) => (m.role === 'tool' ? m.results.map((r) => r.text!) : []));
    expect(texts[0]).toMatch(/^\[An older get_reference result, left out to keep the conversation short/);
    expect(texts[1]).toBe('y'.repeat(30_000));
    expect(texts[2]).toBe('z'.repeat(30_000));
    // the newest result stays whole, however small the budget
    fitMessages(messages, 10);
    expect(messages.at(-1)).toEqual({ role: 'tool', results: [{ callId: 'c', text: 'z'.repeat(30_000) }] });
  });

  it('two get_context ranges asked for in one round both reach the model', () => {
    const messages: ChatMessage[] = [
      { role: 'user', text: 'Wat zegt ze?' },
      { role: 'assistant', text: '', calls: [{ id: 'a', name: 'get_context', input: { from: 0, to: 600 } }, { id: 'b', name: 'get_context', input: { from: 600, to: 1200 } }] },
      { role: 'tool', results: [{ callId: 'a', text: 'eerste tien minuten' }, { callId: 'b', text: 'tweede tien minuten' }] },
      // a later round with another range, no edit in between: the earlier ranges stay too
      { role: 'assistant', text: '', calls: [{ id: 'c', name: 'get_context', input: { from: 1200, to: 1800 } }] },
      { role: 'tool', results: [{ callId: 'c', text: 'derde tien minuten' }] },
    ];
    replaceOlderReads(messages);
    const texts = messages.flatMap((m) => (m.role === 'tool' ? m.results.map((r) => r.text!) : []));
    expect(texts).toEqual(['eerste tien minuten', 'tweede tien minuten', 'derde tien minuten']);
    // the same call twice in one round replaces nothing either
    const same: ChatMessage[] = [
      { role: 'assistant', text: '', calls: [{ id: 'd', name: 'get_context', input: {} }, { id: 'e', name: 'get_context', input: {} }] },
      { role: 'tool', results: [{ callId: 'd', text: 'een' }, { callId: 'e', text: 'twee' }] },
    ];
    replaceOlderReads(same);
    expect((same[1] as { results: { text?: string }[] }).results.map((r) => r.text)).toEqual(['een', 'twee']);
  });

  it('a repeat of the same read in a later round replaces the older result', () => {
    const messages: ChatMessage[] = [
      { role: 'user', text: 'Knip de stilte weg' },
      { role: 'assistant', text: '', calls: [{ id: 'a', name: 'get_context', input: { from: 0, to: 600 } }, { id: 'p', name: 'get_project', input: {} }] },
      { role: 'tool', results: [{ callId: 'a', text: 'voor de knip' }, { callId: 'p', text: '{"oud":true}' }] },
      { role: 'assistant', text: '', calls: [{ id: 'x', name: 'apply_ops', input: { ops: [] } }] },
      { role: 'tool', results: [{ callId: 'x', text: 'ok' }] },
      // the same range (words: false is the default) and the same get_project
      { role: 'assistant', text: '', calls: [{ id: 'b', name: 'get_context', input: { from: 0, to: 600, words: false, catalogue: false } }, { id: 'q', name: 'get_project', input: {} }] },
      { role: 'tool', results: [{ callId: 'b', text: 'na de knip' }, { callId: 'q', text: '{"nieuw":true}' }] },
    ];
    replaceOlderReads(messages);
    const texts = messages.flatMap((m) => (m.role === 'tool' ? m.results.map((r) => r.text!) : []));
    expect(texts[0]).toMatch(/^\[An older get_context result, left out: a newer one follows/);
    expect(texts[1]).toMatch(/^\[An older get_project result, left out: a newer one follows/);
    expect(texts.slice(2)).toEqual(['ok', 'na de knip', '{"nieuw":true}']);
  });

  it('a result is cut to RESULT_CHARS with a note', () => {
    const out = capResult({ text: 'a'.repeat(RESULT_CHARS * 3) });
    expect(out.text!.length).toBe(RESULT_CHARS);
    expect(out.text).toMatch(/\[… 80000 more characters of this result left out\. Ask for less/);
    expect(capResult({ text: 'kort' })).toEqual({ text: 'kort' });
  });

  it('the earlier conversation keeps its newest messages within HISTORY_CHARS and starts with hers', () => {
    const history: ChatMessage[] = Array.from({ length: 41 }, (_, i) => (i % 2
      ? { role: 'user', text: `Vraag ${i}` }
      : { role: 'assistant', text: `Antwoord ${i} `.repeat(600), calls: [] }));
    const kept = boundHistory(history);
    expect(kept[0].role).toBe('user');
    expect(kept.at(-1)).toMatchObject({ role: 'assistant', text: expect.stringContaining('Antwoord 40') });
    expect(kept.reduce((n, m) => n + (m.role === 'tool' ? 0 : m.text.length), 0)).toBeLessThanOrEqual(HISTORY_CHARS);
    expect(kept.length).toBeLessThan(history.length);
    for (const m of kept) if (m.role === 'assistant') expect(m.text.length).toBeLessThanOrEqual(4_000);
  });
});

describe('assistant loop', () => {
  it('a reply that calls apply_ops edits with source assistant and counts as agent activity', async () => {
    const store = await project();
    const studio = studioFollows(store);
    const changes: ChangeEvent[] = [];
    store.on('change', (ev: ChangeEvent) => changes.push(ev));
    const provider = scripted([tools(call('apply_ops', { ops: [textClip(store, 'c_hallo')] })), end('Ik heb een titel toegevoegd.')]);
    const before = store.project.revision;
    const events = await collect(runReply({ store, provider, text: 'Zet er een titel op', signal: new AbortController().signal }));

    expect(events.filter((e) => e.type === 'tool')).toEqual([{ type: 'tool', name: 'apply_ops', status: 'start' }, { type: 'tool', name: 'apply_ops', status: 'done' }]);
    expect(events).toContainEqual({ type: 'text', delta: 'Ik heb een titel toegevoegd.' });
    const done = events.at(-1);
    expect(done).toMatchObject({ type: 'done', revisionBefore: before, revisionAfter: before + 1, changed: true });
    expect((done as { replyId: string }).replyId).toMatch(/^r_/);
    expect(events.some((e) => e.type === 'error')).toBe(false);

    // the edit carries the source assistant: in the change event, the history and the last-edit record
    expect(store.project.tracks[1].clips.map((c) => c.id)).toEqual(['c_hallo']);
    expect(changes.map((c) => c.source)).toEqual(['assistant']);
    const history = readFileSync(store.paths.history, 'utf8').trim().split('\n').map((l) => JSON.parse(l) as { source: string });
    expect(history.at(-1)!.source).toBe('assistant');
    expect(JSON.parse(readFileSync(store.paths.lastEdit, 'utf8')).source).toBe('assistant');

    // in the studio it is agent activity, not her own edit: the empty project starts working
    expect(useStudio.getState().activity[0]).toMatchObject({ source: 'assistant', kind: 'ops' });
    expect(studio.stages).toEqual(['waiting', 'working']);

    // the model was sent the tools (without create_project), and its call's result in the next request
    expect(provider.requests).toHaveLength(2);
    expect(provider.requests[0].tools.map((t) => t.name)).not.toContain('create_project');
    expect(provider.requests[0].tools.map((t) => t.name)).toContain('apply_ops');
    expect(provider.requests[0].messages).toEqual([{ role: 'user', text: 'Zet er een titel op' }]);
    const [asked, answer] = provider.requests[1].messages.slice(-2);
    expect(answer.role).toBe('tool');
    expect(answer.role === 'tool' && answer.results[0].callId).toBe(asked.role === 'assistant' && asked.calls[0].id);
    store.close();
  });

  it('works on its own project without a project argument: the MCP rule to ask first is not the assistant\'s', async () => {
    const saved = process.env.LYNK_CONFIG_DIR;
    process.env.LYNK_CONFIG_DIR = tempDir('lynk-config-');
    // another project open in the studio, as when `lynk mcp` without a folder would have to ask
    const other = await project('Ander');
    writeCurrentProject(currentProjectFile(), other.dir);
    const store = await project('Eigen');
    try {
      const provider = scripted([
        tools(call('get_context', {}), call('apply_ops', { ops: [textClip(store, 'c_eigen')] }), call('report_progress', { steps: ['Titel'], current: 0, done: true })),
        end('Klaar.'),
      ]);
      const events = await collect(runReply({ store, provider, text: 'Zet er een titel op', signal: new AbortController().signal }));
      expect(events.filter((e) => e.type === 'tool' && e.status !== 'start').map((e) => e.type === 'tool' && e.status)).toEqual(['done', 'done', 'done']);
      const results = provider.requests[1].messages.at(-1)!;
      expect(results.role === 'tool' && results.results.map((r) => !!r.isError)).toEqual([false, false, false]);
      expect(results.role === 'tool' && results.results[0].text).toContain('# Eigen');
      expect(JSON.stringify(results)).not.toContain('Ask the person');
      expect(store.project.tracks[1].clips.map((c) => c.id)).toEqual(['c_eigen']);
      expect((await ProjectStore.open(other.dir)).project.tracks[1].clips).toHaveLength(0);
      // the model is never offered a project argument
      const props = (name: string) => Object.keys((inputSchema(provider.requests[0].tools.find((t) => t.name === name)!).properties ?? {}) as object);
      expect(props('apply_ops')).toContain('ops');
      for (const t of provider.requests[0].tools) expect(props(t.name), t.name).not.toContain('project');
    } finally {
      if (saved === undefined) delete process.env.LYNK_CONFIG_DIR; else process.env.LYNK_CONFIG_DIR = saved;
      store.close();
      other.close();
    }
  });

  it('report_progress from the assistant drives deriveStage through working to handover', async () => {
    const store = await project();
    const studio = studioFollows(store);
    const provider = scripted([
      tools(call('report_progress', { steps: ['Titel', 'Controleren'], current: 0 })),
      tools(call('apply_ops', { ops: [textClip(store, 'c_titel')] }), call('report_progress', { current: 1 })),
      tools(call('report_progress', { current: 1, done: true })),
      end('Klaar.'),
    ]);
    const events = await collect(runReply({ store, provider, text: 'Maak een titel', signal: new AbortController().signal }));
    expect(events.filter((e) => e.type === 'progress')).toHaveLength(3);
    expect(store.progress).toMatchObject({ steps: ['Titel', 'Controleren'], done: true, source: 'assistant' });
    expect(store.progress?.stopped).toBeUndefined();
    // the studio watched it work, then handed over
    expect(studio.stages).toEqual(['waiting', 'working', 'handover']);
    // the same, as deriveStage sees it from the store's state alone
    const at = store.progressAt!;
    expect(deriveStage({ hasClips: true, progress: store.progress, lastAgentEditAt: at, lastProgressAt: at, openedAt: at - 1000, now: at + 10, skipped: false, previous: 'working' }).stage).toBe('handover');
    store.close();
  });

  it('a reply that stops to ask her something leaves its plan stopped where it was, never done', async () => {
    const store = await project();
    const provider = scripted([
      tools(call('report_progress', { steps: ['Muziek kiezen', 'Ondertitels', 'Controleren'], current: 0 })),
      end('Welke muziek wil je eronder?'),
    ]);
    const events = await collect(runReply({ store, provider, text: 'Maak er iets moois van', signal: new AbortController().signal }));
    expect(events.some((e) => e.type === 'error')).toBe(false);
    expect(store.progress).toMatchObject({ steps: ['Muziek kiezen', 'Ondertitels', 'Controleren'], current: 0, stopped: true, source: 'assistant' });
    expect(store.progress?.done).toBe(false);
    // the card in the chat says where it stopped ("Claude is gestopt bij stap 1 van 3"), not "klaar"
    const reply = { role: 'assistant', replyId: 'r_x', provider: 'claude', text: 'Welke muziek wil je eronder?', tools: [{ name: 'report_progress', status: 'done' }], revisionBefore: 0, revisionAfter: 0, changed: false, at: 0 } as const;
    expect(replyPlan(reply as never, store.progress!)).toEqual({ finished: false, stoppedAt: { step: 1, total: 3 } });
    // her answer lets it go on with the same plan
    const next = scripted([tools(call('report_progress', { current: 2 })), end('Klaar.')]);
    await collect(runReply({ store, provider: next, text: 'Rustige piano', signal: new AbortController().signal }));
    // on its last step when the reply ended: the plan is done
    expect(store.progress).toMatchObject({ current: 3, done: true });
    expect(store.progress?.stopped).toBeUndefined();
    store.close();
  });

  it('stop keeps the edits made so far and ends progress as stopped', async () => {
    const store = await project();
    const studio = studioFollows(store);
    const stop = new AbortController();
    const provider = scripted([
      tools(call('report_progress', { steps: ['Titel', 'Ondertitels', 'Exporteren'], current: 0 }), call('apply_ops', { ops: [textClip(store, 'c_een')] })),
      tools(call('apply_ops', { ops: [textClip(store, 'c_twee', 'Twee', 2)] })),
      end('niet bereikt'),
    ]);
    // she presses stop while the second edit runs: that tool finishes, no new request is made
    const events = await collect(runReply({ store, provider, text: 'Maak een video', signal: stop.signal }), (e) => {
      if (e.type === 'tool' && e.status === 'start' && provider.requests.length === 2) stop.abort();
    });
    expect(provider.requests).toHaveLength(2);
    expect(store.project.tracks[1].clips.map((c) => c.id)).toEqual(['c_een', 'c_twee']);
    expect(store.progress).toMatchObject({ steps: ['Titel', 'Ondertitels', 'Exporteren'], done: false, stopped: true, source: 'assistant' });
    expect(events.some((e) => e.type === 'error')).toBe(false);
    expect(events.at(-1)).toMatchObject({ type: 'done', changed: true, stopped: true });
    // the studio shows where it stopped, not "klaar"
    studio.tick(Date.now() + 10);
    expect(studio.stages).toEqual(['waiting', 'working', 'handover']);
    expect(useStudio.getState().stoppedAt).toEqual({ step: 1, total: 3 });

    // a stop while the model is thinking ends the request at once
    const store2 = await project();
    const thinking = new AbortController();
    const provider2 = scripted([(req) => new Promise((_, reject) => {
      thinking.abort();
      req.signal.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' })), { once: true });
      if (req.signal.aborted) reject(Object.assign(new Error('aborted'), { name: 'AbortError' }));
    })]);
    const events2 = await collect(runReply({ store: store2, provider: provider2, text: 'Hoi', signal: thinking.signal }));
    expect(events2).toEqual([{ type: 'done', replyId: expect.stringMatching(/^r_/), revisionBefore: 0, revisionAfter: 0, changed: false, stopped: true }]);
    store.close();
    store2.close();
  });

  it('undo of the latest reply restores the revision before it in one step', async () => {
    const store = await project();
    await store.apply([textClip(store, 'c_eigen', 'Van haar')], { source: 'studio' });
    const before = structuredClone(store.project);
    const chat = createChat({
      store,
      provider: () => scripted([
        tools(call('apply_ops', { ops: [textClip(store, 'c_een', 'Een', 2)] })),
        tools(call('apply_ops', { ops: [{ op: 'project.update', name: 'Nieuw' }] })),
        end('Gedaan.'),
      ]),
      broadcast: () => {},
    });
    const { replyId } = chat.send('Twee dingen') as { replyId: string };
    await chat.idle();
    const reply = chat.messages().find((m) => m.role === 'assistant' && m.replyId === replyId)!;
    expect(reply).toMatchObject({ role: 'assistant', revisionBefore: before.revision, revisionAfter: before.revision + 2, changed: true, undoable: true });
    expect(store.project.name).toBe('Nieuw');

    const r = await chat.undo(replyId);
    expect(r).toEqual({ ok: true, revision: before.revision + 3 });
    // the project as it was before the reply, her own edit included
    expect({ ...store.project, revision: 0 }).toEqual({ ...before, revision: 0 });
    // one step: one redo brings the whole reply back, one undo then goes back before it again
    expect(await store.redo('studio')).toBe(true);
    expect(store.project.name).toBe('Nieuw');
    expect(store.project.tracks[1].clips.map((c) => c.id)).toEqual(['c_eigen', 'c_een']);
    expect(await store.undo('studio')).toBe(true);
    expect(store.project.name).toBe(before.name);
    // and the step before the reply is still hers to undo
    expect(await store.undo('studio')).toBe(true);
    expect(store.project.tracks[1].clips).toEqual([]);
    // the chat remembers the reply was undone
    expect(chat.messages().find((m) => m.role === 'assistant' && m.replyId === replyId)).toMatchObject({ undone: true, undoable: false });
    await chat.close();
    store.close();
  });

  it('undo is refused after a later studio edit', async () => {
    const store = await project();
    const chat = createChat({ store, provider: () => scripted([tools(call('apply_ops', { ops: [textClip(store, 'c_ai')] })), end('Gedaan.')]), broadcast: () => {} });
    const { replyId } = chat.send('Een titel') as { replyId: string };
    await chat.idle();
    await store.apply([{ op: 'project.update', name: 'Haar naam' }], { source: 'studio' });
    const after = structuredClone(store.project);
    expect(chat.messages().find((m) => m.role === 'assistant')).toMatchObject({ undoable: false });
    expect(await chat.undo(replyId)).toEqual({ ok: false, code: 'changed-since' });
    expect(store.project).toEqual(after);

    // the store itself refuses too, when the revision is not the reply's last one
    expect(await store.undoTo(0, 'studio', 1)).toEqual({ ok: false, code: 'changed-since' });
    // and an edit someone else made during the reply makes the reply not undoable either
    const store2 = await project();
    const chat2 = createChat({
      store: store2,
      provider: () => scripted([
        tools(call('apply_ops', { ops: [textClip(store2, 'c_ai')] })),
        async () => {
          await store2.apply([{ op: 'project.update', name: 'Tussendoor' }], { source: 'mcp' });
          return tools(call('apply_ops', { ops: [{ op: 'project.update', name: 'AI' }] }));
        },
        end('Klaar.'),
      ]),
      broadcast: () => {},
    });
    const second = chat2.send('Doe iets') as { replyId: string };
    await chat2.idle();
    expect(chat2.messages().find((m) => m.role === 'assistant')).toMatchObject({ changed: true, undoable: false });
    expect(await chat2.undo(second.replyId)).toEqual({ ok: false, code: 'changed-since' });
    expect(store2.project.name).toBe('AI');
    await chat.close();
    await chat2.close();
    store.close();
    store2.close();
  });

  it('stops after 30 tool rounds with code limit', async () => {
    const store = await project();
    let ran = 0;
    store.on('change', () => ran++);
    const names: string[] = [];
    const provider = scripted(() => {
      names.push(`Ronde ${++seq}`);
      return tools(call('apply_ops', { ops: [{ op: 'project.update', name: names.at(-1) }] }));
    });
    const before = store.project.revision;
    const events = await collect(runReply({ store, provider, text: 'Blijf bezig', signal: new AbortController().signal }));
    // the edits of the 30 rounds stay: the project is as the 30th round left it
    expect(store.project.revision).toBe(before + 30);
    expect(store.project.name).toBe(names[29]);
    expect(MAX_TOOL_ROUNDS).toBe(30);
    expect(ran).toBe(30);
    // no 31st request: it would be paid for and its calls thrown away; the reply ends with code limit
    expect(provider.requests).toHaveLength(30);
    expect(events.filter((e) => e.type === 'tool' && e.status === 'done')).toHaveLength(30);
    expect(events.at(-2)).toEqual({ type: 'error', code: 'limit' });
    expect(events.at(-1)).toMatchObject({ type: 'done', changed: true });
    store.close();
  });

  describe('a reply that repeats a failing call', () => {
    const bad = { ops: [{ op: 'clip.remove', clipId: 'bestaat_niet' }] };

    it('stops with code stuck after exactly 3 runs of the same failing call, key order aside', async () => {
      const store = await project();
      // the same input, its keys in another order the second time: the same canonical call
      const reordered = { ops: [{ clipId: 'bestaat_niet', op: 'clip.remove' }] };
      const provider = scripted(() => tools(call('apply_ops', seq % 2 ? bad : reordered)));
      const events = await collect(runReply({ store, provider, text: 'Probeer', signal: new AbortController().signal }));
      expect(events.filter((e) => e.type === 'tool' && e.status === 'error')).toHaveLength(3);
      expect(provider.requests).toHaveLength(3);
      expect(events.at(-2)).toEqual({ type: 'error', code: 'stuck' });
      store.close();
    });

    it('stops inside one round of parallel calls: 3 identical failures, then the rest of the round does not run', async () => {
      const store = await project();
      const other = { ops: [{ op: 'project.update', name: 'Mag niet draaien' }] };
      const provider = scripted(() => tools(call('apply_ops', bad), call('apply_ops', bad), call('apply_ops', bad), call('apply_ops', other)));
      const before = store.project.revision;
      const events = await collect(runReply({ store, provider, text: 'Probeer', signal: new AbortController().signal }));
      expect(events.filter((e) => e.type === 'tool' && e.status === 'start')).toHaveLength(3);
      expect(provider.requests).toHaveLength(1);
      expect(store.project.revision).toBe(before);
      expect(events.at(-2)).toEqual({ type: 'error', code: 'stuck' });
      store.close();
    });

    it('does not count a success, or a different failing call, in between', async () => {
      const store = await project();
      const good = { ops: [{ op: 'project.update', name: 'Goed' }] };
      const other = { ops: [{ op: 'clip.remove', clipId: 'ander' }] };
      const steps = [bad, bad, good, bad, bad, other, bad, bad, good];
      const provider = scripted([...steps.map((input) => tools(call('apply_ops', input))), end('Klaar.')]);
      const events = await collect(runReply({ store, provider, text: 'Probeer', signal: new AbortController().signal }));
      expect(events.some((e) => e.type === 'error')).toBe(false);
      expect(provider.requests).toHaveLength(10);
      store.close();
    });

    it('sorts keys at every depth', async () => {
      const store = await project();
      const a = { ops: [{ op: 'clip.remove', clipId: 'x', extra: { b: 1, a: 2 } }] };
      const b = { ops: [{ extra: { a: 2, b: 1 }, clipId: 'x', op: 'clip.remove' }] };
      const provider = scripted([tools(call('apply_ops', a)), tools(call('apply_ops', b)), tools(call('apply_ops', a)), end('Nee.')]);
      const events = await collect(runReply({ store, provider, text: 'Probeer', signal: new AbortController().signal }));
      expect(events.at(-2)).toEqual({ type: 'error', code: 'stuck' });
      store.close();
    });
  });

  it('a failed request shows redacted details on the page, and neither the file nor the log has them', async () => {
    const api = await startFakeApi();
    const store = await project();
    const key = 'sk-ant-api03-LEAKYKEY-0000-3f9a';
    const logged: string[] = [];
    const spies = (['log', 'error', 'warn', 'info', 'debug'] as const).map((m) => vi.spyOn(console, m).mockImplementation((...a: unknown[]) => void logged.push(a.map(String).join(' '))));
    try {
      api.queue(anthropicError(400, 'invalid_request_error', `bad input from ${key} via sk-ant-abc12345678`));
      const events: ChatEvent[] = [];
      const chat = createChat({
        store, provider: () => createProvider('claude', { key, baseURL: api.url, maxRetries: 0 }), broadcast: (e) => events.push(e),
      });
      chat.send('Hoi');
      await chat.idle();
      const err = events.find((e) => e.type === 'error') as Extract<ChatEvent, { type: 'error' }>;
      expect(err.code).toBe('failed');
      expect(err.details).toMatchObject({ status: 400, type: 'invalid_request_error' });
      for (const secret of [key, 'sk-ant-abc12345678']) {
        expect(JSON.stringify(events)).not.toContain(secret);
        expect(logged.join('\n')).not.toContain(secret);
      }
      const file = readFileSync(join(store.paths.cache, 'chat.json'), 'utf8');
      expect(file).not.toContain('details');
      expect(file).toContain('"error": "failed"');
      expect(JSON.stringify(chat.messages())).not.toContain('details');
      await chat.close();
    } finally {
      for (const sp of spies) sp.mockRestore();
      await api.close();
      store.close();
    }
  });

  it('a loop that throws an Error with the key in its message logs it without the key (a key not shaped like sk-)', async () => {
    const api = await startFakeApi();
    const store = await project();
    const key = 'test-key-NOT-sk-shaped-123';
    const logged: string[] = [];
    const spies = (['log', 'error', 'warn', 'info', 'debug'] as const).map((m) => vi.spyOn(console, m).mockImplementation((...a: unknown[]) => void logged.push(a.map(String).join(' '))));
    try {
      const real = createProvider('claude', { key, baseURL: api.url, maxRetries: 0 });
      // the loop itself throws reading the answer (not the provider): its message carries the key
      const provider: Provider = { ...real, turn: async () => ({ get text(): string { throw new Error(`boom with ${key} inside`); }, calls: [], stop: 'end', raw: { provider: 'claude', content: [] } }) };
      const events: ChatEvent[] = [];
      const chat = createChat({ store, provider: () => provider, broadcast: (e) => events.push(e) });
      chat.send('Hoi');
      await chat.idle();
      const warned = logged.filter((l) => l.includes('the assistant\'s reply failed'));
      expect(warned).toHaveLength(1);
      expect(warned[0]).toContain('boom with');
      expect(logged.join('\n')).not.toContain(key);
      expect(JSON.stringify(events)).not.toContain(key);
      expect(events).toContainEqual({ type: 'error', code: 'failed' });
      await chat.close();
    } finally {
      for (const sp of spies) sp.mockRestore();
      await api.close();
      store.close();
    }
  });

  it('a loop that throws null or undefined does not break the failure handling', async () => {
    const store = await project();
    const events: ChatEvent[] = [];
    const spy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const chat = createChat({ store, provider: () => ({ ...scripted([]), turn: async () => ({ get text(): string { throw null; }, calls: [], stop: 'end', raw: { provider: 'claude', content: [] } }) }), broadcast: (e) => events.push(e) });
      chat.send('Hoi');
      await chat.idle();
      expect(events).toContainEqual({ type: 'error', code: 'failed' });
      expect(events.at(-1)).toMatchObject({ type: 'done' });
      await chat.close();
    } finally {
      spy.mockRestore();
      store.close();
    }
  });

  it('an invalid key mid-reply keeps the edits and reports invalid', async () => {
    // the real Claude provider against the fake API: one edit, then the key is revoked
    const api = await startFakeApi();
    const store = await project();
    try {
      api.queue(
        { sse: { id: 'msg_1', type: 'message', role: 'assistant', model: 'claude-opus-5-5', content: [
          { type: 'tool_use', id: 'toolu_plan', name: 'report_progress', input: { steps: ['Titel', 'Klaar maken'], current: 0 } },
          { type: 'tool_use', id: 'toolu_edit', name: 'apply_ops', input: { ops: [textClip(store, 'c_blijft')] } },
        ], stop_reason: 'tool_use', stop_sequence: null, usage: { input_tokens: 10, output_tokens: 5 } } },
        anthropicError(401, 'authentication_error', 'invalid x-api-key sk-ant-SENTINEL'),
      );
      const provider = createProvider('claude', { key: 'sk-ant-SENTINEL-123', baseURL: api.url, maxRetries: 0 });
      const events = await collect(runReply({ store, provider, text: 'Titel graag', signal: new AbortController().signal }));
      expect(events.filter((e) => e.type === 'error')).toEqual([{ type: 'error', code: 'invalid' }]);
      expect(events.at(-1)).toMatchObject({ type: 'done', changed: true });
      expect(store.project.tracks[1].clips.map((c) => c.id)).toEqual(['c_blijft']);
      // the plan ends as stopped, not as done
      expect(store.progress).toMatchObject({ done: false, stopped: true });
      // the second request carried both results, paired with their calls
      const second = api.seen.filter((s) => s.path.startsWith('/v1/messages'))[1].body as { messages: { role: string; content: { type: string; tool_use_id?: string }[] }[] };
      expect(second.messages.at(-1)!.content.map((b) => b.tool_use_id)).toEqual(['toolu_plan', 'toolu_edit']);
      expect(JSON.stringify(events)).not.toContain('SENTINEL');
    } finally {
      store.close();
      await api.close();
    }
  });

  it('closing the project aborts the reply and saves the chat with a stopped note', async () => {
    const api = await startFakeApi();
    const dir = tempDir();
    const init = await ProjectStore.init(dir, { name: 'Sluiten', width: 360, height: 640 });
    const track = init.project.tracks[1].id;
    init.close();
    const keys = memoryKeyStore();
    keys.load({ claude: 'sk-ant-SENTINEL-789' });
    // the first answer edits and plans; the second never comes: she closes the project meanwhile
    api.queue({ sse: { id: 'msg_1', type: 'message', role: 'assistant', model: 'claude-opus-5-5', content: [
      { type: 'text', text: 'Ik begin.' },
      { type: 'tool_use', id: 'toolu_plan', name: 'report_progress', input: { steps: ['Titel', 'Muziek'], current: 0 } },
      { type: 'tool_use', id: 'toolu_edit', name: 'apply_ops', input: { ops: [{ op: 'clip.add', trackId: track, clip: { id: 'c_titel', type: 'text', text: 'Titel', start: 0, duration: 2 } }] } },
    ], stop_reason: 'tool_use', stop_sequence: null, usage: { input_tokens: 10, output_tokens: 5 } } }, { hold: true });
    const srv = await startStudioServer({ dir, port: 0, assistant: { keys, endpoints: { claude: api.url } } });
    const ws = new WebSocket(`${srv.url.replace('http', 'ws')}/ws`);
    const chatEvents: ChatEvent[] = [];
    ws.on('message', (d) => { const m = JSON.parse(String(d)); if (m.type === 'chat') chatEvents.push(m.event); });
    await new Promise((r) => ws.once('open', r));
    const sent = await fetch(`${srv.url}/api/chat`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ text: 'Maak een video' }) });
    expect(sent.status).toBe(202);
    // the second request is waiting
    await expect.poll(() => api.seen.filter((s) => s.path.startsWith('/v1/messages')).length, { timeout: 10_000 }).toBe(2);
    await expect.poll(() => chatEvents).toContainEqual({ type: 'tool', name: 'apply_ops', status: 'done' });
    expect((await (await fetch(`${srv.url}/api/chat`)).json()).running).toBe(true);
    const t0 = Date.now();
    await srv.close();
    expect(Date.now() - t0).toBeLessThan(5_000);
    ws.terminate();
    await api.close();

    const file = join(dir, '.cache', 'chat.json');
    expect(existsSync(file)).toBe(true);
    const raw = readFileSync(file, 'utf8');
    expect(raw).not.toContain('SENTINEL');
    const saved = JSON.parse(raw) as { messages: Record<string, unknown>[] };
    expect(saved.messages.map((m) => m.role)).toEqual(['user', 'assistant']);
    expect(saved.messages[0]).toMatchObject({ text: 'Maak een video' });
    expect(saved.messages[1]).toMatchObject({ text: 'Ik begin.', stopped: true, changed: true, tools: [{ name: 'report_progress', status: 'done' }, { name: 'apply_ops', status: 'done' }] });
    expect(saved.messages[1].pending).toBeUndefined();

    // the next open: no reply running, the plan ended as stopped, and the studio opens in the editor
    const again = await startStudioServer({ dir, port: 0, assistant: { keys: memoryKeyStore() } });
    try {
      const chat = await (await fetch(`${again.url}/api/chat`)).json() as { running: boolean; messages: Record<string, unknown>[] };
      expect(chat.running).toBe(false);
      expect(chat.messages[1]).toMatchObject({ stopped: true });
      const state = await (await fetch(`${again.url}/api/state`)).json() as { progress: Progress; progressAt: number };
      expect(state.progress).toMatchObject({ stopped: true, done: false });
      const now = Date.now();
      expect(deriveStage({ hasClips: true, progress: state.progress, lastAgentEditAt: null, lastProgressAt: state.progressAt, openedAt: now, now, skipped: false, previous: null }))
        .toEqual({ stage: 'editing', stoppedAt: { step: 1, total: 2 } });
    } finally {
      await again.close();
    }
  });

  it('a reply cut off by a kill keeps its undo: the chat file has its revision after each tool and at close', async () => {
    const store = await project('Gestopt');
    let toolSaved: Record<string, unknown> | undefined;
    // the first answer edits; the second never comes, and the process is killed while it waits
    const provider = scripted([
      tools(call('apply_ops', { ops: [textClip(store, 'c_blijft')] })),
      () => new Promise<TurnResult>(() => {}),
    ]);
    const before = store.project.revision;
    const file = join(store.paths.cache, 'chat.json');
    const stored = () => (JSON.parse(readFileSync(file, 'utf8')) as { messages: Record<string, unknown>[] }).messages[1];
    const chat = createChat({
      store, provider: () => provider,
      broadcast: (e) => { if (e.type === 'tool' && e.status === 'done') toolSaved = stored(); },
    });
    chat.send('Zet er een titel op');
    await expect.poll(() => provider.requests.length).toBe(2);
    // saved when the tool ended: what it changed is in the file already
    expect(toolSaved).toMatchObject({ revisionBefore: before, revisionAfter: before + 1, changed: true, pending: true });
    // she closes the project: the file written in that call is all a killed process leaves
    void chat.close();
    expect(stored()).toMatchObject({ revisionBefore: before, revisionAfter: before + 1, changed: true, stopped: true });
    // the next open offers its undo, and the undo works
    const next = createChat({ store, provider: () => provider, broadcast: () => {} });
    expect(next.messages()[1]).toMatchObject({ stopped: true, changed: true, undoable: true });
    const replyId = (next.messages()[1] as { replyId: string }).replyId;
    expect(await next.undo(replyId)).toMatchObject({ ok: true, revision: before + 2 });
    expect(store.project.tracks[1].clips).toEqual([]);
    store.close();
  });

  it('an odd entry in a hand-written chat.json is read with defaults and never breaks the next reply', async () => {
    const store = await project('Vreemd');
    mkdirSync(store.paths.cache, { recursive: true });
    writeFileSync(join(store.paths.cache, 'chat.json'), JSON.stringify({ messages: [
      { role: 'user', text: 'Hoi', at: 1 },
      // a reply with only its id and provider: no tools, text, revisions or time
      { role: 'assistant', replyId: 'r_kaal', provider: 'claude' },
      { role: 'user', text: 'En nu?' },
      // fields of the wrong kind
      { role: 'assistant', replyId: 'r_raar', provider: 'chatgpt', text: 7, tools: 'apply_ops', revisionBefore: 'x', revisionAfter: null, changed: 'ja', error: 'kapot', at: 'gisteren' },
      { role: 'assistant', replyId: 'r_half', provider: 'claude', text: 'Gedaan.', tools: [{ name: 'apply_ops', status: 'done' }, null, { status: 'error' }], revisionBefore: 0, revisionAfter: 0, error: 'offline', stopped: 1 },
      null, 42, 'tekst', { role: 'system', text: 'niet van ons' },
    ] }));
    const provider = scripted([end('Hallo weer.')]);
    const chat = createChat({ store, provider: () => provider, broadcast: () => {} });
    const read = chat.messages();
    expect(read).toHaveLength(5);
    expect(read[1]).toEqual({ role: 'assistant', replyId: 'r_kaal', provider: 'claude', text: '', tools: [], revisionBefore: 0, revisionAfter: 0, changed: false, at: 0, undoable: false });
    expect(read[3]).toEqual({ role: 'assistant', replyId: 'r_raar', provider: 'chatgpt', text: '', tools: [], revisionBefore: 0, revisionAfter: 0, changed: false, at: 0, undoable: false });
    expect(read[4]).toMatchObject({ tools: [{ name: 'apply_ops', status: 'done' }], error: 'offline', stopped: true });
    // the next reply runs, with the conversation as history
    chat.send('Ben je er nog?');
    await chat.idle();
    const last = chat.messages().at(-1);
    expect(last).toMatchObject({ role: 'assistant', text: 'Hallo weer.' });
    expect((last as { error?: string }).error).toBeUndefined();
    expect(provider.requests[0].messages.at(-1)).toEqual({ role: 'user', text: 'Ben je er nog?' });
    expect(JSON.stringify(provider.requests[0].messages)).toContain('En nu?');
    store.close();
  });

  it('chat routes: a reply over the socket, its undo, and a chat file without keys or images', async () => {
    const api = await startFakeApi();
    const store = await project('Routes');
    const track = store.project.tracks[1].id;
    store.close();
    const keys = memoryKeyStore();
    keys.load({ claude: 'sk-ant-SENTINEL-321' });
    const msg = (id: string, content: unknown[], stop = 'tool_use') => ({ sse: { id, type: 'message', role: 'assistant', model: 'claude-opus-5-5', content, stop_reason: stop, stop_sequence: null, usage: { input_tokens: 10, output_tokens: 5 } } });
    api.queue(
      msg('msg_1', [{ type: 'tool_use', id: 'toolu_1', name: 'apply_ops', input: { ops: [{ op: 'clip.add', trackId: track, clip: { id: 'c_route', type: 'text', text: 'Hoi', start: 0, duration: 2 } }] } }]),
      msg('msg_2', [{ type: 'tool_use', id: 'toolu_2', name: 'render_frame', input: { time: 1, width: 2000 } }]),
      msg('msg_3', [{ type: 'text', text: 'Er staat nu Hoi in beeld.' }], 'end_turn'),
    );
    const srv = await startStudioServer({ dir: store.dir, port: 0, assistant: { keys, endpoints: { claude: api.url } } });
    const ws = new WebSocket(`${srv.url.replace('http', 'ws')}/ws`);
    const events: ChatEvent[] = [];
    ws.on('message', (d) => { const m = JSON.parse(String(d)); if (m.type === 'chat') events.push(m.event); });
    await new Promise((r) => ws.once('open', r));
    const post = (path: string, body: unknown) => fetch(`${srv.url}${path}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
    try {
      expect((await post('/api/chat', { text: '  ' })).status).toBe(400);
      const sent = await post('/api/chat', { text: 'Zet Hoi in beeld' });
      expect(sent.status).toBe(202);
      const { replyId } = await sent.json() as { replyId: string };
      // one reply at a time
      const busy = await post('/api/chat', { text: 'Nog iets' });
      expect([409, 202]).toContain(busy.status);
      if (busy.status === 202) throw new Error('the first reply ended before the second was sent');
      await expect.poll(() => events.at(-1)?.type, { timeout: 60_000 }).toBe('done');
      expect(events.filter((e) => e.type === 'tool').map((e) => `${(e as { name: string }).name}:${(e as { status: string }).status}`))
        .toEqual(['apply_ops:start', 'apply_ops:done', 'render_frame:start', 'render_frame:done']);
      expect(events).toContainEqual({ type: 'text', delta: 'Er staat nu Hoi in beeld.' });
      expect(events.at(-1)).toMatchObject({ type: 'done', replyId, changed: true });
      // the frame went to the model as an image of at most 540 px wide
      const third = api.seen.filter((x) => x.path.startsWith('/v1/messages'))[2].body as { messages: { content: { type: string; content?: { type: string; source?: { data: string } }[] }[] }[] };
      const image = third.messages.at(-1)!.content[0].content!.find((b) => b.type === 'image')!;
      const png = Buffer.from(image.source!.data, 'base64');
      expect(png.readUInt32BE(16)).toBeLessThanOrEqual(540);

      const chat = await (await fetch(`${srv.url}/api/chat`)).json() as { running: boolean; provider: { id: string; name: string }; messages: Record<string, unknown>[] };
      expect(chat.running).toBe(false);
      expect(chat.provider).toEqual({ id: 'claude', name: 'Claude' });
      expect(chat.messages).toMatchObject([{ role: 'user', text: 'Zet Hoi in beeld' }, { role: 'assistant', replyId, provider: 'claude', text: 'Er staat nu Hoi in beeld.', undoable: true }]);
      const raw = readFileSync(join(store.dir, '.cache', 'chat.json'), 'utf8');
      expect(raw).not.toContain('SENTINEL');
      expect(raw).not.toContain(png.toString('base64').slice(0, 40));
      expect(raw.length).toBeLessThan(4_000);

      // undo of the reply, from the chat: refused for an unknown reply
      expect((await post('/api/chat/undo', { replyId: 'r_unknown' })).status).toBe(404);
      const undone = await post('/api/chat/undo', { replyId });
      expect(undone.status).toBe(200);
      expect(await undone.json()).toMatchObject({ ok: true });
      expect(srv.store.project.tracks[1].clips).toEqual([]);
      const again = await post('/api/chat/undo', { replyId });
      expect(again.status).toBe(409);
      expect((await again.json()).error.code).toBe('changed-since');
      // stop with nothing running is fine
      expect((await post('/api/chat/stop', {})).status).toBe(200);
    } finally {
      ws.terminate();
      await srv.close();
      await api.close();
    }
  });

  it.each(['claude', 'chatgpt'] as const)('%s: every request stays under 60k tokens on three 6,000-word sources fully on the timeline', async (id) => {
    // the long-interview fixture with each 40-minute source whole on the timeline: 18,000 words in the context
    const { store, mediaIds } = await longTranscriptProject(tempDir(), 6000, { full: true });
    const api = await startFakeApi();
    const provider = createProvider(id, { key: id === 'claude' ? 'sk-ant-test-budget' : 'sk-proj-test-budget', baseURL: api.url, maxRetries: 0 });
    let n = 0;
    const ask = (name: string, input: unknown): Reply => {
      n++;
      return id === 'claude'
        ? { sse: { id: `msg_${n}`, type: 'message', role: 'assistant', model: 'claude-opus-5-5', content: [{ type: 'tool_use', id: `toolu_${n}`, name, input }], stop_reason: 'tool_use', stop_sequence: null, usage: { input_tokens: 10, output_tokens: 5 } } }
        : { status: 200, json: { id: `resp_${n}`, object: 'response', created_at: 1, model: 'gpt-6.3-astra', status: 'completed', incomplete_details: null, error: null, output: [{ type: 'function_call', id: `fc_${n}`, call_id: `call_${n}`, name, arguments: JSON.stringify(input), status: 'completed' }], parallel_tool_calls: true, tool_choice: 'auto', tools: [] } };
    };
    const say = (text: string): Reply => (id === 'claude'
      ? { sse: { id: 'msg_end', type: 'message', role: 'assistant', model: 'claude-opus-5-5', content: [{ type: 'text', text }], stop_reason: 'end_turn', stop_sequence: null, usage: { input_tokens: 10, output_tokens: 5 } } }
      : { status: 200, json: { id: 'resp_end', object: 'response', created_at: 1, model: 'gpt-6.3-astra', status: 'completed', incomplete_details: null, error: null, output: [{ type: 'message', id: 'msg_end', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text, annotations: [] }] }], parallel_tool_calls: true, tool_choice: 'auto', tools: [] } });
    // reads the context twice (the second time every word), cuts, reads again, and asks for the rest by range
    api.queue(
      ask('get_context', {}),
      ask('get_context', { words: true }),
      ask('apply_ops', { ops: [{ op: 'timeline.removeRange', start: 60, end: 120 }] }),
      ask('get_context', {}),
      ask('get_context', { from: 3600, to: 3700 }),
      say('Ik heb een minuut weggeknipt.'),
    );
    // her earlier conversation: 40 long messages, as POST /api/chat allows them (20,000 characters each)
    const history = Array.from({ length: 40 }, (_, i): ChatMessage => (i % 2
      ? { role: 'assistant', text: `Antwoord ${i} `.repeat(1_500).slice(0, 20_000), calls: [] }
      : { role: 'user', text: `Vraag ${i} `.repeat(2_000).slice(0, 20_000) }));
    try {
      const events = await collect(runReply({ store, provider, history, text: 'Knip de tweede minuut eruit', signal: new AbortController().signal }));
      expect(events.at(-1)).toMatchObject({ type: 'done', changed: true });
      expect(events.some((e) => e.type === 'error')).toBe(false);
      // a minute of the first source is gone
      expect(store.project.tracks[0].clips.reduce((sum, c) => sum + c.duration, 0)).toBe(3 * 2400 - 60);
      const requests = api.seen.filter((s) => s.method === 'POST');
      expect(requests).toHaveLength(6);
      const tokens = requests.map((s) => estimateTokens(JSON.stringify(s.body)));
      console.log(`${id}: estimated tokens per request (characters / ${CHARS_PER_TOKEN}): ${tokens.join(', ')}`);
      for (const t of tokens) expect(t).toBeLessThan(REQUEST_TOKENS);

      // what each request carried of the project: its results of get_context, as text
      const texts = (body: any): string[] => (id === 'claude'
        ? body.messages.flatMap((m: any) => (Array.isArray(m.content) ? m.content : [])).filter((b: any) => b.type === 'tool_result').map((b: any) => (Array.isArray(b.content) ? b.content.map((c: any) => c.text ?? '').join('') : b.content))
        : body.input.filter((i: any) => i.type === 'function_call_output').map((i: any) => (typeof i.output === 'string' ? i.output : i.output.map((c: any) => c.text ?? '').join(''))));
      const last = texts(requests.at(-1)!.body);
      // the first read, repeated after the cut, is a one-line note; the read with every word, the repeat and the range stay
      expect(last.filter((t) => t.startsWith('# Long'))).toHaveLength(3);
      expect(last.filter((t) => /^\[An older get_context result/.test(t))).toHaveLength(1);
      expect(texts(requests.at(-1)!.body)[0]).toMatch(/^\[An older get_context result/);
      // the first read was cut to fit, and says how to fetch the rest
      const first = texts(requests[1].body).at(-1)!;
      expect(first.length).toBeLessThanOrEqual(RESULT_CHARS);
      expect(first).toMatch(/more sentences from \d+:\d\d \(\d+\.\d\d s\) left out: ask with a range, from: \d+\.\d\d/);
      // the range asked for came back: the sentences of the second hour, with their word ids
      const ranged = last.at(-1)!;
      expect(ranged).toContain('(only from 3600.00 to 3700.00)');
      expect(ranged).toMatch(/\[36\d\d\.\d\d–/);
      expect(ranged).not.toMatch(/\[1\d\.\d\d–/);
      // her earlier messages fit their own budget: the newest of them, shortened, and her new message whole
      const firstBody = JSON.stringify(requests[0].body);
      expect(firstBody).toContain('Knip de tweede minuut eruit');
      expect(firstBody).toContain('Vraag 38');
      expect(firstBody).not.toContain('Vraag 0 ');
      expect(estimateTokens(firstBody)).toBeLessThan(15_000);
    } finally {
      store.close();
      await api.close();
    }
  }, 120_000);

  it('stop cancels an export the assistant started', async () => {
    const store = await project();
    await store.apply([{ ...textClip(store, 'c_lang'), clip: { id: 'c_lang', type: 'text', text: 'Lang', start: 0, duration: 20 } }], { source: 'studio' });
    const stop = new AbortController();
    const provider = scripted([tools(call('export', { preset: 'tiktok', quality: 'small' })), end('niet bereikt')]);
    let started = 0;
    const events = await collect(runReply({ store, provider, text: 'Exporteer', signal: stop.signal }), (e) => {
      if (e.type === 'tool' && e.status === 'start') {
        started = Date.now();
        // she stops once the frames are being rendered
        const poll = setInterval(() => {
          if (!existsSync(store.paths.tmp) || !readdirSync(store.paths.tmp).length) return;
          clearInterval(poll);
          setTimeout(() => stop.abort(), 300);
        }, 20);
      }
    });
    expect(events.filter((e) => e.type === 'tool')).toEqual([{ type: 'tool', name: 'export', status: 'start' }, { type: 'tool', name: 'export', status: 'error' }]);
    expect(Date.now() - started).toBeLessThan(15_000);
    expect(provider.requests).toHaveLength(1);
    expect(events.at(-1)).toMatchObject({ type: 'done', stopped: true });
    // no video was written
    expect(existsSync(store.paths.exports) ? readdirSync(store.paths.exports).filter((f) => f.endsWith('.mp4')) : []).toEqual([]);
    store.close();
  }, 120_000);

  it('a reply whose loop throws ends the assistant\'s plan as stopped', async () => {
    const store = await project();
    const events: ChatEvent[] = [];
    // the second answer is not a turn result at all: the loop itself throws reading it
    const chat = createChat({
      store,
      provider: () => scripted([tools(call('report_progress', { steps: ['Titel', 'Muziek'], current: 0 })), () => null as never]),
      broadcast: (e) => events.push(e),
    });
    expect(chat.send('Maak een video')).toMatchObject({ replyId: expect.any(String) });
    await chat.idle();
    expect(events).toContainEqual({ type: 'error', code: 'failed' });
    expect(store.progress).toMatchObject({ steps: ['Titel', 'Muziek'], done: false, stopped: true, source: 'assistant' });
    await chat.close();
    store.close();
  });

  it('a relative export path from the assistant lands in the project\'s exports folder', async () => {
    const store = await project();
    await store.apply([textClip(store, 'c_kort', 'Kort')], { source: 'studio' });
    const provider = scripted([tools(call('export', { preset: 'tiktok', quality: 'small', out: 'mine.mp4', range: { start: 0, end: 0.5 } })), end('Klaar.')]);
    const events = await collect(runReply({ store, provider, text: 'Exporteer naar mine.mp4', signal: new AbortController().signal }));
    expect(events.filter((e) => e.type === 'tool')).toEqual([{ type: 'tool', name: 'export', status: 'start' }, { type: 'tool', name: 'export', status: 'done' }]);
    expect(existsSync(join(store.paths.exports, 'mine.mp4'))).toBe(true);
    expect(existsSync(join(process.cwd(), 'mine.mp4'))).toBe(false);
    store.close();
  }, 120_000);

  it('the assistant\'s export stays in the project\'s exports folder: an absolute path or one with .. is refused', async () => {
    const store = await project();
    await store.apply([textClip(store, 'c_kort', 'Kort')], { source: 'studio' });
    const outside = join(tempDir('lynk-elders-'), 'weg.mp4');
    const tool = assistantTools().find((t) => t.name === 'export')!;
    const ctx = { source: 'assistant', open: async () => store };
    for (const out of [outside, '../weg.mp4', 'sub/../../weg.mp4', '..']) {
      const r = await runTool(tool, ctx, { preset: 'tiktok', quality: 'small', out, range: { start: 0, end: 0.5 } });
      expect(r.isError).toBe(true);
      // the model reads what to do: give a file name
      expect(r.text).toMatch(/^Error: .*exports folder.*file name/);
    }
    expect(existsSync(outside)).toBe(false);
    expect(existsSync(join(store.dir, 'weg.mp4'))).toBe(false);
    // a plain name, and a name in a folder of exports/, are fine
    const ok = await runTool(tool, ctx, { preset: 'tiktok', quality: 'small', out: 'reel/kort.mp4', range: { start: 0, end: 0.5 } });
    expect(ok.isError).toBeFalsy();
    expect(existsSync(join(store.paths.exports, 'reel', 'kort.mp4'))).toBe(true);
    store.close();
  }, 120_000);

  it('MCP\'s export still takes any path an outside agent gives', async () => {
    const store = await project();
    await store.apply([textClip(store, 'c_kort', 'Kort')], { source: 'studio' });
    const out = join(tempDir('lynk-mcp-out-'), 'buiten.mp4');
    const tool = TOOLS.find((t) => t.name === 'export')!;
    const r = await runTool(tool, { source: 'mcp', open: async () => store }, { preset: 'tiktok', quality: 'small', out, range: { start: 0, end: 0.5 } });
    expect(r.isError).toBeFalsy();
    expect(existsSync(out)).toBe(true);
    store.close();
  }, 120_000);

  it('long tools refresh progressAt', async () => {
    const store = await project();
    await store.apply([textClip(store, 'c_lang')], { source: 'studio' });
    const ats: number[] = [];
    const provider = scripted([
      tools(call('report_progress', { steps: ['Exporteren'], current: 0 })),
      (req) => {
        ats.length = 0;
        store.on('progress', (ev: { at: number }) => ats.push(ev.at));
        return tools(call('export', { preset: 'tiktok', quality: 'small', range: { start: 0, end: 1 } }));
      },
      end('Klaar.'),
    ]);
    const events = await collect(runReply({ store, provider, text: 'Exporteer', signal: new AbortController().signal, heartbeatMs: 100 }));
    expect(events.filter((e) => e.type === 'tool' && e.name === 'export').map((e) => (e as { status: string }).status)).toEqual(['start', 'done']);
    // reported again and again while the export ran: progressAt kept moving, the plan stayed the same
    expect(ats.length).toBeGreaterThanOrEqual(3);
    expect(ats).toEqual([...ats].sort((a, b) => a - b));
    // the reply ended without done: the loop finishes the plan
    expect(store.progress).toMatchObject({ steps: ['Exporteren'], done: true, source: 'assistant' });
    store.close();
  }, 120_000);
});
