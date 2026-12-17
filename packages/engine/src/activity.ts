import { appendFileSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';

/** Which AI app drives Lynk Motion over MCP: Claude and ChatGPT get their own look, anything else is 'other'. */
export type AiApp = 'claude' | 'chatgpt' | 'other';

/** What a call was about, as data the studio turns into a sentence in the person's language. */
export interface ActivityLabel {
  key: 'look' | 'ops' | 'import' | 'transcribe' | 'frame' | 'sheet' | 'export' | 'cutout' | 'create' | 'other';
  /** The media's name (transcribe, cutout). */
  media?: string;
  /** The number of ops or files. */
  count?: number;
  /** The time of a rendered frame, in seconds. */
  at?: number;
}

/** One line of .cache/activity.jsonl. A call writes a 'start' line and a 'done' or 'error' line with the same id. */
export interface ActivityEntry {
  id: string;
  at: number;
  app: AiApp;
  name: string;
  tool: string;
  status: 'start' | 'done' | 'error';
  label: ActivityLabel;
}

/** The file is rewritten with its last KEEP_LINES lines once it holds more than MAX_LINES. */
const MAX_LINES = 400;
const KEEP_LINES = 200;

function parseLines(text: string): ActivityEntry[] {
  const out: ActivityEntry[] = [];
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    try {
      const v = JSON.parse(line) as Partial<ActivityEntry>;
      // two AI apps may write at once: a torn or foreign line is skipped, the rest still shows
      if (v && typeof v.id === 'string' && typeof v.at === 'number' && typeof v.tool === 'string' && v.label && typeof v.label === 'object') out.push(v as ActivityEntry);
    } catch {
      // skip
    }
  }
  return out;
}

/** Add one line. Never throws: an unwritable log only means the studio shows less. */
export function appendActivity(file: string, e: ActivityEntry): void {
  try {
    mkdirSync(dirname(file), { recursive: true });
    appendFileSync(file, `${JSON.stringify(e)}\n`);
    const lines = readFileSync(file, 'utf8').split('\n').filter((l) => l.trim());
    if (lines.length > MAX_LINES) {
      const tmp = `${file}.${process.pid}.tmp`;
      writeFileSync(tmp, `${lines.slice(-KEEP_LINES).join('\n')}\n`);
      renameSync(tmp, file);
    }
  } catch {
    // see above
  }
}

/** The last `last` entries, oldest first. A missing file is no entries. */
export function readActivity(file: string, last = 50): ActivityEntry[] {
  let text: string;
  try {
    text = readFileSync(file, 'utf8');
  } catch {
    return [];
  }
  return parseLines(text).slice(-last);
}
