import { win32 } from 'node:path';

export type AiAppId = 'claude' | 'chatgpt';

/** The IPC guard: only a trusted sender, and only one of the two apps; anything else is refused (null). */
export function aiAppRequest(trusted: boolean, arg: unknown): AiAppId | null {
  return trusted && (arg === 'claude' || arg === 'chatgpt') ? arg : null;
}

/** What the platform logic needs from the outside, so it runs in tests without Electron or a real Mac. */
export interface OpenDeps {
  exec(cmd: string, args: string[]): Promise<void>;
  exists(path: string): boolean;
  /** Electron's `shell.openPath`: resolves to an error string, empty when it worked. */
  openPath(path: string): Promise<string>;
  openExternal(url: string): Promise<void>;
  env: NodeJS.ProcessEnv;
}

const WEBSITE: Record<AiAppId, string> = { claude: 'https://claude.ai', chatgpt: 'https://chatgpt.com' };
const MAC_BUNDLE: Record<AiAppId, string> = { claude: 'com.anthropic.claudefordesktop', chatgpt: 'com.openai.chat' };

/** Where the installed app lives on Windows; ChatGPT has no known path, so it opens its website. */
function windowsExe(app: AiAppId, env: NodeJS.ProcessEnv): string | null {
  return app === 'claude' && env.LOCALAPPDATA ? win32.join(env.LOCALAPPDATA, 'AnthropicClaude', 'claude.exe') : null;
}

/**
 * "Open Claude/ChatGPT" in the chat panel: the installed app when we can find and start it, else the AI's
 * website in her browser. Never throws for a missing app; 'app' or 'web' says which one opened.
 */
export async function openAiApp(app: AiAppId, platform: NodeJS.Platform, deps: OpenDeps): Promise<'app' | 'web'> {
  try {
    if (platform === 'darwin') {
      await deps.exec('open', ['-b', MAC_BUNDLE[app]]);
      return 'app';
    }
    if (platform === 'win32') {
      const exe = windowsExe(app, deps.env);
      if (exe && deps.exists(exe) && (await deps.openPath(exe)) === '') return 'app';
    }
  } catch {
    // not installed or would not start: the website below
  }
  await deps.openExternal(WEBSITE[app]);
  return 'web';
}
