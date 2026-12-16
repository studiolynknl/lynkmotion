/**
 * The models the in-app assistant uses, one per provider, and the limits of a request. Change them
 * here; a test pins them so a change is deliberate.
 */

/** Claude: Opus 5.5, with adaptive thinking at effort medium and the server-side refusal fallback. */
export const CLAUDE_MODEL = 'claude-opus-5-5';
export const CLAUDE_EFFORT = 'medium';
/** The beta that takes `fallbacks: 'default'`: a declined request is re-run on Anthropic's recommended model. */
export const CLAUDE_FALLBACK_BETA = 'server-side-fallback-2026-07-01';

/**
 * ChatGPT: GPT-6.3 Astra, with function calling through the Responses API. OpenAI's models page says
 * "If you're not sure where to start, use GPT-6.3 Astra, our flagship model for complex reasoning and
 * coding." (https://developers.openai.com/api/docs/models); the model's own page calls it "Our flagship
 * model for your hardest projects" (https://developers.openai.com/api/docs/models/gpt-6.3-astra). Both
 * read 16 Dec 2026.
 */
export const CHATGPT_MODEL = 'gpt-6.3-astra';
export const CHATGPT_EFFORT = 'medium';

/** The most output tokens one request may use. */
export const MAX_TOKENS = 16000;

/** How long a key check may take (the free request for the model's details), so Settings never waits long. */
export const CHECK_TIMEOUT_MS = 15_000;

export const ENDPOINTS = {
  claude: 'https://api.anthropic.com',
  chatgpt: 'https://api.openai.com/v1',
} as const;
