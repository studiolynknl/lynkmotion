import { afterEach, describe, expect, it } from 'vitest';
import { assistant, hintParts, KEY_PAGES, KEY_STATUSES, startProblem } from '../src/lib/assistant.ts';
import { en, nl } from '../src/strings/index.ts';

const realFetch = globalThis.fetch;
const g = globalThis as unknown as { lynkDesktop?: unknown };
afterEach(() => { globalThis.fetch = realFetch; delete g.lynkDesktop; });

const INFO = { provider: 'claude', name: 'Claude', status: 'ok', keyHint: 'sk-ant-…3f9a' } as const;

describe('Settings › AI-assistent calls', () => {
  it('in a browser, uses the studio server and maps its refusals by code, never by message', async () => {
    const seen: [string, unknown][] = [];
    globalThis.fetch = (async (url: string, init?: RequestInit) => {
      seen.push([url, init?.body ? JSON.parse(String(init.body)) : null]);
      if (url === '/api/assistant') return Response.json(INFO);
      if (url === '/api/assistant/provider') return Response.json({ ok: true, ...INFO, provider: 'chatgpt', name: 'ChatGPT', status: 'missing', keyHint: null });
      return Response.json({ ok: false, error: { code: 'BAD_KEY', message: 'That is not an API key: one word of at most 512 characters.' } }, { status: 400 });
    }) as typeof fetch;
    expect(await assistant.get()).toEqual({ ok: true, info: INFO });
    expect(await assistant.setProvider('chatgpt')).toEqual({ ok: true, info: { provider: 'chatgpt', name: 'ChatGPT', status: 'missing', keyHint: null } });
    expect(await assistant.setKey('claude', 'sk ant')).toEqual({ ok: false, code: 'BAD_KEY' });
    expect(seen).toEqual([['/api/assistant', null], ['/api/assistant/provider', { provider: 'chatgpt' }], ['/api/assistant/key', { provider: 'claude', key: 'sk ant' }]]);
    // a code the studio does not know, a refusal from inside the app, a lost server, a broken answer
    globalThis.fetch = (async () => Response.json({ ok: false, error: { code: 'SOMETHING_NEW', message: 'English' } }, { status: 500 })) as typeof fetch;
    expect(await assistant.setKey('claude', 'sk-x')).toEqual({ ok: false, code: 'FAILED' });
    globalThis.fetch = (async () => Response.json({ ok: false, error: { code: 'IN_APP', message: 'English' } }, { status: 403 })) as typeof fetch;
    expect(await assistant.setKey('claude', 'sk-x')).toEqual({ ok: false, code: 'NOT_ALLOWED' });
    globalThis.fetch = (async () => { throw new TypeError('Failed to fetch'); }) as typeof fetch;
    expect(await assistant.get()).toEqual({ ok: false, code: 'FAILED' });
    globalThis.fetch = (async () => new Response('<html>', { status: 502 })) as typeof fetch;
    expect(await assistant.get()).toEqual({ ok: false, code: 'FAILED' });
  });

  it('in the app, uses the bridge and maps its answers by code, never by its sentence', async () => {
    const calls: unknown[][] = [];
    g.lynkDesktop = {
      assistant: {
        get: async () => { calls.push(['get']); return INFO; },
        setKey: async (p: string, k: string) => { calls.push(['setKey', p, k]); return { ok: false, code: 'NOT_ENCRYPTED', error: 'Some sentence from main' }; },
        setProvider: async (p: string) => { calls.push(['setProvider', p]); return { ok: true, ...INFO, provider: p, name: 'ChatGPT' }; },
      },
    };
    globalThis.fetch = (async () => { throw new Error('the app does not use the server for this'); }) as typeof fetch;
    expect(await assistant.get()).toEqual({ ok: true, info: INFO });
    expect(await assistant.setKey('claude', 'sk-ant-x')).toEqual({ ok: false, code: 'NOT_ENCRYPTED' });
    expect(await assistant.setProvider('chatgpt')).toEqual({ ok: true, info: { ...INFO, provider: 'chatgpt', name: 'ChatGPT' } });
    expect(calls).toEqual([['get'], ['setKey', 'claude', 'sk-ant-x'], ['setProvider', 'chatgpt']]);
    // main refuses a page it does not trust with null for a get; an unknown code is a general failure
    (g.lynkDesktop as { assistant: { get(): Promise<unknown> } }).assistant.get = async () => null;
    expect(await assistant.get()).toEqual({ ok: false, code: 'NOT_ALLOWED' });
    (g.lynkDesktop as { assistant: { setKey(): Promise<unknown> } }).assistant.setKey = async () => ({ ok: false, code: 'WHATEVER', error: 'x' });
    expect(await assistant.setKey('claude', 'sk-ant-x')).toEqual({ ok: false, code: 'FAILED' });
    (g.lynkDesktop as { assistant: { setKey(): Promise<unknown> } }).assistant.setKey = async () => { throw new Error('ipc gone'); };
    expect(await assistant.setKey('claude', 'sk-ant-x')).toEqual({ ok: false, code: 'FAILED' });
  });

  it('has a sentence in both languages for every code, and the two key pages', () => {
    for (const table of [nl, en]) {
      for (const code of ['BAD_PROVIDER', 'BAD_KEY', 'NOT_ENCRYPTED', 'KEY_NOT_SAVED', 'PROVIDER_NOT_SAVED', 'NOT_ALLOWED', 'FAILED'] as const) {
        expect(table.settings.errors[code], code).toBeTruthy();
      }
    }
    expect(KEY_PAGES).toEqual({ claude: 'https://console.anthropic.com/settings/keys', chatgpt: 'https://platform.openai.com/api-keys' });
  });
});

describe('the key hint as R3-01 draws it', () => {
  it('splits the backend hint into its start and last four, for dots in between; never more than the hint', () => {
    expect(hintParts('sk-ant-…3f9a')).toEqual({ start: 'sk-ant-', end: '3f9a' });
    expect(hintParts('sk-proj-…9b2c')).toEqual({ start: 'sk-proj-', end: '9b2c' });
    // a short key: the backend gives no last four
    expect(hintParts('sk-…')).toEqual({ start: 'sk-', end: '' });
    // anything else is shown as it came
    expect(hintParts('abcd')).toBeNull();
  });
});

describe('Beginnen with a key that does not work now', () => {
  it('opens Settings only for a key she must change or unlock (missing, refused, wrong, locked); the rest is said under the composer', () => {
    const got = Object.fromEntries(KEY_STATUSES.map((st) => [st, startProblem(st)]));
    expect(got).toEqual({
      ok: null,
      missing: { settings: 'needKey' },
      invalid: { settings: 'keyProblem' },
      'no-credit': { settings: 'keyProblem' },
      locked: { settings: 'keyProblem' },
      'rate-limited': { say: 'rate-limited' },
      overloaded: { say: 'overloaded' },
      offline: { say: 'offline' },
      blocked: { say: 'blocked' },
    });
  });
});
