/**
 * ChatGPT, through the OpenAI Responses API with function tools. Nothing is stored at OpenAI
 * (`store: false`); the reasoning comes back encrypted and is sent back with the next turn, as the
 * Responses API asks for reasoning models that call tools.
 */
import OpenAI from 'openai';
import { toResponseInputItems } from 'openai/lib/responses/ResponseInputItems';
import { CHATGPT_EFFORT, CHATGPT_MODEL, CHECK_TIMEOUT_MS, ENDPOINTS, MAX_TOKENS } from './models.ts';
import { PROVIDER_NAMES, ProviderError, type ErrorDetails, type KeyStatus, type ProviderErrorCode } from './keys.ts';
import { redact, redactKeys } from './redact.ts';
import type { ChatMessage, Provider, ProviderOptions, StopReason, ToolCall, ToolOutcome, TurnRequest, TurnResult } from './providers.ts';
import { abortReason, answeredCalls, inputSchema } from './wire.ts';

type InputItem = OpenAI.Responses.ResponseInputItem;
type OutputItem = OpenAI.Responses.ResponseOutputItem;

/** Error codes that mean the money ran out or a spend limit was reached (a 429: no retry helps). */
const NO_CREDIT = new Set([
  'insufficient_quota', 'credit_balance_exhausted', 'organization_spend_limit_exceeded', 'project_spend_limit_exceeded',
  'api_key_spend_limit_exceeded', 'organization_usage_limit_exceeded', 'billing_hard_limit_reached', 'billing_not_active',
]);

/** The SDK's typed errors as a code. Never the message: OpenAI's repeats part of the key. */
export function chatgptError(e: unknown): ProviderErrorCode {
  if (e instanceof OpenAI.APIConnectionError) return 'offline';
  if (!(e instanceof OpenAI.APIError)) return 'failed';
  const status = e.status ?? 0;
  if (NO_CREDIT.has(e.code ?? '') || e.type === 'insufficient_quota' || status === 402) return 'no-credit';
  // a 403 is the provider refusing this request (a VPN, a region), not her key: it stays hers
  if (e instanceof OpenAI.PermissionDeniedError || status === 403) return 'blocked';
  if (e instanceof OpenAI.AuthenticationError) return 'invalid';
  if (e instanceof OpenAI.RateLimitError) return 'rate-limited';
  // the provider's own trouble (a 5xx), not her connection
  if (status >= 500) return 'overloaded';
  if (status === 408) return 'offline';
  return 'failed';
}

/** What the page may show of a failed request: the status, the type (or code) and the message, redacted. */
function chatgptDetails(e: unknown, key: string | undefined): ErrorDetails {
  const api = e instanceof OpenAI.APIError ? e : null;
  const type = api?.type ?? api?.code;
  return {
    ...(api?.status ? { status: api.status } : {}),
    ...(type ? { type: redact(String(type), key) } : {}),
    message: redact(e instanceof Error ? e.message : String(e), key),
  };
}

function toolOutput(r: ToolOutcome): InputItem {
  const images = r.images ?? [];
  const output: OpenAI.Responses.ResponseFunctionCallOutputItemList | string = images.length
    ? [
      ...(r.text ? [{ type: 'input_text' as const, text: r.text }] : []),
      ...images.map((img) => ({ type: 'input_image' as const, image_url: `data:image/png;base64,${img.png.toString('base64')}`, detail: 'auto' as const })),
    ]
    : (r.isError ? `Error: ${r.text ?? ''}` : r.text ?? '(no output)');
  return { type: 'function_call_output', call_id: r.callId, output };
}

/**
 * A reply of ChatGPT's to send back, without the calls whose results do not follow (see answeredCalls).
 * A reasoning item left with nothing after it in the reply goes too: the API refuses reasoning without
 * the item it led to.
 */
function echo(output: OutputItem[], answered: Set<string>): InputItem[] {
  const kept = output.filter((o) => o.type !== 'function_call' || answered.has(o.call_id));
  const last = kept.findLastIndex((o) => o.type !== 'reasoning');
  return toResponseInputItems(kept.filter((o, n) => o.type !== 'reasoning' || n < last));
}

function toOpenAI(messages: ChatMessage[]): InputItem[] {
  const out: InputItem[] = [];
  for (const [i, m] of messages.entries()) {
    if (m.role === 'user') out.push({ role: 'user', content: m.text });
    else if (m.role === 'tool') out.push(...m.results.map(toolOutput));
    else if (m.raw?.provider === 'chatgpt') out.push(...echo(m.raw.content as OutputItem[], answeredCalls(messages, i)));
    else {
      // a reply Claude gave earlier in the conversation: its text and the calls whose results follow
      const answered = answeredCalls(messages, i);
      if (m.text) out.push({ role: 'assistant', content: m.text });
      for (const c of m.calls) if (answered.has(c.id)) out.push({ type: 'function_call', call_id: c.id, name: c.name, arguments: JSON.stringify(c.input ?? {}) });
    }
  }
  return out;
}

function parseArguments(raw: string): unknown {
  try {
    return JSON.parse(raw);
  } catch {
    // the tool's own input check refuses it, and the model gets to try again
    return raw;
  }
}

export function chatgptProvider(opts: ProviderOptions): Provider {
  let client: OpenAI | null = null;
  const api = () => {
    if (!opts.key) throw new ProviderError('missing');
    // the key given, and the API's own address: OPENAI_* variables are never read, nothing is logged
    client ??= new OpenAI({ apiKey: opts.key, baseURL: opts.baseURL ?? ENDPOINTS.chatgpt, organization: null, project: null, maxRetries: opts.maxRetries ?? 2, logLevel: 'off' });
    return client;
  };

  return {
    id: 'chatgpt',
    name: PROVIDER_NAMES.chatgpt,
    redact: (text, log) => (log ? redactKeys(text, [opts.key]) : redact(text, opts.key)),

    async turn(req: TurnRequest): Promise<TurnResult> {
      let res: OpenAI.Responses.Response;
      try {
        res = await api().responses.create({
          model: CHATGPT_MODEL,
          instructions: req.system,
          input: toOpenAI(req.messages),
          tools: req.tools.map((t) => ({ type: 'function' as const, name: t.name, description: t.description, parameters: inputSchema(t), strict: false })),
          reasoning: { effort: CHATGPT_EFFORT },
          max_output_tokens: MAX_TOKENS,
          store: false,
          include: ['reasoning.encrypted_content'],
        }, { signal: req.signal });
      } catch (e) {
        if (req.signal.aborted) throw abortReason(req.signal);
        if (e instanceof ProviderError) throw e;
        const code = chatgptError(e);
        throw new ProviderError(code, code === 'failed' ? chatgptDetails(e, opts.key) : undefined);
      }
      if (res.status === 'failed') {
        throw new ProviderError('failed', { ...(res.error?.code ? { type: redact(res.error.code, opts.key) } : {}), message: redact(res.error?.message ?? 'The response failed.', opts.key) });
      }

      // the stop first: a reply cut off by the limit or a refusal runs no calls
      const output = res.output;
      const messages = output.filter((i): i is OpenAI.Responses.ResponseOutputMessage => i.type === 'message');
      const fnCalls = output.filter((i): i is OpenAI.Responses.ResponseFunctionToolCall => i.type === 'function_call');
      let stop: StopReason;
      if (res.status === 'incomplete') stop = res.incomplete_details?.reason === 'content_filter' ? 'refusal' : 'limit';
      else if (messages.some((m) => m.content.some((c) => c.type === 'refusal'))) stop = 'refusal';
      else stop = fnCalls.length ? 'tools' : 'end';
      const calls: ToolCall[] = stop === 'tools' ? fnCalls.map((c) => ({ id: c.call_id, name: c.name, input: parseArguments(c.arguments) })) : [];
      const text = messages.flatMap((m) => m.content.flatMap((c) => (c.type === 'output_text' ? [c.text] : []))).join('\n\n');
      return { text, calls, stop, raw: { provider: 'chatgpt', content: output } };
    },

    async check(): Promise<KeyStatus> {
      if (!opts.key) return 'missing';
      try {
        // free: the model's details, which also tells whether this key may use it; once, and quickly
        await api().models.retrieve(CHATGPT_MODEL, { timeout: CHECK_TIMEOUT_MS, maxRetries: 0 });
        return 'ok';
      } catch (e) {
        const code = chatgptError(e);
        // a refusal that is not about the key (the model not found, say) does not call her key bad: it
        // counts as the provider not being reachable now, which is never kept, so the next look asks again
        return code === 'failed' ? 'offline' : code;
      }
    },
  };
}
