/**
 * The in-app assistant's providers (Claude through Anthropic, ChatGPT through OpenAI) and where the key
 * lives. Every provider call goes to a local fake API through the SDK's baseURL: no real provider, no
 * real key.
 */
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import WebSocket from 'ws';
import { z } from 'zod';
import { ProjectStore } from '@lynkmotion/engine';
import { tempDir } from '../../../packages/engine/test/fixtures.ts';
import { createProvider, type ChatMessage, type Provider, type ToolDef } from '../src/assistant/providers.ts';
import { fileKeyStore, KEY_STATUSES, keyHint, passing, ProviderError, type ProviderId } from '../src/assistant/keys.ts';
import { CHAT_ERROR_CODES } from '../src/assistant/loop.ts';
import { redact, redactFor, redactKeys } from '../src/assistant/redact.ts';
import { CHAT_ERRORS } from '../../studio/src/lib/api.ts';
import { KEY_STATUSES as STUDIO_STATUSES } from '../../studio/src/lib/assistant.ts';
import { en } from '../../studio/src/strings/en.ts';
import { nl } from '../../studio/src/strings/nl.ts';
import { CHATGPT_MODEL, CLAUDE_MODEL, MAX_TOKENS } from '../src/assistant/models.ts';
import { startStudioServer } from '../src/server.ts';
import { anthropicError, closedPort, headerText, openaiError, startFakeApi, type FakeApi, type Reply } from './fake-providers.ts';

// the servers started here write in the user config folder (who is connected, keys): a folder of this file's own
process.env.LYNK_CONFIG_DIR = tempDir('lynk-config-');

const apis: FakeApi[] = [];
afterEach(async () => {
  for (const a of apis.splice(0)) await a.close();
});
async function fake(fallback?: Reply) {
  const a = await startFakeApi(fallback);
  apis.push(a);
  return a;
}

const KEYS: Record<ProviderId, string> = { claude: 'sk-ant-api03-TESTKEY-claude-0000-3f9a', chatgpt: 'sk-proj-TESTKEY-chatgpt-0000-77b1' };

const tools: ToolDef[] = [
  { name: 'apply_ops', description: 'Change the edit.', input: z.object({ ops: z.array(z.record(z.string(), z.unknown())) }) },
  { name: 'render_frame', description: 'See one frame.', input: z.object({ time: z.number().optional() }) },
];
const signal = () => new AbortController().signal;

/** The error each provider's API sends for a billing problem. */
const billing: Record<ProviderId, Reply> = {
  claude: anthropicError(402, 'billing_error', 'Your credit balance is too low.'),
  chatgpt: openaiError(429, 'insufficient_quota', 'You exceeded your current quota.', 'insufficient_quota'),
};
const unauthorized: Record<ProviderId, (key: string) => Reply> = {
  // some APIs echo the key they got: that text must never leave the server
  claude: (key) => anthropicError(401, 'authentication_error', `invalid x-api-key ${key}`),
  chatgpt: (key) => openaiError(401, 'invalid_request_error', `Incorrect API key provided: ${key}.`, 'invalid_api_key'),
};
const rateLimited: Record<ProviderId, Reply> = {
  claude: anthropicError(429, 'rate_limit_error', 'Number of requests has exceeded your rate limit.'),
  chatgpt: openaiError(429, 'requests', 'Rate limit reached for requests.', 'rate_limit_exceeded'),
};

for (const id of ['claude', 'chatgpt'] as const) {
  describe(`${id} provider`, () => {
    const make = (api: { url: string }, key: string | undefined = KEYS[id]): Provider => createProvider(id, { key, baseURL: api.url, maxRetries: 0 });

    it('maps a 401 to invalid, 429 to rate-limited, a billing error to no-credit, and a refused connection to offline', async () => {
      const api = await fake();
      const p = make(api);
      expect(p.id).toBe(id);
      expect(p.name).toBe(id === 'claude' ? 'Claude' : 'ChatGPT');
      expect(await p.check()).toBe('ok');
      // the key went to the API, and only in a header
      expect(headerText(api.seen[0])).toContain(KEYS[id]);

      api.queue(unauthorized[id](KEYS[id]));
      expect(await p.check()).toBe('invalid');
      api.queue(rateLimited[id]);
      expect(await p.check()).toBe('rate-limited');
      api.queue(billing[id]);
      expect(await p.check()).toBe('no-credit');
      if (id === 'claude') {
        // the monthly spend cap comes as a 429, but no retry helps: no credit
        api.queue(anthropicError(429, 'rate_limit_error', 'Spend limit reached.', 'enforced_spend_limit_reached'));
        expect(await p.check()).toBe('no-credit');
      }
      expect(await make({ url: await closedPort() }).check()).toBe('offline');
      expect(await createProvider(id, { baseURL: api.url }).check()).toBe('missing');
      expect(await make(api, '').check()).toBe('missing');

      // a reply fails the same way, with the code and nothing of the provider's own message
      const turn = () => p.turn({ system: 'S', tools, messages: [{ role: 'user', text: 'Hoi' }], signal: signal() });
      for (const [reply, code] of [[unauthorized[id](KEYS[id]), 'invalid'], [rateLimited[id], 'rate-limited'], [billing[id], 'no-credit']] as const) {
        api.queue(reply);
        const err = await turn().then(() => null, (e: unknown) => e);
        expect(err).toBeInstanceOf(ProviderError);
        expect((err as ProviderError).code).toBe(code);
        expect(String((err as Error).message)).not.toContain(KEYS[id]);
        expect(JSON.stringify(err)).not.toContain(KEYS[id]);
        expect((err as Error).cause).toBeUndefined();
      }
      const offline = await make({ url: await closedPort() }).turn({ system: 'S', tools, messages: [{ role: 'user', text: 'Hoi' }], signal: signal() }).then(() => null, (e: unknown) => e);
      expect((offline as ProviderError).code).toBe('offline');
    });

    it('a 403 is blocked, not invalid: the key is kept and the status is not stored', async () => {
      const api = await fake();
      const forbidden: Reply = id === 'claude'
        ? anthropicError(403, 'permission_error', 'Request not allowed')
        : openaiError(403, 'invalid_request_error', 'Country, region, or territory not supported', 'unsupported_country_region_territory');
      const p = make(api);
      api.queue(forbidden);
      expect(await p.check()).toBe('blocked');
      api.queue(forbidden);
      const err = await p.turn({ system: 'S', tools, messages: [{ role: 'user', text: 'Hoi' }], signal: signal() }).then(() => null, (e: unknown) => e);
      expect((err as ProviderError).code).toBe('blocked');
      // a refused sign-in stays invalid
      api.queue(unauthorized[id](KEYS[id]));
      expect(await p.check()).toBe('invalid');
      expect(passing('blocked')).toBe(true);

      const keys = fileKeyStore(tempDir(), {});
      keys.setKey(id, KEYS[id]);
      keys.setProvider(id);
      const dir = tempDir();
      (await ProjectStore.init(dir, { name: 'Geblokkeerd' })).close();
      const srv = await startStudioServer({ dir, port: 0, assistant: { keys, endpoints: { [id]: api.url } } });
      try {
        const get = async (q = '') => (await (await fetch(`${srv.url}/api/assistant${q}`)).json()).status;
        api.queue(unauthorized[id](KEYS[id]));
        expect(await get()).toBe('invalid');
        // a fresh look that is blocked does not overwrite the status kept before
        api.queue(forbidden);
        expect(await get('?fresh=1')).toBe('blocked');
        expect(await get()).toBe('invalid');
        expect(keys.key(id)).toBe(KEYS[id]);
      } finally {
        await srv.close();
      }
    });

    it('a failed request carries redacted details: no key, no sk-… token', async () => {
      const api = await fake();
      const p = make(api);
      const message = `bad request for ${KEYS[id]} and sk-ant-abc12345678, Authorization: Bearer abc.def-ghi`;
      api.queue(id === 'claude' ? anthropicError(400, 'invalid_request_error', message) : openaiError(400, 'invalid_request_error', message, 'bad_thing'));
      const err = await p.turn({ system: 'S', tools, messages: [{ role: 'user', text: 'Hoi' }], signal: signal() }).then(() => null, (e: unknown) => e) as ProviderError;
      expect(err.code).toBe('failed');
      expect(err.details).toMatchObject({ status: 400, type: 'invalid_request_error' });
      const all = JSON.stringify(err.details) + err.message;
      for (const secret of [KEYS[id], 'sk-ant-abc12345678', 'abc.def-ghi']) expect(all).not.toContain(secret);
      expect(err.details!.message).toContain('•••');
      expect(err.details!.message.length).toBeLessThanOrEqual(300);
      // only a failed request has details
      api.queue(rateLimited[id]);
      const limited = await p.turn({ system: 'S', tools, messages: [{ role: 'user', text: 'Hoi' }], signal: signal() }).then(() => null, (e: unknown) => e) as ProviderError;
      expect(limited.details).toBeUndefined();
    });

    it('a key that is not shaped like sk-… is still removed from details (the exact key, not the pattern)', async () => {
      const api = await fake();
      const key = 'test-key-NOT-sk-shaped-123';
      const p = make(api, key);
      const message = `bad request from ${key} here`;
      api.queue(id === 'claude' ? anthropicError(400, 'invalid_request_error', message) : openaiError(400, 'invalid_request_error', message, 'bad_thing'));
      const err = await p.turn({ system: 'S', tools, messages: [{ role: 'user', text: 'Hoi' }], signal: signal() }).then(() => null, (e: unknown) => e) as ProviderError;
      expect(err.code).toBe('failed');
      expect(JSON.stringify(err.details)).not.toContain(key);
      expect(err.details!.message).toContain('bad request from');
      expect(p.redact!(`x ${key} y`)).toBe('x ••• y');
      expect(p.redact!(`x ${key} y`, true)).toBe('x ••• y');
    });

    it('an overloaded provider (529, 500, 502, 503) is overloaded, not offline, and is asked again next time', async () => {
      const api = await fake();
      const overloaded: Reply[] = id === 'claude'
        ? [anthropicError(529, 'overloaded_error', 'Overloaded'), anthropicError(500, 'api_error', 'Internal server error'), anthropicError(503, 'api_error', 'Service unavailable')]
        : [openaiError(500, 'server_error', 'The server had an error.'), openaiError(502, 'server_error', 'Bad gateway.'), openaiError(503, 'server_error', 'The engine is currently overloaded.')];
      for (const reply of overloaded) {
        api.queue(reply);
        expect(await make(api).check()).toBe('overloaded');
        api.queue(reply);
        const err = await make(api).turn({ system: 'S', tools, messages: [{ role: 'user', text: 'Hoi' }], signal: signal() }).then(() => null, (e: unknown) => e);
        expect((err as ProviderError).code).toBe('overloaded');
      }
      // a refused connection is still hers to check
      expect(await make({ url: await closedPort() }).check()).toBe('offline');

      const keys = fileKeyStore(tempDir(), {});
      keys.setKey(id, KEYS[id]);
      keys.setProvider(id);
      const dir = tempDir();
      (await ProjectStore.init(dir, { name: 'Overbelast' })).close();
      const srv = await startStudioServer({ dir, port: 0, assistant: { keys, endpoints: { [id]: api.url } } });
      try {
        const get = async () => (await (await fetch(`${srv.url}/api/assistant`)).json()).status;
        api.queue(overloaded[0]);
        expect(await get()).toBe('overloaded');
        // not kept: it says nothing lasting about the key
        expect(await get()).toBe('ok');
      } finally {
        await srv.close();
      }
    });

    it('a check the provider refuses for another reason than the key is not a bad key, and is asked again', async () => {
      const api = await fake();
      // the model's details not found: nothing to do with her key
      const notFound = id === 'claude'
        ? anthropicError(404, 'not_found_error', `model: ${CLAUDE_MODEL}`)
        : openaiError(404, 'invalid_request_error', `The model '${CHATGPT_MODEL}' does not exist`, 'model_not_found');
      api.queue(notFound);
      expect(await make(api).check()).toBe('offline');

      const keys = fileKeyStore(tempDir(), {});
      keys.setKey(id, KEYS[id]);
      keys.setProvider(id);
      const dir = tempDir();
      (await ProjectStore.init(dir, { name: 'Check' })).close();
      const srv = await startStudioServer({ dir, port: 0, assistant: { keys, endpoints: { [id]: api.url } } });
      try {
        const get = async () => (await (await fetch(`${srv.url}/api/assistant`)).json()).status;
        const before = api.seen.length;
        api.queue(notFound);
        expect(await get()).toBe('offline');
        // not kept: the next look asks the provider again, and now it answers
        expect(await get()).toBe('ok');
        expect(api.seen.length - before).toBe(2);
      } finally {
        await srv.close();
      }
    });

    it('a refused key is asked again on a fresh look, and on any change of key or provider; a good one is not', async () => {
      const api = await fake();
      const keys = fileKeyStore(tempDir(), {});
      keys.setKey(id, KEYS[id]);
      keys.setProvider(id);
      const dir = tempDir();
      (await ProjectStore.init(dir, { name: 'Opnieuw' })).close();
      const srv = await startStudioServer({ dir, port: 0, assistant: { keys, endpoints: { claude: api.url, chatgpt: api.url } } });
      const checks = () => api.seen.filter((s) => s.method === 'GET').length;
      const get = async (fresh = false) => (await (await fetch(`${srv.url}/api/assistant${fresh ? '?fresh=1' : ''}`)).json()).status;
      const post = async (path: string, body: unknown) => (await (await fetch(`${srv.url}${path}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })).json()).status;
      try {
        api.queue(billing[id]);
        expect(await get()).toBe('no-credit');
        // an ordinary look keeps what the check said: no request per look
        expect(await get()).toBe('no-credit');
        expect(checks()).toBe(1);
        // she topped up: a fresh look (Beginnen, opening Settings) asks again
        expect(await get(true)).toBe('ok');
        expect(checks()).toBe(2);
        // a key that works is not asked again, fresh or not
        expect(await get(true)).toBe('ok');
        expect(checks()).toBe(2);

        // the same key saved again is checked again, not taken from before
        api.queue(billing[id]);
        expect(await post('/api/assistant/key', { provider: id, key: KEYS[id] })).toBe('no-credit');
        expect(await post('/api/assistant/key', { provider: id, key: KEYS[id] })).toBe('ok');
        expect(checks()).toBe(4);
        // and so after choosing a provider
        expect(await post('/api/assistant/provider', { provider: id })).toBe('ok');
        expect(checks()).toBe(5);
      } finally {
        await srv.close();
      }
    });
  });
}

describe('Claude', () => {
  const msg = (content: unknown[], stop_reason: string) => ({ sse: { id: 'msg_1', type: 'message', role: 'assistant', model: CLAUDE_MODEL, content, stop_reason, stop_sequence: null, usage: { input_tokens: 10, output_tokens: 5 } } });

  it('streams a request with adaptive thinking at effort medium, caching, the fallback beta and 16000 tokens', async () => {
    const api = await fake();
    api.queue(msg([{ type: 'text', text: 'Klaar.' }], 'end_turn'));
    const p = createProvider('claude', { key: KEYS.claude, baseURL: api.url, maxRetries: 0 });
    const r = await p.turn({ system: 'Je bent de editor.', tools, messages: [{ role: 'user', text: 'Knip de stiltes weg' }], signal: signal() });
    expect(r).toMatchObject({ text: 'Klaar.', calls: [], stop: 'end' });
    const req = api.seen[0];
    expect(req.path).toMatch(/^\/v1\/messages(\?|$)/);
    expect(req.headers['anthropic-beta']).toContain('server-side-fallback-2026-07-01');
    expect(req.body).toMatchObject({
      model: 'claude-opus-5-5',
      max_tokens: 16000,
      stream: true,
      thinking: { type: 'adaptive' },
      output_config: { effort: 'medium' },
      fallbacks: 'default',
      system: [{ type: 'text', text: 'Je bent de editor.', cache_control: { type: 'ephemeral' } }],
      messages: [{ role: 'user', content: 'Knip de stiltes weg' }],
    });
    // the tools as JSON Schema objects, the last one marked for caching (which caches them all)
    expect(req.body.tools.map((t: { name: string }) => t.name)).toEqual(['apply_ops', 'render_frame']);
    expect(req.body.tools[0].input_schema).toMatchObject({ type: 'object', properties: { ops: { type: 'array' } }, required: ['ops'] });
    expect(req.body.tools[0].input_schema.$schema).toBeUndefined();
    expect(req.body.tools[0].cache_control).toBeUndefined();
    expect(req.body.tools[1].cache_control).toEqual({ type: 'ephemeral' });
    expect(MAX_TOKENS).toBe(16000);
  });

  it('maps the stop reason before it reads the content, and keeps the raw content for the next turn', async () => {
    const api = await fake();
    const p = createProvider('claude', { key: KEYS.claude, baseURL: api.url, maxRetries: 0 });
    const ask = (messages: ChatMessage[] = [{ role: 'user', text: 'Hoi' }]) => p.turn({ system: 'S', tools, messages, signal: signal() });
    const thinking = { type: 'thinking', thinking: 'Eerst kijken.', signature: 'sig-abc' };
    const call = { type: 'tool_use', id: 'toolu_1', name: 'render_frame', input: { time: 2 } };

    api.queue(msg([thinking, { type: 'text', text: 'Ik kijk even.' }, call], 'tool_use'));
    const r = await ask();
    expect(r.stop).toBe('tools');
    expect(r.text).toBe('Ik kijk even.');
    expect(r.calls).toEqual([{ id: 'toolu_1', name: 'render_frame', input: { time: 2 } }]);

    // a truncated tool input is never run; a refusal neither
    api.queue(msg([{ type: 'text', text: 'Ik' }, call], 'max_tokens'));
    expect(await ask()).toMatchObject({ stop: 'limit', calls: [] });
    api.queue(msg([call], 'refusal'));
    expect(await ask()).toMatchObject({ stop: 'refusal', calls: [] });

    // the next turn sends the thinking block back exactly as it came, and the tool result with an image
    api.queue(msg([{ type: 'text', text: 'Mooi.' }], 'end_turn'));
    const png = Buffer.from('89504e47', 'hex');
    await ask([
      { role: 'user', text: 'Hoi' },
      { role: 'assistant', text: r.text, calls: r.calls, raw: r.raw },
      { role: 'tool', results: [{ callId: 'toolu_1', text: 'Frame op 2 s', images: [{ png }] }] },
    ]);
    const sent = api.seen.at(-1)!.body.messages;
    expect(sent[1]).toEqual({ role: 'assistant', content: r.raw.content });
    expect(sent[1].content[0]).toMatchObject(thinking);
    expect(sent[2]).toEqual({
      role: 'user',
      content: [{ type: 'tool_result', tool_use_id: 'toolu_1', content: [{ type: 'text', text: 'Frame op 2 s' }, { type: 'image', source: { type: 'base64', media_type: 'image/png', data: png.toString('base64') } }] }],
    });
  });

  it('a reply cut off with a call sends back no call without its result, and the next turn succeeds', async () => {
    const api = await fake();
    const p = createProvider('claude', { key: KEYS.claude, baseURL: api.url, maxRetries: 0 });
    const call = { type: 'tool_use', id: 'toolu_cut', name: 'apply_ops', input: { ops: [] } };
    api.queue(msg([{ type: 'thinking', thinking: 'a', signature: 's1' }, { type: 'text', text: 'Ik knip' }, call], 'max_tokens'));
    const cut = await p.turn({ system: 'S', tools, messages: [{ role: 'user', text: 'Knip' }], signal: signal() });
    api.queue(msg([call], 'refusal'));
    const refused = await p.turn({ system: 'S', tools, messages: [{ role: 'user', text: 'Knip' }], signal: signal() });
    expect([cut.stop, refused.stop]).toEqual(['limit', 'refusal']);

    // no results follow either reply (its calls were never run); she asks again
    api.queue(msg([{ type: 'text', text: 'Klaar.' }], 'end_turn'));
    const next = await p.turn({
      system: 'S', tools, signal: signal(),
      messages: [
        { role: 'user', text: 'Knip' }, { role: 'assistant', text: cut.text, calls: cut.calls, raw: cut.raw },
        { role: 'user', text: 'Nog eens' }, { role: 'assistant', text: refused.text, calls: refused.calls, raw: refused.raw },
        { role: 'user', text: 'Verder' },
      ],
    });
    expect(next).toMatchObject({ text: 'Klaar.', stop: 'end' });
    const sent = api.seen.at(-1)!.body.messages as { role: string; content: unknown }[];
    expect(JSON.stringify(sent)).not.toContain('toolu_cut');
    // the cut reply's text stays; the refused one held nothing else
    expect(sent.map((m) => m.role)).toEqual(['user', 'assistant', 'user', 'user']);
    expect((sent[1].content as { type: string }[]).map((b) => b.type)).toEqual(['thinking', 'text']);
  });

  it('after a mid-reply fallback runs only the calls after it and sends back no thinking or calls from before it', async () => {
    const api = await fake();
    const p = createProvider('claude', { key: KEYS.claude, baseURL: api.url, maxRetries: 0 });
    const before = [{ type: 'thinking', thinking: 'a', signature: 's1' }, { type: 'text', text: 'Ik be' }, { type: 'tool_use', id: 'toolu_old', name: 'render_frame', input: {} }];
    const fallback = { type: 'fallback', from: { model: CLAUDE_MODEL }, to: { model: 'claude-opus-4-8' } };
    const after = [{ type: 'thinking', thinking: 'b', signature: 's2' }, { type: 'text', text: 'gin.' }, { type: 'tool_use', id: 'toolu_new', name: 'apply_ops', input: { ops: [] } }];
    api.queue(msg([...before, fallback, ...after], 'tool_use'));
    const r = await p.turn({ system: 'S', tools, messages: [{ role: 'user', text: 'Hoi' }], signal: signal() });
    expect(r.calls.map((c) => c.id)).toEqual(['toolu_new']);
    api.queue(msg([{ type: 'text', text: 'Ok.' }], 'end_turn'));
    await p.turn({ system: 'S', tools, messages: [{ role: 'user', text: 'Hoi' }, { role: 'assistant', text: r.text, calls: r.calls, raw: r.raw }, { role: 'tool', results: [{ callId: 'toolu_new', text: 'ok' }] }], signal: signal() });
    expect(api.seen.at(-1)!.body.messages[1].content.map((b: { type: string }) => b.type)).toEqual(['text', 'fallback', 'thinking', 'text', 'tool_use']);
  });

  it('a reply from ChatGPT earlier in the conversation goes to Claude as plain text and calls', async () => {
    const api = await fake();
    const p = createProvider('claude', { key: KEYS.claude, baseURL: api.url, maxRetries: 0 });
    api.queue(msg([{ type: 'text', text: 'Ok.' }], 'end_turn'));
    await p.turn({
      system: 'S', tools, signal: signal(),
      messages: [
        { role: 'user', text: 'Hoi' },
        { role: 'assistant', text: 'Even kijken.', calls: [{ id: 'call_1', name: 'render_frame', input: { time: 1 } }], raw: { provider: 'chatgpt', content: [{ type: 'reasoning', id: 'rs_1', summary: [] }] } },
        { role: 'tool', results: [{ callId: 'call_1', text: 'ok', isError: true }] },
      ],
    });
    const sent = api.seen[0].body.messages;
    expect(sent[1]).toEqual({ role: 'assistant', content: [{ type: 'text', text: 'Even kijken.' }, { type: 'tool_use', id: 'call_1', name: 'render_frame', input: { time: 1 } }] });
    expect(sent[2].content[0]).toMatchObject({ type: 'tool_result', tool_use_id: 'call_1', is_error: true });
  });

  it('stops when the signal aborts', async () => {
    const api = await fake();
    const p = createProvider('claude', { key: KEYS.claude, baseURL: api.url, maxRetries: 0 });
    const ac = new AbortController();
    ac.abort();
    await expect(p.turn({ system: 'S', tools, messages: [{ role: 'user', text: 'Hoi' }], signal: ac.signal })).rejects.toMatchObject({ name: 'AbortError' });
  });
});

describe('ChatGPT', () => {
  const response = (output: unknown[], extra: Record<string, unknown> = {}): Reply => ({
    status: 200,
    json: { id: 'resp_1', object: 'response', created_at: 1, model: CHATGPT_MODEL, status: 'completed', incomplete_details: null, error: null, output, parallel_tool_calls: true, tool_choice: 'auto', tools: [], ...extra },
  });

  it('uses the model OpenAI recommends for tool use, and Claude Opus 5.5', () => {
    // https://developers.openai.com/api/docs/models (16 Dec 2026): GPT-6.3 Astra, the flagship model, with
    // function calling in the Responses API
    expect(CHATGPT_MODEL).toBe('gpt-6.3-astra');
    expect(CLAUDE_MODEL).toBe('claude-opus-5-5');
  });

  it('asks through the Responses API with function tools and maps the stop', async () => {
    const api = await fake();
    const p = createProvider('chatgpt', { key: KEYS.chatgpt, baseURL: api.url, maxRetries: 0 });
    const reasoning = { type: 'reasoning', id: 'rs_1', summary: [], encrypted_content: 'enc-xyz' };
    const call = { type: 'function_call', id: 'fc_1', call_id: 'call_1', name: 'render_frame', arguments: '{"time":2}', status: 'completed' };
    const say = (text: string) => ({ type: 'message', id: 'msg_1', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text, annotations: [] }] });
    api.queue(response([reasoning, say('Ik kijk even.'), call]));
    const r = await p.turn({ system: 'Je bent de editor.', tools, messages: [{ role: 'user', text: 'Knip' }], signal: signal() });
    expect(r).toMatchObject({ text: 'Ik kijk even.', stop: 'tools', calls: [{ id: 'call_1', name: 'render_frame', input: { time: 2 } }] });
    const req = api.seen[0];
    expect(req.path).toBe('/responses');
    expect(req.body).toMatchObject({
      model: 'gpt-6.3-astra',
      instructions: 'Je bent de editor.',
      max_output_tokens: 16000,
      store: false,
      include: ['reasoning.encrypted_content'],
      input: [{ role: 'user', content: 'Knip' }],
    });
    expect(req.body.tools[0]).toMatchObject({ type: 'function', name: 'apply_ops', description: 'Change the edit.', parameters: { type: 'object', required: ['ops'] } });

    // the reasoning and the call go back as they came, with the result (and its image) after them
    api.queue(response([say('Klaar.')]));
    const png = Buffer.from('89504e47', 'hex');
    expect(await p.turn({
      system: 'S', tools, signal: signal(),
      messages: [{ role: 'user', text: 'Knip' }, { role: 'assistant', text: r.text, calls: r.calls, raw: r.raw }, { role: 'tool', results: [{ callId: 'call_1', text: 'Frame', images: [{ png }] }] }],
    })).toMatchObject({ text: 'Klaar.', stop: 'end', calls: [] });
    const input = api.seen[1].body.input;
    expect(input[1]).toMatchObject({ type: 'reasoning', id: 'rs_1', encrypted_content: 'enc-xyz' });
    expect(input.find((i: { type?: string }) => i.type === 'function_call')).toMatchObject({ call_id: 'call_1', name: 'render_frame', arguments: '{"time":2}' });
    expect(input.at(-1)).toEqual({ type: 'function_call_output', call_id: 'call_1', output: [{ type: 'input_text', text: 'Frame' }, { type: 'input_image', image_url: `data:image/png;base64,${png.toString('base64')}`, detail: 'auto' }] });

    // cut off at the token limit, and a refusal
    api.queue(response([call], { status: 'incomplete', incomplete_details: { reason: 'max_output_tokens' } }));
    expect(await p.turn({ system: 'S', tools, messages: [{ role: 'user', text: 'Knip' }], signal: signal() })).toMatchObject({ stop: 'limit', calls: [] });
    api.queue(response([{ type: 'message', id: 'msg_2', role: 'assistant', status: 'completed', content: [{ type: 'refusal', refusal: 'Nee.' }] }]));
    expect(await p.turn({ system: 'S', tools, messages: [{ role: 'user', text: 'Knip' }], signal: signal() })).toMatchObject({ stop: 'refusal', calls: [] });
  });

  it('a reply cut off with a call sends back no call without its result, and the next turn succeeds', async () => {
    const api = await fake();
    const p = createProvider('chatgpt', { key: KEYS.chatgpt, baseURL: api.url, maxRetries: 0 });
    const reasoning = { type: 'reasoning', id: 'rs_cut', summary: [], encrypted_content: 'enc-cut' };
    const call = { type: 'function_call', id: 'fc_cut', call_id: 'call_cut', name: 'apply_ops', arguments: '{"ops":[', status: 'incomplete' };
    api.queue(response([reasoning, call], { status: 'incomplete', incomplete_details: { reason: 'max_output_tokens' } }));
    const cut = await p.turn({ system: 'S', tools, messages: [{ role: 'user', text: 'Knip' }], signal: signal() });
    expect(cut).toMatchObject({ stop: 'limit', calls: [] });

    // no result follows it (its call was never run); she asks again
    api.queue(response([{ type: 'message', id: 'msg_3', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: 'Klaar.', annotations: [] }] }]));
    const next = await p.turn({
      system: 'S', tools, signal: signal(),
      messages: [{ role: 'user', text: 'Knip' }, { role: 'assistant', text: cut.text, calls: cut.calls, raw: cut.raw }, { role: 'user', text: 'Verder' }],
    });
    expect(next).toMatchObject({ text: 'Klaar.', stop: 'end' });
    // neither the call nor the reasoning that led to it (which the API refuses without its call)
    expect(api.seen.at(-1)!.body.input).toEqual([{ role: 'user', content: 'Knip' }, { role: 'user', content: 'Verder' }]);
  });
});

describe('the key', () => {
  /** Every file under `dir`, as text. */
  function filesUnder(dir: string): string {
    if (!existsSync(dir)) return '';
    return readdirSync(dir, { recursive: true, withFileTypes: true }).filter((e) => e.isFile()).map((e) => readFileSync(join(e.parentPath, e.name), 'utf8')).join('\n');
  }

  it('the key never appears in a response, log line or chat file', async () => {
    const api = await fake();
    const dir = tempDir();
    (await ProjectStore.init(dir, { name: 'Sleutel' })).close();
    const config = tempDir();
    const keys = fileKeyStore(config, {});
    const logged: string[] = [];
    const capture = (...a: unknown[]) => void logged.push(a.map(String).join(' '));
    const spies = (['log', 'error', 'warn', 'info', 'debug'] as const).map((m) => vi.spyOn(console, m).mockImplementation(capture));
    const writes = [vi.spyOn(process.stdout, 'write').mockImplementation((c) => (logged.push(String(c)), true)), vi.spyOn(process.stderr, 'write').mockImplementation((c) => (logged.push(String(c)), true))];
    const srv = await startStudioServer({ dir, port: 0, assistant: { keys, endpoints: { claude: api.url, chatgpt: api.url } } });
    const bodies: string[] = [];
    const call = async (path: string, body?: unknown) => {
      const res = await fetch(`${srv.url}${path}`, body === undefined ? undefined : { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
      const text = await res.text();
      bodies.push(text);
      return { status: res.status, json: JSON.parse(text) };
    };
    try {
      expect((await call('/api/assistant')).json).toEqual({ provider: 'claude', name: 'Claude', status: 'missing', keyHint: null });
      const saved = await call('/api/assistant/key', { provider: 'claude', key: KEYS.claude });
      expect(saved.json).toEqual({ ok: true, provider: 'claude', name: 'Claude', status: 'ok', keyHint: 'sk-ant-…3f9a' });
      expect((await call('/api/assistant')).json).toEqual({ provider: 'claude', name: 'Claude', status: 'ok', keyHint: 'sk-ant-…3f9a' });
      // a key the provider refuses, whose error message repeats the key
      api.queue(unauthorized.chatgpt(KEYS.chatgpt));
      expect((await call('/api/assistant/key', { provider: 'chatgpt', key: KEYS.chatgpt })).json).toMatchObject({ ok: true, provider: 'chatgpt', name: 'ChatGPT', status: 'invalid', keyHint: 'sk-proj-…77b1' });
      expect((await call('/api/assistant/provider', { provider: 'chatgpt' })).json).toMatchObject({ ok: true, provider: 'chatgpt', name: 'ChatGPT', keyHint: 'sk-proj-…77b1' });
      // refused requests do not repeat what they got
      expect((await call('/api/assistant/key', { provider: 'gemini', key: KEYS.claude })).status).toBe(400);
      expect((await call('/api/assistant/key', { provider: 'claude', key: `${KEYS.claude} extra` })).status).toBe(400);
      expect((await call('/api/assistant/provider', { provider: 'gemini' })).status).toBe(400);
      // the state and the hello the page gets
      bodies.push(await (await fetch(`${srv.url}/api/state`)).text());
      const ws = new WebSocket(`${srv.url.replace('http', 'ws')}/ws`);
      bodies.push(await new Promise<string>((resolve) => ws.on('message', (d) => resolve(String(d)))));
      ws.close();

      // the key did reach the server's key store, and from there the provider, in a header only
      expect(keys.key('claude')).toBe(KEYS.claude);
      expect(keys.key('chatgpt')).toBe(KEYS.chatgpt);
      expect(api.seen.some((s) => headerText(s).includes(KEYS.claude))).toBe(true);
      expect(api.seen.every((s) => !JSON.stringify(s.body ?? '').includes(KEYS.claude))).toBe(true);
    } finally {
      await srv.close();
      for (const s of [...spies, ...writes]) s.mockRestore();
    }
    for (const key of Object.values(KEYS)) {
      expect(bodies.join('\n')).not.toContain(key);
      expect(logged.join('\n')).not.toContain(key);
      // project.json, .cache/ (where the chat goes) and every other file of the project
      expect(filesUnder(dir)).not.toContain(key);
    }
  });

  it('a server started for tests (LYNK_STUDIO_TEST=1) reads no real key: not keys.json, not the environment', async () => {
    const api = await fake();
    const config = tempDir();
    writeFileSync(join(config, 'keys.json'), JSON.stringify({ provider: 'chatgpt', claude: KEYS.claude, chatgpt: KEYS.chatgpt }));
    vi.stubEnv('LYNK_CONFIG_DIR', config);
    vi.stubEnv('ANTHROPIC_API_KEY', 'sk-ant-api03-FROMENV-0000-aaaa');
    vi.stubEnv('OPENAI_API_KEY', 'sk-proj-FROMENV-0000-bbbb');
    vi.stubEnv('LYNK_STUDIO_TEST', '1');
    const dir = tempDir();
    (await ProjectStore.init(dir, { name: 'Test' })).close();
    const endpoints = { claude: api.url, chatgpt: api.url };
    try {
      const srv = await startStudioServer({ dir, port: 0, assistant: { endpoints } });
      try {
        // an empty store of its own, which the page cannot fill
        expect(await (await fetch(`${srv.url}/api/assistant`)).json()).toEqual({ provider: 'claude', name: 'Claude', status: 'missing', keyHint: null });
        const set = await fetch(`${srv.url}/api/assistant/key`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ provider: 'claude', key: KEYS.claude }) });
        expect(set.status).toBe(403);
        expect(api.seen).toEqual([]);
      } finally {
        await srv.close();
      }
      // a test that hands the server its keys still gets them used
      const keys = fileKeyStore(tempDir(), {});
      keys.setKey('claude', KEYS.claude);
      const injected = await startStudioServer({ dir, port: 0, assistant: { keys, endpoints } });
      try {
        expect(await (await fetch(`${injected.url}/api/assistant`)).json()).toMatchObject({ status: 'ok', keyHint: 'sk-ant-…3f9a' });
      } finally {
        await injected.close();
      }
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('keys.json is written with mode 0600', async () => {
    const config = join(tempDir(), 'Lynk Motion');
    const keys = fileKeyStore(config, {});
    expect(keys.editable).toBe(true);
    expect(keys.provider()).toBe('claude');
    keys.setKey('claude', KEYS.claude);
    const file = join(config, 'keys.json');
    expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual({ claude: KEYS.claude });
    if (process.platform !== 'win32') expect(statSync(file).mode & 0o777).toBe(0o600);
    // a file another program left readable is made private again on the next write
    writeFileSync(file, JSON.stringify({ claude: KEYS.claude }), { mode: 0o644 });
    keys.setProvider('chatgpt');
    if (process.platform !== 'win32') expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(fileKeyStore(config, {}).provider()).toBe('chatgpt');
    keys.setKey('claude', null);
    expect(keys.key('claude')).toBeUndefined();

    // the environment wins when it is set
    const env = fileKeyStore(config, { ANTHROPIC_API_KEY: 'sk-ant-from-env-aaaa', OPENAI_API_KEY: 'sk-from-env-bbbb' });
    env.setKey('claude', KEYS.claude);
    expect(env.key('claude')).toBe('sk-ant-from-env-aaaa');
    expect(env.key('chatgpt')).toBe('sk-from-env-bbbb');

    // a broken file is no key, not a crash
    mkdirSync(join(tempDir(), 'x'), { recursive: true });
    writeFileSync(file, '{kapot');
    expect(fileKeyStore(config, {}).key('claude')).toBeUndefined();
  });

  it('shows only the start and the last four characters', () => {
    expect(keyHint('sk-ant-api03-abcdefghijklmnop-3f9a')).toBe('sk-ant-…3f9a');
    expect(keyHint('sk-proj-abcdefghijklmnop-77b1')).toBe('sk-proj-…77b1');
    expect(keyHint('sk-abcdefghijklmnop1234')).toBe('sk-…1234');
    expect(keyHint('kort')).toBe('…');
    expect(keyHint(undefined)).toBeNull();
  });
});

describe('the error codes, in step in the three places that list them', () => {
  it('the CLI, the studio and both languages know the same key statuses and chat errors', () => {
    expect([...STUDIO_STATUSES]).toEqual([...KEY_STATUSES]);
    expect([...CHAT_ERRORS]).toEqual([...CHAT_ERROR_CODES]);
    expect(KEY_STATUSES).toContain('overloaded');
    for (const t of [nl, en]) {
      for (const code of CHAT_ERROR_CODES) expect(typeof t.chat.errors[code]).toBe('function');
      for (const status of KEY_STATUSES.filter((x) => x !== 'missing')) expect(typeof t.settings.keyStatus[status]).toBe('string');
    }
    expect(nl.chat.errors.overloaded('Claude')).toBe('Claude is even overbelast. Probeer het zo nog eens.');
    expect(nl.chat.errors.blocked('Claude')).toBe('De aanbieder weigert dit verzoek, bijvoorbeeld door een VPN of een land waar de dienst niet beschikbaar is. Je sleutel is bewaard.');
    expect(nl.chat.errors.stuck('Claude')).toBe('De AI bleef dezelfde stap proberen zonder resultaat en is gestopt.');
    expect(nl.chat.details).toBe('Details');
    expect(en.chat.details).toBe('Details');
    expect(en.chat.errors.overloaded('Claude')).toBe('Claude is overloaded right now. Try again in a moment.');
  });
});

describe('redact', () => {
  it('hides the key, sk- tokens, bearer values and long tokens, and keeps at most 300 characters', () => {
    const key = 'my-secret-key-value';
    const out = redact(`k=${key} sk-ant-abc12345678 Bearer xyz.123 ${'A1b2'.repeat(10)} fine`, key);
    expect(out).toBe('k=••• ••• ••• ••• fine');
    expect(redact('woord '.repeat(100), undefined)).toHaveLength(300);
    expect(redact('plain', undefined)).toBe('plain');
  });
});

describe('redactKeys (for log lines)', () => {
  it('removes the keys, sk- shapes and bearer tokens, and keeps a long stack and its long paths whole', () => {
    const key = 'test-key-NOT-sk-shaped-123';
    const path = '/home/user/lynkmotion/apps/desktop/node_modules/.pnpm/some-package@1.2.3/node_modules/some-package/dist/index.js:123:45';
    const stack = `Error: failed for ${key} and sk-ant-abc12345678 with Bearer tok.en-1\n${Array.from({ length: 20 }, () => `    at run (${path})`).join('\n')}`;
    const out = redactKeys(stack, [key, undefined, 'other-secret-key']);
    expect(out).not.toContain(key);
    expect(out).not.toContain('sk-ant-abc12345678');
    expect(out).not.toContain('tok.en-1');
    expect(out.split(path)).toHaveLength(21);
    expect(out.length).toBeGreaterThan(300);
    expect(redactKeys('plain', [])).toBe('plain');
  });

  it('redactFor uses the provider\'s own key, and the patterns when it has none', () => {
    const key = 'test-key-NOT-sk-shaped-123';
    const p = { redact: (t: string, log?: boolean) => redactKeys(t, [key]) + (log ? '/log' : '/page') };
    expect(redactFor(p, `a ${key}`)).toBe('a •••/page');
    expect(redactFor(p, `a ${key}`, true)).toBe('a •••/log');
    expect(redactFor({}, 'a sk-ant-abc12345678')).toBe('a •••');
    expect(redactFor(undefined, 'a sk-ant-abc12345678', true)).toBe('a •••');
  });
});
