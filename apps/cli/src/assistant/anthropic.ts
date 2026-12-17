/**
 * Claude, through the Anthropic API: Opus 5.5 with adaptive thinking at effort medium, prompt caching
 * on the tools, the system prompt and the conversation, and the server-side refusal fallback. Each
 * request streams (the SDK's stream helper and finalMessage()), so a long reply never hits a request
 * timeout.
 */
import Anthropic from '@anthropic-ai/sdk';
import { CHECK_TIMEOUT_MS, CLAUDE_EFFORT, CLAUDE_FALLBACK_BETA, CLAUDE_MODEL, ENDPOINTS, MAX_TOKENS } from './models.ts';
import { PROVIDER_NAMES, ProviderError, type ErrorDetails, type KeyStatus, type ProviderErrorCode } from './keys.ts';
import { redact, redactKeys } from './redact.ts';
import type { ChatMessage, Provider, ProviderOptions, StopReason, ToolCall, ToolOutcome, TurnRequest, TurnResult } from './providers.ts';
import { abortReason, answeredCalls, inputSchema } from './wire.ts';

type Block = Anthropic.Beta.Messages.BetaContentBlock;
type BlockParam = Anthropic.Beta.Messages.BetaContentBlockParam;
type MessageParam = Anthropic.Beta.Messages.BetaMessageParam;

/** The API's stop reasons, mapped before the content is read. */
const STOPS: Record<string, StopReason> = {
  end_turn: 'end',
  stop_sequence: 'end',
  tool_use: 'tools',
  max_tokens: 'limit',
  model_context_window_exceeded: 'limit',
  refusal: 'refusal',
};

/** Error codes that mean the money ran out (a 429 for the spend caps: no retry helps). */
const NO_CREDIT = new Set(['enforced_spend_limit_reached', 'contract_spend_limit_reached', 'linked_organization_spend_limit_reached', 'linked_organization_billing_unavailable']);

/** The SDK's typed errors as a code. Never the message: it can repeat the key. */
export function claudeError(e: unknown): ProviderErrorCode {
  if (e instanceof Anthropic.APIConnectionError) return 'offline';
  if (!(e instanceof Anthropic.APIError)) return 'failed';
  const status = e.status ?? 0;
  // an error inside a stream has no status: its type says what it is
  if (NO_CREDIT.has(e.errorCode ?? '') || e instanceof Anthropic.PaymentRequiredError || e.type === 'billing_error') return 'no-credit';
  // a 403 is the provider refusing this request (a VPN, a region), not her key: it stays hers
  if (e instanceof Anthropic.PermissionDeniedError || status === 403 || e.type === 'permission_error') return 'blocked';
  if (e instanceof Anthropic.AuthenticationError || e.type === 'authentication_error') return 'invalid';
  if (e instanceof Anthropic.RateLimitError || e.type === 'rate_limit_error') return 'rate-limited';
  // the provider's own trouble (a 529, a 5xx), not her connection
  if (status >= 500 || e.type === 'overloaded_error' || e.type === 'api_error') return 'overloaded';
  if (status === 408 || e.type === 'timeout_error') return 'offline';
  return 'failed';
}

/** What the page may show of a failed request: the status, the type and the message, redacted. */
function claudeDetails(e: unknown, key: string | undefined): ErrorDetails {
  const api = e instanceof Anthropic.APIError ? e : null;
  return {
    ...(api?.status ? { status: api.status } : {}),
    ...(api?.type ? { type: redact(String(api.type), key) } : {}),
    message: redact(e instanceof Error ? e.message : String(e), key),
  };
}

/**
 * A reply of Claude's to send back. Unchanged, unless the reply fell back mid-way to another model:
 * then the thinking and the calls before the last `fallback` block are left out, as the API asks (the
 * fallback block itself stays where it was).
 */
function echo(content: Block[]): BlockParam[] {
  const boundary = content.findLastIndex((b) => b.type === 'fallback');
  if (boundary < 0) return content as BlockParam[];
  const dropped = new Set(['thinking', 'redacted_thinking', 'tool_use']);
  return content.filter((b, i) => i >= boundary || !dropped.has(b.type)) as BlockParam[];
}

function toolResult(r: ToolOutcome): Anthropic.Beta.Messages.BetaToolResultBlockParam {
  const content: (Anthropic.Beta.Messages.BetaTextBlockParam | Anthropic.Beta.Messages.BetaImageBlockParam)[] = [];
  if (r.text) content.push({ type: 'text', text: r.text });
  for (const img of r.images ?? []) content.push({ type: 'image', source: { type: 'base64', media_type: 'image/png', data: img.png.toString('base64') } });
  return { type: 'tool_result', tool_use_id: r.callId, content: content.length ? content : '(no output)', ...(r.isError ? { is_error: true } : {}) };
}

function toClaude(messages: ChatMessage[]): MessageParam[] {
  const out: MessageParam[] = [];
  for (const [i, m] of messages.entries()) {
    if (m.role === 'user') out.push({ role: 'user', content: m.text });
    else if (m.role === 'tool') out.push({ role: 'user', content: m.results.map(toolResult) });
    else {
      // only the calls whose results follow (see answeredCalls)
      const answered = answeredCalls(messages, i);
      let content: BlockParam[];
      if (m.raw?.provider === 'claude') {
        content = echo(m.raw.content as Block[]).filter((b) => b.type !== 'tool_use' || answered.has(b.id));
      } else {
        // a reply ChatGPT gave earlier in the conversation: its text and calls
        content = [];
        if (m.text) content.push({ type: 'text', text: m.text });
        for (const c of m.calls) if (answered.has(c.id)) content.push({ type: 'tool_use', id: c.id, name: c.name, input: c.input ?? {} });
      }
      // a reply left with nothing but its thinking (a refused call, say) is not sent at all
      if (content.some((b) => b.type !== 'thinking' && b.type !== 'redacted_thinking')) out.push({ role: 'assistant', content });
    }
  }
  return out;
}

export function claudeProvider(opts: ProviderOptions): Provider {
  let client: Anthropic | null = null;
  const api = () => {
    if (!opts.key) throw new ProviderError('missing');
    // the key given, and the API's own address: ANTHROPIC_* variables are never read, nothing is logged
    client ??= new Anthropic({ apiKey: opts.key, baseURL: opts.baseURL ?? ENDPOINTS.claude, maxRetries: opts.maxRetries ?? 2, logLevel: 'off' });
    return client;
  };

  return {
    id: 'claude',
    name: PROVIDER_NAMES.claude,
    redact: (text, log) => (log ? redactKeys(text, [opts.key]) : redact(text, opts.key)),

    async turn(req: TurnRequest): Promise<TurnResult> {
      let message: Anthropic.Beta.Messages.BetaMessage;
      try {
        const stream = api().beta.messages.stream({
          model: CLAUDE_MODEL,
          max_tokens: MAX_TOKENS,
          thinking: { type: 'adaptive' },
          output_config: { effort: CLAUDE_EFFORT },
          betas: [CLAUDE_FALLBACK_BETA],
          fallbacks: 'default',
          // the tools and the system prompt are the same on every request; the conversation grows
          // (automatic caching marks its last block)
          cache_control: { type: 'ephemeral' },
          system: [{ type: 'text', text: req.system, cache_control: { type: 'ephemeral' } }],
          tools: req.tools.map((t, i) => ({
            name: t.name,
            description: t.description,
            input_schema: inputSchema(t) as Anthropic.Beta.Messages.BetaTool.InputSchema,
            ...(i === req.tools.length - 1 ? { cache_control: { type: 'ephemeral' as const } } : {}),
          })),
          messages: toClaude(req.messages),
        }, { signal: req.signal });
        message = await stream.finalMessage();
      } catch (e) {
        if (req.signal.aborted) throw abortReason(req.signal);
        if (e instanceof ProviderError) throw e;
        const code = claudeError(e);
        throw new ProviderError(code, code === 'failed' ? claudeDetails(e, opts.key) : undefined);
      }

      // the stop reason first: a reply cut off by the limit or a refusal runs no calls
      let stop: StopReason = STOPS[message.stop_reason ?? ''] ?? 'end';
      const content = message.content;
      // after a fallback, only what the model that finished the reply said counts as its calls
      const live = content.slice(content.findLastIndex((b) => b.type === 'fallback') + 1);
      const calls: ToolCall[] = stop === 'tools'
        ? live.filter((b): b is Anthropic.Beta.Messages.BetaToolUseBlock => b.type === 'tool_use').map((b) => ({ id: b.id, name: b.name, input: b.input }))
        : [];
      if (stop === 'tools' && !calls.length) stop = 'end';
      let text = '';
      let fellBack = false;
      for (const b of content) {
        if (b.type === 'fallback') fellBack = true;
        if (b.type !== 'text') continue;
        // the first text after a fallback continues the sentence the declined model began
        text += text && !fellBack ? `\n\n${b.text}` : b.text;
        fellBack = false;
      }
      return { text, calls, stop, raw: { provider: 'claude', content } };
    },

    async check(): Promise<KeyStatus> {
      if (!opts.key) return 'missing';
      try {
        // free: the model's details, which also tells whether this key may use it; once, and quickly
        await api().models.retrieve(CLAUDE_MODEL, null, { timeout: CHECK_TIMEOUT_MS, maxRetries: 0 });
        return 'ok';
      } catch (e) {
        const code = claudeError(e);
        // a refusal that is not about the key (the model not found, say) does not call her key bad: it
        // counts as the provider not being reachable now, which is never kept, so the next look asks again
        return code === 'failed' ? 'offline' : code;
      }
    },
  };
}
