/**
 * The time a chat reply's undo takes the store, with three 6,000-word transcripts. A time bound, so this
 * file runs in the serial group (vitest.config.ts SERIAL_FILES), like the store's own 50 ms tests: side by
 * side with the other files a busy CI runner measures the other files, not the undo.
 */
import { afterAll, expect, it } from 'vitest';
import { closeRenderers } from '@lynkmotion/engine';
import { longTranscriptProject, median, tempDir } from '../../../packages/engine/test/fixtures.ts';
import { memoryKeyStore } from '../src/assistant/keys.ts';
import { startStudioServer } from '../src/server.ts';
import { startFakeApi } from './fake-providers.ts';

// the servers started here write in the user config folder (who is connected, keys): a folder of this file's own
process.env.LYNK_CONFIG_DIR = tempDir('lynk-config-');

afterAll(async () => { await closeRenderers(); });

it('undo of a reply from the chat (POST /api/chat/undo) takes the store under 50 ms with three 6,000-word transcripts', async () => {
  // the long-interview fixture of the store's own 50 ms tests, with a full undo history
  const dir = tempDir();
  const { store, mediaIds } = await longTranscriptProject(dir);
  for (let i = 0; i < 100; i++) {
    const r = await store.apply([{ op: 'transcript.editWord', mediaId: mediaIds[i % 3], wordId: `w_${i + 1}`, text: `fill${i}` }], { source: 'test' });
    expect(r.ok).toBe(true);
  }
  store.close();
  const api = await startFakeApi();
  const keys = memoryKeyStore();
  keys.load({ claude: 'sk-ant-test-undo' });
  const srv = await startStudioServer({ dir, port: 0, assistant: { keys, endpoints: { claude: api.url } } });
  // the store's own time inside the route, measured as the store's 50 ms tests measure an edit
  const times: number[] = [];
  const undoTo = srv.store.undoTo.bind(srv.store);
  srv.store.undoTo = async (...a: Parameters<typeof undoTo>) => {
    const t0 = performance.now();
    const r = await undoTo(...a);
    times.push(performance.now() - t0);
    return r;
  };
  const msg = (id: string, content: unknown[], stop = 'tool_use') => ({ sse: { id, type: 'message', role: 'assistant', model: 'claude-opus-5-5', content, stop_reason: stop, stop_sequence: null, usage: { input_tokens: 10, output_tokens: 5 } } });
  const post = (path: string, body: unknown) => fetch(`${srv.url}${path}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  try {
    for (let i = 0; i < 9; i++) {
      // a reply that edits a transcript and the project, as a long reply does
      api.queue(
        msg(`msg_${i}a`, [{ type: 'tool_use', id: `toolu_${i}`, name: 'apply_ops', input: { ops: [
          { op: 'transcript.editWord', mediaId: mediaIds[i % 3], wordId: `w_${300 + i}`, text: `ai${i}` },
          { op: 'project.update', name: `Versie ${i}` },
        ] } }]),
        msg(`msg_${i}b`, [{ type: 'text', text: 'Gedaan.' }], 'end_turn'),
      );
      const sent = await post('/api/chat', { text: `Ronde ${i}` });
      expect(sent.status).toBe(202);
      const { replyId } = await sent.json() as { replyId: string };
      await expect.poll(async () => (await (await fetch(`${srv.url}/api/chat`)).json() as { running: boolean }).running, { timeout: 30_000 }).toBe(false);
      expect(srv.store.project.name).toBe(`Versie ${i}`);
      const undone = await post('/api/chat/undo', { replyId });
      expect(undone.status).toBe(200);
      expect(srv.store.project.name).toBe('Long');
    }
    expect(times).toHaveLength(9);
    console.log(`undo of a reply with three 6,000-word transcripts: median ${median(times).toFixed(1)} ms over ${times.length} (${times.map((t) => t.toFixed(0)).join(' ')})`);
    expect(median(times)).toBeLessThan(50);
  } finally {
    await srv.close();
    await api.close();
  }
}, 600_000);
