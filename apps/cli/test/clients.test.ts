import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { tempDir } from '../../../packages/engine/test/fixtures.ts';
import { classifyClient, readPresence, removePresence, writePresence } from '../src/clients.ts';

describe('classifyClient', () => {
  it('knows Claude and ChatGPT', () => {
    expect(classifyClient('claude-ai')).toEqual({ app: 'claude', label: 'Claude' });
    expect(classifyClient('chatgpt')).toEqual({ app: 'chatgpt', label: 'ChatGPT' });
    expect(classifyClient('OpenAI-MCP')).toEqual({ app: 'chatgpt', label: 'ChatGPT' });
  });
  it('files Claude Code and unknown apps under other', () => {
    expect(classifyClient('claude-code')).toEqual({ app: 'other', label: 'Claude Code' });
    const c = classifyClient('Cursor\u0007' + 'x'.repeat(60));
    expect(c.app).toBe('other');
    expect(c.label).not.toMatch(/[\u0000-\u001f\u007f]/);
    expect(c.label.length).toBeLessThanOrEqual(40);
    expect(c.label.startsWith('Cursor')).toBe(true);
  });
  it('has a fallback label for no name', () => {
    expect(classifyClient('')).toEqual({ app: 'other', label: 'AI-app' });
  });
});

describe('presence files', () => {
  const p = (pid: number, at: number) => ({ app: 'claude' as const, name: 'claude-ai', label: 'Claude', pid, at });

  it('lists live clients, newest first', () => {
    const dir = join(tempDir('lynk-clients-'), 'mcp-clients');
    writePresence(dir, p(11, 1));
    writePresence(dir, p(12, 2));
    expect(readPresence(dir, () => true).map((x) => x.pid)).toEqual([12, 11]);
  });
  it('leaves out a crashed process', () => {
    const dir = join(tempDir('lynk-clients-'), 'mcp-clients');
    writePresence(dir, p(11, 1));
    writePresence(dir, p(12, 2));
    expect(readPresence(dir, (pid) => pid === 11).map((x) => x.pid)).toEqual([11]);
  });
  it('skips bad files and a missing folder', () => {
    const dir = join(tempDir('lynk-clients-'), 'mcp-clients');
    expect(readPresence(dir, () => true)).toEqual([]);
    writePresence(dir, p(11, 1));
    writeFileSync(join(dir, '99.json'), '{not json');
    writeFileSync(join(dir, '98.json'), JSON.stringify({ pid: 'x' }));
    expect(readPresence(dir, () => true).map((x) => x.pid)).toEqual([11]);
  });
  it('removes a presence and never throws', () => {
    const dir = join(tempDir('lynk-clients-'), 'mcp-clients');
    writePresence(dir, p(11, 1));
    removePresence(dir, 11);
    expect(existsSync(join(dir, '11.json'))).toBe(false);
    expect(() => removePresence(dir, 11)).not.toThrow();
    const blocker = join(tempDir('lynk-clients-'), 'file');
    writeFileSync(blocker, '');
    expect(() => writePresence(join(blocker, 'sub'), p(1, 1))).not.toThrow();
    mkdirSync(dir, { recursive: true });
  });
});
