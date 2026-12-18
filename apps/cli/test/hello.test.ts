/**
 * The hello a page gets when its socket connects is built across awaits, while the socket already gets
 * every broadcast. A value read before an await and sent after it can be older than an event the page
 * got in between, and the page would keep the older value until a reload. Here the read of the studio's
 * own state (`.cache/studio.json`, the hello's last await) is held until a reply has ended.
 */
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import WebSocket from 'ws';
import { closeRenderers, ProjectStore } from '@lynkmotion/engine';
import { tempDir } from '../../../packages/engine/test/fixtures.ts';
import { onEvent, resetJourney, useStudio } from '../../studio/src/lib/store.ts';
import { memoryKeyStore } from '../src/assistant/keys.ts';
import { startStudioServer } from '../src/server.ts';
import { startFakeApi } from './fake-providers.ts';

// the servers started here write in the user config folder (who is connected, keys): a folder of this file's own
process.env.LYNK_CONFIG_DIR = tempDir('lynk-config-');

const gate = vi.hoisted(() => ({ hold: null as Promise<void> | null, reached: () => {} }));
vi.mock('node:fs/promises', async (importOriginal) => {
  const real = await importOriginal<typeof import('node:fs/promises')>();
  const readFile = (async (...args: Parameters<typeof real.readFile>) => {
    if (gate.hold && String(args[0]).endsWith('studio.json')) {
      gate.reached();
      await gate.hold;
    }
    return real.readFile(...args);
  }) as typeof real.readFile;
  return { ...real, readFile, default: { ...real, readFile } };
});

afterAll(async () => { await closeRenderers(); });
beforeEach(() => resetJourney());

describe('the hello', () => {
  it('says what is true when it is sent: a reply that ended while it was built is not running', async () => {
    const api = await startFakeApi();
    const dir = tempDir();
    (await ProjectStore.init(dir, { name: 'Hallo', width: 360, height: 640 })).close();
    const keys = memoryKeyStore();
    keys.load({ claude: 'sk-ant-test-hello' });
    let answer!: () => void;
    // the model answers once the test says so
    api.queue({ after: new Promise<void>((r) => { answer = r; }), then: { sse: { id: 'msg_1', type: 'message', role: 'assistant', model: 'claude-opus-5-5', content: [{ type: 'text', text: 'Klaar.' }], stop_reason: 'end_turn', stop_sequence: null, usage: { input_tokens: 10, output_tokens: 5 } } } });
    const srv = await startStudioServer({ dir, port: 0, assistant: { keys, endpoints: { claude: api.url } } });
    let ws: WebSocket | undefined;
    try {
      const sent = await fetch(`${srv.url}/api/chat`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ text: 'Hoi' }) });
      expect(sent.status).toBe(202);
      // a page connects while the reply runs; its hello waits on the studio's state file
      let release!: () => void;
      const reached = new Promise<void>((r) => { gate.reached = r; });
      gate.hold = new Promise<void>((r) => { release = r; });
      const got: { type: string; chatRunning?: boolean; event?: { type: string } }[] = [];
      ws = new WebSocket(`${srv.url.replace('http', 'ws')}/ws`);
      ws.on('message', (d) => got.push(JSON.parse(String(d))));
      await Promise.race([reached, new Promise((_, no) => setTimeout(() => no(new Error('the hello never read the studio state')), 10_000))]);
      // meanwhile the reply ends, and the page gets its done
      answer();
      await expect.poll(() => got.some((m) => m.type === 'chat' && m.event?.type === 'done'), { timeout: 10_000 }).toBe(true);
      gate.hold = null;
      release();
      await expect.poll(() => got.some((m) => m.type === 'hello'), { timeout: 10_000 }).toBe(true);
      // the hello came after the done, and says what was true then
      expect(got.findIndex((m) => m.type === 'hello')).toBeGreaterThan(got.findIndex((m) => m.type === 'chat' && m.event?.type === 'done'));
      expect(got.find((m) => m.type === 'hello')!.chatRunning).toBe(false);
      // the page, fed the same messages in the same order, ends with its composer free
      for (const m of got) onEvent(m as never);
      expect(useStudio.getState().chatRunning).toBe(false);
    } finally {
      gate.hold = null;
      ws?.terminate();
      await srv.close();
      await api.close();
    }
  });
});
