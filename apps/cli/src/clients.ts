/**
 * Who is connected: each `lynk mcp` process writes a small file in the user config folder once its AI app
 * has said hello, and removes it on exit, so the studio can show "Verbonden met Claude". A process that
 * crashed leaves its file behind; readPresence checks the pid, so a dead one never shows.
 */
import { mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { AiApp } from '@lynkmotion/engine';
import { alive, userConfigDir } from './current.ts';

export interface ClientPresence {
  app: AiApp;
  /** The name the client gave in its handshake, cleaned. */
  name: string;
  /** What the studio shows: "Claude", "ChatGPT" or the cleaned name. */
  label: string;
  pid: number;
  /** When it connected (ms since epoch). */
  at: number;
}

const MAX_LABEL = 40;

/** A handshake name made safe to store and show: no control characters, bounded length. */
export function cleanName(name: string): string {
  return name.replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, MAX_LABEL).trim();
}

/** Known clients by their handshake name; anything with openai/chatgpt in it is ChatGPT. */
export function classifyClient(name: string): { app: AiApp; label: string } {
  const clean = cleanName(name);
  const lower = clean.toLowerCase();
  if (lower === 'claude-ai') return { app: 'claude', label: 'Claude' };
  if (lower === 'claude-code') return { app: 'other', label: 'Claude Code' };
  if (lower.includes('openai') || lower.includes('chatgpt')) return { app: 'chatgpt', label: 'ChatGPT' };
  return { app: 'other', label: clean || 'AI-app' };
}

export function clientsDir(env: NodeJS.ProcessEnv = process.env): string {
  return join(userConfigDir(env), 'mcp-clients');
}

/** Note that this process has a client. Never throws: MCP works without it. */
export function writePresence(dir: string, p: ClientPresence): void {
  try {
    mkdirSync(dir, { recursive: true });
    const file = join(dir, `${p.pid}.json`);
    const tmp = `${file}.${process.pid}.tmp`;
    writeFileSync(tmp, JSON.stringify(p));
    renameSync(tmp, file);
  } catch {
    // a read-only config folder only means the studio does not show who is connected
  }
}

export function removePresence(dir: string, pid: number): void {
  try {
    rmSync(join(dir, `${pid}.json`), { force: true });
  } catch {
    // nothing to do
  }
}

/** The clients whose process still runs, newest first. Unreadable files are skipped. Never throws. */
export function readPresence(dir: string, isAlive: (pid: number) => boolean = alive): ClientPresence[] {
  let files: string[];
  try {
    files = readdirSync(dir);
  } catch {
    return [];
  }
  const out: ClientPresence[] = [];
  for (const f of files) {
    if (!f.endsWith('.json')) continue;
    try {
      const v = JSON.parse(readFileSync(join(dir, f), 'utf8')) as Partial<ClientPresence>;
      if (typeof v.pid !== 'number' || typeof v.at !== 'number' || typeof v.name !== 'string' || typeof v.label !== 'string') continue;
      if (v.app !== 'claude' && v.app !== 'chatgpt' && v.app !== 'other') continue;
      if (!isAlive(v.pid)) continue;
      out.push({ app: v.app, name: v.name, label: v.label, pid: v.pid, at: v.at });
    } catch {
      // half-written or corrupt: skip
    }
  }
  return out.sort((a, b) => b.at - a.at);
}
