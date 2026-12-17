import { describe, expect, it } from 'vitest';
import { activityRows, actorName, chatMode, mergeTimeline, railLabel, rowText } from '../src/lib/aiApps.ts';
import type { ActivityEntry, ChatMessage, ClientPresence } from '../src/lib/api.ts';
import { en, nl } from '../src/strings/index.ts';

const app = (a: ClientPresence['app'], label: string): ClientPresence => ({ app: a, name: label.toLowerCase(), label, pid: 1, at: 1 });
const entry = (id: string, at: number, status: ActivityEntry['status'], label: ActivityEntry['label'] = { key: 'ops', count: 2 }): ActivityEntry =>
  ({ id, at, app: 'chatgpt', name: 'openai-mcp', tool: 'apply_ops', status, label });

describe('chatMode', () => {
  it('follows the key and the connected apps', () => {
    expect(chatMode(false, [])).toBe('setup');
    expect(chatMode(false, [app('chatgpt', 'ChatGPT')])).toBe('connected');
    expect(chatMode(true, [])).toBe('chat');
    expect(chatMode(true, [app('claude', 'Claude')])).toBe('chat+connected');
  });
});

describe('railLabel', () => {
  it('shows the key provider, else the first app, else AI', () => {
    expect(railLabel(true, 'chatgpt', [app('claude', 'Claude')], nl)).toBe('ChatGPT');
    expect(railLabel(false, 'claude', [app('chatgpt', 'ChatGPT'), app('claude', 'Claude')], nl)).toBe('ChatGPT');
    expect(railLabel(false, 'claude', [], nl)).toBe('AI');
  });
});

describe('activityRows', () => {
  it('folds the start and the end of one call into one done row', () => {
    const rows = activityRows([entry('a', 1, 'start'), entry('b', 2, 'start'), entry('a', 3, 'done')]);
    expect(rows.map((r) => [r.id, r.status])).toEqual([['a', 'done'], ['b', 'start']]);
  });
  it('keeps an error when a start line arrives late', () => {
    expect(activityRows([entry('a', 1, 'error'), entry('a', 1, 'start')])[0].status).toBe('error');
  });
});

describe('mergeTimeline', () => {
  const msgs: ChatMessage[] = [{ role: 'user', text: 'hoi', at: 10 }, { role: 'user', text: 'nog iets', at: 30 }];
  it('puts rows between the messages by time', () => {
    const rows = activityRows([entry('a', 5, 'done'), entry('b', 20, 'done'), entry('c', 40, 'done')]);
    const out = mergeTimeline(msgs, rows).map((i) => (i.kind === 'message' ? `m${i.index}` : i.row.id));
    expect(out).toEqual(['a', 'm0', 'b', 'm1', 'c']);
  });
});

describe('rowText', () => {
  it('writes the sentence in both languages, with a failure marker', () => {
    expect(rowText({ label: { key: 'ops', count: 3 }, status: 'done' }, nl)).toBe('3 bewerkingen toegepast');
    expect(rowText({ label: { key: 'import', count: 1 }, status: 'done' }, nl)).toBe('1 bestand geïmporteerd');
    expect(rowText({ label: { key: 'frame', at: 12 }, status: 'done' }, nl)).toBe('Bekijkt beeld op 0:12');
    expect(rowText({ label: { key: 'transcribe', media: 'video.mp4' }, status: 'error' }, nl)).toBe('Transcribeert video.mp4 (mislukt)');
    expect(rowText({ label: { key: 'export' }, status: 'start' }, en)).toBe('Exporting the video');
  });
});

describe('actorName', () => {
  it('names the AI app behind an MCP edit, the provider behind the assistant, else "de AI"', () => {
    expect(actorName('mcp', [app('chatgpt', 'ChatGPT'), app('claude', 'Claude')], 'claude', nl)).toBe('ChatGPT');
    expect(actorName('mcp', [], 'claude', nl)).toBe('de AI');
    expect(actorName('mcp', [], 'claude', en)).toBe('the AI');
    expect(actorName('assistant', [app('chatgpt', 'ChatGPT')], 'claude', nl)).toBe('Claude');
    expect(actorName('assistant', [], 'chatgpt', en)).toBe('ChatGPT');
    expect(actorName('cli', [app('claude', 'Claude')], 'claude', nl)).toBe('de AI');
    expect(actorName(undefined, [app('claude', 'Claude')], 'claude', en)).toBe('the AI');
  });
});
