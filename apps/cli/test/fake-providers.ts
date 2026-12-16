/**
 * A local stand-in for the Anthropic and OpenAI APIs, reached through each SDK's `baseURL`. Tests script
 * its answers; it records every request it gets (headers and body). No real provider is ever called and
 * no real key is ever used.
 */
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';

export interface Seen { method: string; path: string; headers: IncomingMessage['headers']; body: any }

/** What the fake answers: a JSON reply, or (for a streaming Anthropic request) a message sent as SSE. */
export type Reply =
  | { status: number; json: unknown; headers?: Record<string, string> }
  | { sse: Record<string, unknown> }
  /** No answer at all: the request waits until the client gives up or the fake closes. */
  | { hold: true }
  /** Another answer, after a while (a model that thinks first). */
  | { delayMs: number; then: Reply }
  /** Another answer, once the test says so (a screenshot taken while the model is still working). */
  | { after: Promise<unknown>; then: Reply };

export interface FakeApi {
  url: string;
  seen: Seen[];
  /** Answer the next requests in order; once the list is used up, the default answers. */
  queue(...replies: Reply[]): void;
  /** The answer when nothing is queued. */
  fallback: Reply;
  close(): Promise<void>;
}

/** An Anthropic message as the streaming endpoint sends it, event by event. */
function sseEvents(message: Record<string, unknown>): string {
  const content = (message.content ?? []) as Record<string, any>[];
  const events: [string, unknown][] = [];
  events.push(['message_start', { type: 'message_start', message: { ...message, content: [], stop_reason: null, usage: { input_tokens: 10, output_tokens: 0 } } }]);
  content.forEach((block, index) => {
    if (block.type === 'text') {
      events.push(['content_block_start', { type: 'content_block_start', index, content_block: { type: 'text', text: '' } }]);
      events.push(['content_block_delta', { type: 'content_block_delta', index, delta: { type: 'text_delta', text: block.text } }]);
    } else if (block.type === 'tool_use') {
      events.push(['content_block_start', { type: 'content_block_start', index, content_block: { type: 'tool_use', id: block.id, name: block.name, input: {} } }]);
      events.push(['content_block_delta', { type: 'content_block_delta', index, delta: { type: 'input_json_delta', partial_json: JSON.stringify(block.input) } }]);
    } else if (block.type === 'thinking') {
      events.push(['content_block_start', { type: 'content_block_start', index, content_block: { type: 'thinking', thinking: '', signature: '' } }]);
      events.push(['content_block_delta', { type: 'content_block_delta', index, delta: { type: 'thinking_delta', thinking: block.thinking } }]);
      events.push(['content_block_delta', { type: 'content_block_delta', index, delta: { type: 'signature_delta', signature: block.signature } }]);
    } else {
      events.push(['content_block_start', { type: 'content_block_start', index, content_block: block }]);
    }
    events.push(['content_block_stop', { type: 'content_block_stop', index }]);
  });
  events.push(['message_delta', { type: 'message_delta', delta: { stop_reason: message.stop_reason, stop_sequence: null }, usage: { output_tokens: 5 } }]);
  events.push(['message_stop', { type: 'message_stop' }]);
  return events.map(([event, data]) => `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`).join('');
}

/**
 * What the real APIs refuse with a 400: a call sent back with no result after it. Anthropic wants a
 * tool_result for every tool_use in the very next message; OpenAI a function_call_output for every
 * function_call, and every reasoning item followed by the item it reasoned about.
 */
function unpaired(path: string, body: any): string | null {
  if (path.startsWith('/v1/messages') && Array.isArray(body?.messages)) {
    const msgs = body.messages as { role: string; content: unknown }[];
    for (const [i, m] of msgs.entries()) {
      if (m.role !== 'assistant' || !Array.isArray(m.content)) continue;
      const next = msgs[i + 1];
      const results = new Set(Array.isArray(next?.content) ? (next.content as any[]).filter((b) => b.type === 'tool_result').map((b) => b.tool_use_id) : []);
      for (const b of m.content as any[]) if (b.type === 'tool_use' && !results.has(b.id)) return `tool_use ids were found without tool_result blocks immediately after: ${b.id}`;
    }
  }
  if (path.startsWith('/responses') && Array.isArray(body?.input)) {
    const items = body.input as any[];
    const outputs = new Set(items.filter((i) => i.type === 'function_call_output').map((i) => i.call_id));
    for (const [n, i] of items.entries()) {
      if (i.type === 'function_call' && !outputs.has(i.call_id)) return `No tool output found for function call ${i.call_id}.`;
      if (i.type === 'reasoning') {
        const rest = items.slice(n + 1);
        const end = rest.findIndex((x) => x.role === 'user' || x.type === 'function_call_output');
        if (!(end < 0 ? rest : rest.slice(0, end)).some((x) => x.type !== 'reasoning')) return `Item '${i.id}' of type 'reasoning' was provided without its required following item.`;
      }
    }
  }
  return null;
}

export async function startFakeApi(fallback: Reply = { status: 200, json: { id: 'model', type: 'model' } }): Promise<FakeApi> {
  const seen: Seen[] = [];
  const queued: Reply[] = [];
  const api: FakeApi = {
    url: '',
    seen,
    queue: (...r) => void queued.push(...r),
    fallback,
    close: () => new Promise<void>((resolve) => { server.close(() => resolve()); server.closeAllConnections(); }),
  };
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      let body: unknown = raw;
      try { body = raw ? JSON.parse(raw) : undefined; } catch { /* not JSON */ }
      seen.push({ method: req.method ?? '', path: req.url ?? '', headers: req.headers, body });
      const refused = unpaired(req.url ?? '', body);
      if (refused) {
        // as the real API does; the queued answer stays for the next request
        res.writeHead(400, { 'content-type': 'application/json', 'x-should-retry': 'false' });
        res.end(JSON.stringify((req.url ?? '').startsWith('/v1/messages')
          ? { type: 'error', error: { type: 'invalid_request_error', message: refused }, request_id: 'req_test' }
          : { error: { message: refused, type: 'invalid_request_error', param: 'input', code: null } }));
        return;
      }
      const answer = (reply: Reply): void => {
        if ('delayMs' in reply) {
          setTimeout(() => answer(reply.then), reply.delayMs);
          return;
        }
        if ('after' in reply) {
          void reply.after.then(() => answer(reply.then));
          return;
        }
        if ('hold' in reply) return;
        if ('sse' in reply) {
          res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
          res.end(sseEvents(reply.sse));
          return;
        }
        res.writeHead(reply.status, { 'content-type': 'application/json', 'x-should-retry': 'false', ...reply.headers });
        res.end(JSON.stringify(reply.json));
      };
      answer(queued.shift() ?? api.fallback);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  api.url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return api;
}

/** A port nothing listens on: the connection is refused. */
export async function closedPort(): Promise<string> {
  const s = createServer();
  await new Promise<void>((resolve) => s.listen(0, '127.0.0.1', resolve));
  const port = (s.address() as AddressInfo).port;
  await new Promise<void>((resolve) => s.close(() => resolve()));
  return `http://127.0.0.1:${port}`;
}

/** Anthropic's error body. */
export const anthropicError = (status: number, type: string, message: string, errorCode?: string): Reply => ({
  status,
  json: { type: 'error', error: { type, message, ...(errorCode ? { details: { error_code: errorCode } } : {}) }, request_id: 'req_test' },
});

/** OpenAI's error body. */
export const openaiError = (status: number, type: string, message: string, code: string | null = null): Reply => ({
  status,
  json: { error: { message, type, param: null, code } },
});

/** Every header value of a request, joined: where a key would show up. */
export const headerText = (s: Seen) => JSON.stringify(s.headers);
