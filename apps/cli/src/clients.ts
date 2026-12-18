/**
 * Who is connected: each `lynk mcp` process writes a small file in the user config folder once its AI app
 * has said hello, refreshes it every 30 s, and removes it on exit, so the studio can show "Verbonden met
 * Claude". A process that crashed leaves its file behind: readPresence checks the pid, and drops a file
 * not refreshed for 90 s, as the system may have given that pid to another process.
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
  /** When it last said it is still there (ms since epoch): refreshed every PRESENCE_REFRESH_MS. */
  at: number;
  /** When it connected (ms since epoch); `at` in a file written before there was a refresh. */
  since?: number;
}

/** How often a `lynk mcp` process refreshes its file. */
export const PRESENCE_REFRESH_MS = 30_000;
/** A file not refreshed for this long is left by a process that is gone, whatever process has its pid now. */
export const PRESENCE_MAX_AGE_MS = 90_000;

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

/**
 * The clients whose process still runs, the newest connection first. Unreadable files are skipped, and a
 * file not refreshed for PRESENCE_MAX_AGE_MS is removed. Never throws.
 */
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
      if (Date.now() - v.at > PRESENCE_MAX_AGE_MS) {
        rmSync(join(dir, f), { force: true });
        continue;
      }
      if (!isAlive(v.pid)) continue;
      out.push({ app: v.app, name: v.name, label: v.label, pid: v.pid, at: v.at, since: typeof v.since === 'number' ? v.since : v.at });
    } catch {
      // half-written or corrupt, or not removable now: skip
    }
  }
  return out.sort((a, b) => (b.since ?? b.at) - (a.since ?? a.at));
}
