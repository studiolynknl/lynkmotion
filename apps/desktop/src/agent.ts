/** Helpers the main process uses to answer the studio: the agent config and which files it may show. */
import { isAbsolute, relative, resolve } from 'node:path';

export interface LynkLaunch { command: string; args: string[]; env?: Record<string, string>; shell: string }

/**
 * The MCP config for Claude and the terminal command, from how the app starts `lynk`. MCP clients
 * start the server without a shell, so the config names the executable, not the lynk script.
 */
/**
 * The MCP config the studio's Connect dialog copies, and the command for a terminal. `chatgpt` is the
 * same launch as three fields to fill in ChatGPT's MCP server form (it has no JSON to paste).
 */
export interface AgentConfig {
  config: Record<string, unknown>; command: string;
  chatgpt: { command: string; args: string[]; env: Record<string, string> };
}

export function agentConfigFor(l: LynkLaunch): AgentConfig {
  const args = [...l.args, 'mcp'];
  return {
    config: { mcpServers: { lynkmotion: { command: l.command, args, ...(l.env ? { env: l.env } : {}) } } },
    chatgpt: { command: l.command, args, env: { ...l.env } },
    command: l.shell,
  };
}

/** True when `file` lies inside `dir` (not the folder itself, not a sibling with a longer name). */
export function insideFolder(dir: string, file: string): boolean {
  const rel = relative(resolve(dir), resolve(file));
  return !!rel && !rel.startsWith('..') && !isAbsolute(rel);
}
