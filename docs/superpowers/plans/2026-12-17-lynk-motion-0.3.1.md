# Lynk Motion 0.3.1 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Ship 0.3.1: a connected view for Claude/ChatGPT over MCP, ChatGPT in the connect dialog, per-clip audio tools (duck under speech, even loudness, noise removal), scene cuts and beats for the agent and the timeline, a hardened assistant, a codebase sweep, the transcription default, and the version bump.

**Architecture:** `lynk mcp` writes who is connected (a presence file per process) and what it does (a per-project activity log); the studio server watches both and broadcasts them, the studio renders them in the chat panel. Audio gains are computed once in `packages/core` as per-clip envelopes that the preview (Web Audio) and the export (FFmpeg) both apply. Beats are a new TypeScript analysis step on the PCM the analysis already decodes.

**Tech Stack:** pnpm monorepo, Node 22, TypeScript, zod, vitest, React 19 + zustand, Electron 39, FFmpeg, `@modelcontextprotocol/sdk`, `@anthropic-ai/sdk`, `openai`.

**Spec:** `docs/superpowers/specs/2026-12-17-lynk-motion-0.3.1-design.md`

## Global Constraints

- Branch `claude/clever-keller-kck4h2`. Commit trailer, exactly:
  `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>` and
  `Claude-Session: https://claude.ai/code/session_018oov3XUiY4wGg8WULwB9mE`. No model names elsewhere in commits or files.
- Security, verbatim: "API keys must never reach the page, `localStorage`, logs, `project.json`, `.cache/chat.json` or error messages. Model calls run in the server process."
- No new native modules, no new ML model downloads. FFmpeg (bundled) for denoise and loudness; beats in TypeScript.
- Existing projects open unchanged: new schema fields are optional, and their defaults keep today's sound.
- UI strings in `apps/studio/src/strings/nl.ts` and `en.ts` (Dutch first; `strings.test.ts` keeps them in step). Colours and sizes only from `apps/studio/src/theme/tokens.css`.
- Casual-first: new UI is limited to the chat panel states, three inspector switches, timeline ticks, and the connect dialog tab.
- Test env for every run: `export TMPDIR=/tmp/claude-0/s/730997722864/scratchpad/mtmp LYNK_CHROMIUM_PATH=/opt/pw-browsers/chromium_headless_shell-1243/chrome-headless-shell-linux64/chrome-headless-shell`. Unit tests: `pnpm vitest run <file>`. Before a studio or desktop e2e: `(cd apps/studio && pnpm -s build)`; desktop e2e with `env -u DISPLAY`.
- Every task ends with `pnpm typecheck` clean and its package's tests green. A task that changes the schema, ops, tools or context regenerates `pnpm docs:reference` and updates `apps/cli/test/mcp-tools.snapshot.json` when a tool description changes.
- Version stays 0.3.0 until Task 18.

## Review Focus

1. An MCP process that crashed leaves its presence file behind → the app must not show "Verbonden met …" for it (Task 1: liveness test).
2. A corrupt or half-written line in `.cache/activity.jsonl` (two AI apps writing at once) → skipped, the rest still shows (Task 2).
3. Music with "Zachter bij spraak" in a project with no transcript and no analysed video → no ducking, gain stays 1, no error (Task 6).
4. "Gelijk niveau" on a clip whose media has no measured loudness (not analysed yet, or silent) → 0 dB, not NaN (Task 6).
5. "Ruis weg" when the denoised file is missing or FFmpeg fails → preview and export use the original audio and the export still succeeds (Task 9).

---

### Task 1: Who is connected (presence of MCP clients)

**Files:**
- Create: `apps/cli/src/clients.ts`, `packages/engine/src/activity.ts` (only the `AiApp` type for now; Task 2 fills it)
- Modify: `apps/cli/src/mcp.ts`, `packages/engine/src/index.ts`
- Test: `apps/cli/test/clients.test.ts`

**Interfaces:**
- Produces:
  - `export type AiApp = 'claude' | 'chatgpt' | 'other'` in `packages/engine/src/activity.ts`, exported from `@lynkmotion/engine`; `clients.ts` imports it
  - `interface ClientPresence { app: AiApp; name: string; label: string; pid: number; at: number }`
  - `classifyClient(name: string): { app: AiApp; label: string }`
  - `clientsDir(env?: NodeJS.ProcessEnv): string` → `join(userConfigDir(env), 'mcp-clients')`
  - `writePresence(dir: string, p: ClientPresence): void`, `removePresence(dir: string, pid: number): void` (never throw)
  - `readPresence(dir: string, isAlive?: (pid: number) => boolean): ClientPresence[]` — live entries only, newest `at` first, bad files skipped.

- [ ] **Step 1: Write the failing tests** in `clients.test.ts`:
  - `classifyClient('claude-ai')` → `{ app: 'claude', label: 'Claude' }`
  - `classifyClient('chatgpt')`, `classifyClient('openai-mcp')` → `{ app: 'chatgpt', label: 'ChatGPT' }` (match is case-insensitive on `openai` or `chatgpt`)
  - `classifyClient('claude-code')` → `{ app: 'other', label: 'Claude Code' }`
  - `classifyClient('Cursor\u0007' + 'x'.repeat(60))` → `app: 'other'`, label without control characters, at most 40 characters
  - `classifyClient('')` → `{ app: 'other', label: 'AI-app' }`
  - write two presences (pids 11, 12, `at` 1 and 2), `readPresence(dir, () => true)` returns pid 12 first; with `isAlive = (p) => p === 11` only pid 11 (crashed process, Review Focus 1); a file with invalid JSON is skipped; `removePresence` deletes the file.
- [ ] **Step 2: Run** `pnpm vitest run apps/cli/test/clients.test.ts` — Expected: FAIL (module not found).
- [ ] **Step 3: Implement** `clients.ts`. Known names table: `claude-ai` → Claude (app `claude`), `claude-code` → "Claude Code" (`other`); anything containing `openai`/`chatgpt` → ChatGPT. Default `isAlive` is the same `process.kill(pid, 0)` rule as `apps/cli/src/current.ts` (export and reuse it there rather than copying). Write via temp file + rename.
- [ ] **Step 4:** In `createMcpServer`, set `server.server.oninitialized` to classify `server.server.getClientVersion()?.name`, write the presence for `process.pid`, keep it on `ctx` as `ctx.client` (add `client?: { app: AiApp; label: string }` to `ToolContext` in `tools.ts`); remove it in `server.close` and in `runMcpStdio`'s shutdown. Add a test in `apps/cli/test/mcp.test.ts` that connects an in-memory client named `claude-ai` and finds its presence file in a temp `LYNK_CONFIG_DIR`, gone after close.
- [ ] **Step 5: Run** `pnpm vitest run apps/cli/test/clients.test.ts apps/cli/test/mcp.test.ts` — Expected: PASS.
- [ ] **Step 6: Commit** `git commit -m "MCP: note which AI app is connected"`

### Task 2: What the AI app does (activity log) and the server feed

**Files:**
- Create: `packages/engine/src/activity.ts`, `apps/cli/src/activity-label.ts`
- Modify: `packages/engine/src/store.ts`, `packages/engine/src/paths.ts`, `apps/cli/src/mcp.ts`, `apps/cli/src/server.ts`, `apps/studio/src/lib/api.ts`
- Test: `packages/engine/test/activity.test.ts`, `apps/cli/test/server.test.ts`, `apps/cli/test/mcp.test.ts`

**Interfaces:**
- Consumes: `AiApp`, `ClientPresence`, `readPresence`, `clientsDir` (Task 1).
- Produces:
  - `interface ActivityLabel { key: 'look' | 'ops' | 'import' | 'transcribe' | 'frame' | 'sheet' | 'export' | 'cutout' | 'create' | 'other'; media?: string; count?: number; at?: number }`
  - `interface ActivityEntry { id: string; at: number; app: AiApp; name: string; tool: string; status: 'start' | 'done' | 'error'; label: ActivityLabel }` (in `packages/engine/src/activity.ts`, exported from `@lynkmotion/engine`)
  - `appendActivity(file: string, e: ActivityEntry): void` — appends one JSON line; when the file passes 400 lines it is rewritten with the last 200.
  - `readActivity(file: string, last = 50): ActivityEntry[]` — skips unparsable lines.
  - `paths.activity` = `<dir>/.cache/activity.jsonl`; `store.recordActivity(e)`; store emits `'activity'` with the new entries when the file changes (same watcher as `progress.json`).
  - `activityLabel(tool: string, args: unknown, store?: ProjectStore): ActivityLabel` in `apps/cli/src/activity-label.ts` (media name from the project for `transcribe`/`cutout`; `count` = number of ops/files; `at` = `render_frame` time). `report_progress` writes no activity.
  - Server: `hello` gains `clients: ClientPresence[]` and `activity: ActivityEntry[]` (last 50); broadcasts `{ type: 'activity', entries }` and `{ type: 'clients', clients }` (re-read on changes in `clientsDir()`, created if missing). Typed in `apps/studio/src/lib/api.ts` `ServerEvent`.

- [ ] **Step 1: Failing tests** (`activity.test.ts`): append 3 entries and read them back in order; 401 appends leave a file whose `readActivity(f, 1000).length === 200` and whose last entry is the 401st; a line `{"broken` between two good lines → both good ones returned (Review Focus 2).
- [ ] **Step 2: Run** `pnpm vitest run packages/engine/test/activity.test.ts` — Expected: FAIL.
- [ ] **Step 3: Implement** `activity.ts`, `paths.activity`, `store.recordActivity`, the watcher emit.
- [ ] **Step 4: Failing tests** in `mcp.test.ts`: an `apply_ops` call with 3 ops through the MCP server (client name `chatgpt`) leaves a `start` and a `done` entry with `label: { key: 'ops', count: 3 }`, `app: 'chatgpt'`, same `id`; a failing call ends with `status: 'error'`. In `server.test.ts`: the hello message contains `clients` and `activity`; writing an entry from another store instance on the same folder produces a `type: 'activity'` broadcast within 2 s; writing a presence file into the temp `LYNK_CONFIG_DIR/mcp-clients` produces `type: 'clients'`.
- [ ] **Step 5: Implement** the MCP wrapper (record start before `runTool`, done/error after; no activity when the call has no project) and the server feed.
- [ ] **Step 6: Run** `pnpm vitest run packages/engine/test/activity.test.ts apps/cli/test/mcp.test.ts apps/cli/test/server.test.ts` — Expected: PASS.
- [ ] **Step 7: Commit** `git commit -m "Activity of connected AI apps, fed live to the studio"`

### Task 3: Chat panel connected view and tool-rail label

**Files:**
- Create: `apps/studio/src/lib/aiApps.ts`, `apps/studio/src/components/chat/ActivityRow.tsx`, `apps/studio/src/components/chat/ConnectedHeader.tsx`
- Modify: `apps/studio/src/lib/store.ts`, `apps/studio/src/components/chat/ChatPanel.tsx`, `apps/studio/src/components/chat/chat.css`, `apps/studio/src/App.tsx` (rail label), `apps/studio/src/strings/nl.ts`, `en.ts`
- Test: `apps/studio/test/aiApps.test.ts`, `apps/cli/test/studio.e2e.test.ts`

**Interfaces:**
- Consumes: `ActivityEntry`, `ClientPresence`, the `activity`/`clients` events (Task 2). `desktop.openAiApp` (Task 4) — until Task 4 lands, the button links to the website.
- Produces:
  - Store fields `aiApps: ClientPresence[]`, `activity: ActivityEntry[]` (last 200 kept).
  - `chatMode(hasKey: boolean, apps: ClientPresence[]): 'setup' | 'connected' | 'chat' | 'chat+connected'` (spec table, section 4).
  - `railLabel(hasKey: boolean, provider: ProviderId, apps: ClientPresence[], s: Strings): string` — key's provider, else first app's label, else `'AI'`.
  - `activityRows(entries: ActivityEntry[]): { id: string; at: number; label: ActivityLabel; app: AiApp; name: string; status: 'start' | 'done' | 'error' }[]` — one row per `id`, latest status wins.
  - `mergeTimeline(messages: ChatMessage[], rows: Row[])` — rows between messages by `at`.
  - Test ids: `chat-setup`, `chat-connect`, `chat-use-key`, `chat-connected`, `chat-open-app`, `activity-row`.

- [ ] **Step 1: Failing unit tests** (`aiApps.test.ts`) for every `chatMode` row of the spec table; `railLabel` for the three cases; `activityRows` merging start+done of one id into one `done` row; `mergeTimeline` ordering.
- [ ] **Step 2: Run** `pnpm vitest run apps/studio/test/aiApps.test.ts` — Expected: FAIL.
- [ ] **Step 3: Implement** `aiApps.ts`, the store fields and event handling.
- [ ] **Step 4: Implement** the panel states. Copy (nl / en):
  - setup: "Koppel Claude of ChatGPT" + sub "Werkt met je abonnement, zonder extra kosten." / "Connect Claude or ChatGPT", "Works with your subscription, at no extra cost."; secondary "Of vul een API-sleutel in" / "Or enter an API key".
  - connected header: "Verbonden met {naam}" / "Connected to {name}"; button "Open {naam}" / "Open {name}"; composer replacement "Typ je vraag in de {naam}-app." / "Type your question in the {name} app."
  - rows: look "Bekijkt het project", ops "{n} bewerking(en) toegepast", import "{n} bestand(en) geïmporteerd", transcribe "Transcribeert {media}", frame "Bekijkt beeld op {m:ss}", sheet "Bekijkt de beelden", export "Exporteert de video", cutout "Haalt de achtergrond weg uit {media}", create "Maakt een project", other "Werkt aan je project"; error suffix " (mislukt)". English equivalents.
  - setup's connect button opens the existing connect dialog; "API-sleutel" opens Instellingen → AI-assistent.
- [ ] **Step 5: e2e** in `apps/cli/test/studio.e2e.test.ts`: with no key, the panel shows `chat-setup`; after a presence file (app `chatgpt`) and two activity entries are written, `chat-connected` shows "Verbonden met ChatGPT", two `activity-row`s, and the rail label reads "ChatGPT". Run `(cd apps/studio && pnpm -s build) && pnpm vitest run apps/studio/test/aiApps.test.ts apps/cli/test/studio.e2e.test.ts` — Expected: PASS.
- [ ] **Step 6: Commit** `git commit -m "Chat panel: connected view with live activity"`

### Task 4: Open the AI app (desktop)

**Files:**
- Create: `apps/desktop/src/ai-apps.ts`
- Modify: `apps/desktop/src/main.ts`, `apps/desktop/src/bridge.ts`, `apps/studio/src/lib/desktop.ts`, `apps/studio/src/components/chat/ConnectedHeader.tsx`
- Test: `apps/desktop/test/bridge.test.ts`, `apps/desktop/test/shell.test.ts`

**Interfaces:**
- Produces: `openAiApp(app: 'claude' | 'chatgpt', platform: NodeJS.Platform, deps: { exec(cmd: string, args: string[]): Promise<void>; exists(p: string): boolean; openPath(p: string): Promise<string>; openExternal(url: string): Promise<void>; env: NodeJS.ProcessEnv }): Promise<'app' | 'web'>`; IPC `lynk:open-ai-app` (trusted only, argument must be `'claude' | 'chatgpt'`); bridge `openAiApp(app)`; `desktop.openAiApp` in the studio (null outside the desktop app → the header links to the website).
- Starting points (verify on Lars's machines, Task 18): macOS `open -b com.anthropic.claudefordesktop` / `open -b com.openai.chat`; Windows Claude `%LOCALAPPDATA%\AnthropicClaude\claude.exe`; Windows ChatGPT: no known path → website. Websites `https://claude.ai`, `https://chatgpt.com`.

- [ ] **Step 1: Failing tests** (`shell.test.ts`): darwin + exec succeeds → `'app'` with the bundle id; darwin + exec rejects → `openExternal('https://chatgpt.com')`, `'web'`; win32 + Claude exe exists → `openPath`; win32 ChatGPT → `'web'`. `bridge.test.ts`: the new channel is in the API list; an untrusted sender or a value other than the two apps is refused.
- [ ] **Step 2: Run** `pnpm vitest run apps/desktop/test/shell.test.ts apps/desktop/test/bridge.test.ts` — Expected: FAIL.
- [ ] **Step 3: Implement** and wire the header button.
- [ ] **Step 4: Run** the same — Expected: PASS.
- [ ] **Step 5: Commit** `git commit -m "Open the connected AI app from the chat panel"`

### Task 5: ChatGPT in the connect dialog, and wording that follows the AI app

**Files:**
- Modify: `apps/desktop/src/agent.ts`, `apps/cli/src/server.ts` (`defaultAgentConfig`), `apps/studio/src/components/ConnectDialog.tsx`, `apps/studio/src/strings/nl.ts`, `en.ts`, every component using the Claude-only strings listed in the spec (stage/WorkingScreen, Notes, Timeline note button, progress card), `docs/desktop.md`
- Test: `apps/desktop/test/bridge.test.ts` (agent config), `apps/studio/test/aiApps.test.ts`, `apps/cli/test/studio.e2e.test.ts`

**Interfaces:**
- Consumes: `aiApps`, `ClientPresence` (Tasks 1–3).
- Produces:
  - `AgentConfig` gains `chatgpt: { command: string; args: string[]; env: Record<string, string> }` (same launch data as the Claude JSON; `env` is `{}` outside the packaged app).
  - `actorName(source: string | undefined, apps: ClientPresence[], provider: ProviderId, s: Strings): string` — `'mcp'` → first app's label (or "de AI"), the assistant's source → provider name, otherwise "de AI" / "the AI".
  - Strings become functions of the name: `live(name)`, `doneAt(name, time)`, handover `title(name)`, `stopped(name, n, total)`, `footer(name)`; "Notitie voor Claude" → "Notitie voor de AI" / "Note for the AI".
- Dialog: title "AI-app koppelen" / "Connect an AI app"; tabs "Claude" and "ChatGPT" (test ids `connect-tab-claude`, `connect-tab-chatgpt`). ChatGPT steps: 1 "Open de ChatGPT-app en ga naar Instellingen → MCP-servers.", 2 "Voeg een server toe, type STDIO, en vul deze drie velden in:", three copy fields (Command; Arguments one per line; Environment `ELECTRON_RUN_AS_NODE=1`), 3 "Vraag ChatGPT om je video te bewerken." The "gekoppeld" line per tab uses `aiApps` (an entry with that tab's app).

- [ ] **Step 1: Failing tests**: `agentConfigFor` returns the `chatgpt` block with `args` ending in `'mcp'` and the packaged `ELECTRON_RUN_AS_NODE` env; `actorName` cases; e2e: the dialog's ChatGPT tab shows the three fields and "ChatGPT is gekoppeld" once a `chatgpt` presence exists.
- [ ] **Step 2: Run** `pnpm vitest run apps/desktop/test/bridge.test.ts apps/studio/test/aiApps.test.ts` — Expected: FAIL.
- [ ] **Step 3: Implement**; `docs/desktop.md` gets a "ChatGPT koppelen" section mirroring the dialog.
- [ ] **Step 4: Run** unit tests plus `(cd apps/studio && pnpm -s build) && pnpm vitest run apps/cli/test/studio.e2e.test.ts apps/studio/test/strings.test.ts` — Expected: PASS.
- [ ] **Step 5: Commit** `git commit -m "ChatGPT in the connect dialog; texts name the AI app at work"`

### Task 6: Audio gain model in core

**Files:**
- Create: `packages/core/src/audio.ts`
- Modify: `packages/core/src/schema/clips.ts`, `packages/core/src/index.ts`
- Test: `packages/core/test/audio.test.ts`, `packages/core/test/schema.test.ts`

**Interfaces:**
- Produces:
  - Clip fields on video and audio clips (in `mediaTiming`): `duckUnderSpeech: z.number().min(-30).max(0).nullable().optional()`, `normalize: z.boolean().optional()`, `denoise: z.boolean().optional()` (optional without defaults, so old projects serialise unchanged).
  - `LOUDNESS_TARGET = -14`, `DUCK_DEFAULT_DB = -12`, `DUCK_ATTACK = 0.15`, `DUCK_RELEASE = 0.4`, `SPEECH_GAP = 0.4`.
  - `normalizeGainDb(integrated: number | undefined): number` — `clamp(-14 - integrated, -12, 12)`, `0` when undefined or not finite.
  - `speechRegions(project, data: { transcripts: Record<string, Transcript>; analysis: Record<string, Analysis> }, exceptClipId: string): { start: number; end: number }[]` — timeline word spans (`timelineWords`) of every other audible clip merged when gaps < `SPEECH_GAP`; plus, for audible video clips whose media has no transcript, their non-silent ranges from `analysis`.
  - `type Breakpoints = { t: number; db: number }[]` (timeline time, ascending; db relative).
  - `duckBreakpoints(regions, db: number, range: { start: number; end: number }): Breakpoints` — 0 dB outside speech; ramps to `db` from `start - DUCK_ATTACK` to `start`, back to 0 from `end` to `end + DUCK_RELEASE`; overlapping ramps merged by taking the lower value.
  - `dbAt(bp: Breakpoints, t: number): number` (linear interpolation in dB; 0 with no points).
  - `audioEnvelopes(project, data): Map<string, { staticDb: number; duck: Breakpoints }>` — for every video/audio clip with `normalize` or `duckUnderSpeech` set.
  - `clipGain(clip, env | undefined, t: number): number` — linear gain = `volume × fades × 10^((staticDb + dbAt(duck, t)) / 20)`; the existing fade rule moves here from `apps/studio/src/preview/engine.ts` (`fadeGain`).

- [ ] **Step 1: Failing tests**: `normalizeGainDb(-20) === 6`, `(-30) === 12`, `(-5) === -9`, `(undefined) === 0`, `(-Infinity) === 0` (Review Focus 4); `duckBreakpoints([{start:2,end:3}], -12, {start:0,end:10})` gives `dbAt` 0 at 1.8, −6 at 1.925, −12 at 2.5, −6 at 3.2, 0 at 3.5; two regions 0.3 s apart merge (`speechRegions`); a project without transcripts or analysed video → `speechRegions` is `[]` and `dbAt` 0 everywhere (Review Focus 3); `clipGain` with volume 2 and no envelope returns 2 (no cap); schema: a 0.3.0 project fixture parses and re-serialises byte-identical.
- [ ] **Step 2: Run** `pnpm vitest run packages/core/test/audio.test.ts packages/core/test/schema.test.ts` — Expected: FAIL.
- [ ] **Step 3: Implement** `audio.ts` and the schema fields.
- [ ] **Step 4: Run** the same plus `pnpm docs:reference` — Expected: PASS, reference updated.
- [ ] **Step 5: Commit** `git commit -m "Core: per-clip audio envelopes (duck under speech, even loudness)"`

### Task 7: Preview plays the envelopes (Web Audio), fixing the 100% cap

**Files:**
- Modify: `apps/studio/src/preview/engine.ts`, `apps/studio/src/lib/store.ts` (memoised envelopes)
- Test: `apps/studio/test/stage.test.ts` or a new `apps/studio/test/previewGain.test.ts`, `apps/cli/test/studio.e2e.test.ts`

**Interfaces:**
- Consumes: `audioEnvelopes`, `clipGain` (Task 6).
- Produces: engine method `setAudioData(envelopes: Map<string, …>)`; each media element routed `MediaElementAudioSourceNode → GainNode → destination` once, created lazily on first play (one shared `AudioContext`, resumed on the play gesture); `gain.value = clipGain(...)` per render; `el.volume` stays 1.

- [ ] **Step 1: Failing test**: a pure helper `slotGains(project, envelopes, t)` (extracted from `audible`) returns 2 for a clip with volume 2 and −12 dB-equivalent (≈0.251) inside a speech region for a ducked clip; e2e: a clip with volume 2 plays with `gain.value === 2` (read through a test hook on the engine).
- [ ] **Step 2: Run** `pnpm vitest run apps/studio/test/previewGain.test.ts` — Expected: FAIL.
- [ ] **Step 3: Implement**; envelopes are recomputed when project, transcripts or analysis change.
- [ ] **Step 4: Run** unit test plus `(cd apps/studio && pnpm -s build) && pnpm vitest run apps/cli/test/studio.e2e.test.ts` — Expected: PASS.
- [ ] **Step 5: Commit** `git commit -m "Preview: Web Audio gains, so ducking, levelling and volumes above 100% play as exported"`

### Task 8: Export applies the same gains

**Files:**
- Modify: `packages/engine/src/export/audio.ts`, `packages/engine/src/export/index.ts` (pass transcripts and analysis)
- Test: `packages/engine/test/export.test.ts`

**Interfaces:**
- Consumes: `audioEnvelopes`, `Breakpoints`, `dbAt` (Task 6).
- Produces: `volumeExpr(staticDb: number, bp: Breakpoints, clipStart: number): string` — an FFmpeg `volume=...:eval=frame` expression in the clip's local time (`t`), piecewise linear in dB; for more than 200 breakpoints split into segments with `asendcmd` or chained `volume` filters with `enable` (builder's choice), `''` when no gain. The master `loudnorm` stays unchanged.

- [ ] **Step 1: Failing tests** (through FFmpeg, not by parsing the expression): `mixAudio` of a 6 s 1 kHz sine music clip with `duckUnderSpeech: -12` and a speech region at 2–3 s (a second clip with a transcript), RMS per 100 ms measured with `astats` on the mixed WAV, is within 0.5 dB of `dbAt` at 1.0, 2.5 and 4.0 s; a `normalize: true` clip of a −20 LUFS tone mixes 6 dB (±0.5) above the same clip without it.
- [ ] **Step 2: Run** `pnpm vitest run packages/engine/test/export.test.ts -t "gains"` — Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** `pnpm vitest run packages/engine/test/export.test.ts` — Expected: PASS.
- [ ] **Step 5: Commit** `git commit -m "Export: ducking and levelling from the same envelopes as the preview"`

### Task 9: Noise removal ("Ruis weg")

**Files:**
- Create: `packages/engine/src/denoise.ts`
- Modify: `packages/engine/src/paths.ts`, `packages/engine/src/store.ts`, `packages/engine/src/export/audio.ts`, `apps/studio/src/preview/engine.ts`, `apps/cli/src/server.ts` (`denoise` status in state and events)
- Test: `packages/engine/test/denoise.test.ts`, `packages/engine/test/export.test.ts`

**Interfaces:**
- Produces:
  - `paths.denoised(id)` = `<dir>/.cache/denoised/<id>.m4a`.
  - `denoiseAudio(src: string, out: string, signal?: AbortSignal): Promise<void>` — FFmpeg `-vn -af afftdn=nf=-25 -c:a aac -b:a 192k`, written to a temp file and renamed.
  - `store.ensureDenoised(mediaId): Promise<boolean>` — starts once per media, emits `'denoise'` `{ mediaId, status: 'running' | 'done' | 'error' }`; triggered when an op sets `denoise: true` and when a project opens with such clips. `store.denoised: Set<string>` of ready media.
  - Export: a clip with `denoise` reads `paths.denoised(id)` when it exists, else the source with a warning in the export result (Review Focus 5).
  - Preview: a video clip with `denoise` and a ready file mutes its video element's audio and plays an audio slot from `/cache/denoised/<id>.m4a` at the same source time.
- [ ] **Step 1: Failing tests**: on a fixture of a tone plus white noise, `denoiseAudio` output has a noise floor (RMS in a tone-free band, or the whole file minus the tone via `astats`) at least 6 dB lower; `ensureDenoised` emits running then done and the file exists; export of a denoise clip whose file is missing and whose FFmpeg fails (stub) succeeds with a warning.
- [ ] **Step 2: Run** `pnpm vitest run packages/engine/test/denoise.test.ts` — Expected: FAIL.
- [ ] **Step 3: Implement**, including the preview slot.
- [ ] **Step 4: Run** `pnpm vitest run packages/engine/test/denoise.test.ts packages/engine/test/export.test.ts` — Expected: PASS.
- [ ] **Step 5: Commit** `git commit -m "Noise removal: a cleaned audio file used by preview and export"`

### Task 10: Inspector switches

**Files:**
- Modify: `apps/studio/src/components/Inspector.tsx`, `apps/studio/src/strings/nl.ts`, `en.ts`
- Test: `apps/cli/test/studio.e2e.test.ts`

- [ ] **Step 1:** In the audio section (after fade out), three switches (test ids `insp-duck`, `insp-normalize`, `insp-denoise`), each a `clip.update`:
  - "Zachter bij spraak" — sub "Zakt weg als iemand praat." — on: `duckUnderSpeech: -12`, off: `null`.
  - "Gelijk niveau" — sub "Even hard als je andere clips." — `normalize`.
  - "Ruis weg" — sub "Haalt geruis en brom weg." — `denoise`; while running: "Ruis wordt verwijderd…".
  English: "Lower under speech" / "Dips when someone talks."; "Even level" / "As loud as your other clips."; "Remove noise" / "Removes hiss and hum." / "Removing noise…".
- [ ] **Step 2: Failing e2e**: toggling each switch writes the field to `project.json` and undo restores it.
- [ ] **Step 3: Run** `(cd apps/studio && pnpm -s build) && pnpm vitest run apps/cli/test/studio.e2e.test.ts -t "audio switches"` — Expected: FAIL, then implement, then PASS.
- [ ] **Step 4: Commit** `git commit -m "Inspector: Zachter bij spraak, Gelijk niveau, Ruis weg"`

### Task 11: Beat detection

**Files:**
- Create: `packages/engine/src/beats.ts`
- Modify: `packages/core/src/schema/project.ts` (`AnalysisSchema`), `packages/engine/src/analysis.ts`, `packages/engine/src/store.ts`
- Test: `packages/engine/test/beats.test.ts`, `packages/engine/test/analysis.test.ts`

**Interfaces:**
- Produces:
  - `AnalysisSchema` gains `beats: z.array(z.number()).optional()` and `bpm: z.number().optional()` (optional: old analyses stay valid).
  - `detectBeats(pcm: Int16Array, sampleRate: number): { bpm: number; beats: number[] } | null` — onset strength (spectral flux or energy flux on ~23 ms hops), tempo by autocorrelation over 60–200 BPM, beats by dynamic programming (Ellis 2007); `null` for audio under 4 s or without a clear pulse.
  - `audioPass` runs it on the decoded 8 kHz PCM for `asset.kind === 'audio'`; `store` backfills analyses of audio media without `beats` once, in the background, when a project opens (emits `'analysis'` done as today).
- [ ] **Step 1: Failing tests** with synthetic click tracks (8 kHz, 20 s, 5 ms clicks plus −30 dB noise) at 90, 120 and 128 BPM: `bpm` within 2 of the truth, ≥ 90% of true beats matched within 30 ms, no beats before 0 or after the end; 10 s of white noise only → `null`; an audio import's analysis contains `beats`, a video's does not.
- [ ] **Step 2: Run** `pnpm vitest run packages/engine/test/beats.test.ts` — Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** `pnpm vitest run packages/engine/test/beats.test.ts packages/engine/test/analysis.test.ts packages/engine/test/store.test.ts` — Expected: PASS.
- [ ] **Step 5: Commit** `git commit -m "Beat detection for music"`

### Task 12: Scenes and beats in the agent context, ticks on the timeline

**Files:**
- Modify: `packages/core/src/context.ts`, `apps/studio/src/components/Timeline.tsx`, its CSS, `apps/cli/src/tools.ts` (WORKFLOW line), agent playbook in `docs/`
- Test: `packages/core/test/context.test.ts`, `apps/studio/test/` (tick helper)

**Interfaces:**
- Produces:
  - `clipMarks(clip, analysis, kind: 'scenes' | 'beats'): number[]` in `packages/core/src/context.ts` (exported) — source times inside the clip's source range mapped to timeline time (`clip.start + (s - clip.in) / clip.speed`).
  - Context lines under each clip in "## Tracks": `  - scene cuts: 1.20, 4.85, … (and 3 more)` (max 20) for video clips; `  - beats (120 bpm): 0.50, 1.00, … (and 40 more)` (max 64) for audio clips; also a line per clip with `duck −12 dB · even level · noise removal` when set.
  - `visibleTicks(times: number[], pxPerSecond: number, minPx = 4): number[]` — returns [] when ticks would be closer than `minPx`.
  - One WORKFLOW sentence: "Use scene cuts and beats from the context to place cuts on natural moments; music clips can dip under speech with clip.update { duckUnderSpeech: -12 }."
- [ ] **Step 1: Failing tests**: context for a clip with `in: 2, speed: 2, start: 10` and scenes at source 4 and 8 lists `11.00, 13.00`; 25 scenes → 20 listed and "(and 5 more)"; beats line with bpm; `visibleTicks([0, 0.1], 20)` → `[]`, `([0, 0.5], 20)` → both.
- [ ] **Step 2: Run** `pnpm vitest run packages/core/test/context.test.ts apps/studio/test/ticks.test.ts` — Expected: FAIL.
- [ ] **Step 3: Implement**, ticks drawn as 1 px lines in a token colour at low opacity at the clip's top edge; regenerate the snapshot if the WORKFLOW text is part of a tool description and `pnpm docs:reference`.
- [ ] **Step 4: Run** the same plus `pnpm vitest run apps/cli/test/mcp.test.ts apps/cli/test/docs.test.ts` — Expected: PASS.
- [ ] **Step 5: Commit** `git commit -m "Scene cuts and beats for the agent and on the timeline"`

### Task 13: Assistant hardening

**Files:**
- Create: `apps/cli/src/assistant/redact.ts`
- Modify: `apps/cli/src/assistant/keys.ts`, `anthropic.ts`, `openai.ts`, `loop.ts`, `chat-store.ts`, `apps/studio/src/lib/assistant.ts`, `apps/studio/src/components/chat/Message.tsx`, strings, `docs/desktop.md`
- Test: `apps/cli/test/assistant-providers.test.ts`, `apps/cli/test/assistant-loop.test.ts`, `apps/studio/test/assistant.test.ts`

**Interfaces:**
- Produces:
  - `KEY_STATUSES` gains `'blocked'` (studio list in step); `passing('blocked') === true`; `claudeError`/`chatgptError` return `'blocked'` for `PermissionDeniedError` / status 403 / `permission_error` (authentication stays `'invalid'`).
  - `ChatErrorCode` gains `'stuck'`; `STUCK_REPEATS = 3`; the loop stops when the same tool name with the same canonical JSON input (keys sorted) fails 3 times in a row.
  - `redact(text: string, key: string | undefined): string` — replaces the key, `/sk-[A-Za-z0-9_-]{8,}/g`, `/Bearer\s+\S+/gi`, and any `[A-Za-z0-9+/=_-]{32,}` run with `•••`; truncates to 300 characters.
  - `ProviderError` gains optional `details?: { status?: number; type?: string; message: string }`, filled (redacted) only for code `'failed'`; the chat event of a failed reply carries `details`; `chat-store` never writes it.
  - Copy: blocked "De aanbieder weigert dit verzoek, bijvoorbeeld door een VPN of een land waar de dienst niet beschikbaar is. Je sleutel is bewaard."; stuck "De AI bleef dezelfde stap proberen zonder resultaat en is gestopt."; details toggle "Details" / "Details". English equivalents.
- [ ] **Step 1: Failing tests**: a fake 403 from each provider → `'blocked'`, key kept, key status not stored; a model that calls `apply_ops` with the same failing input 3 times → reply ends with `'stuck'` after exactly 3 tool runs; a 400 whose message contains the key and `sk-ant-abc12345678` → page event `details.message` contains neither, `.cache/chat.json` has no `details`, server log output contains neither (capture `console`).
- [ ] **Step 2: Run** `pnpm vitest run apps/cli/test/assistant-providers.test.ts apps/cli/test/assistant-loop.test.ts` — Expected: FAIL.
- [ ] **Step 3: Implement**; `docs/desktop.md` gets the safety-filter note from the spec.
- [ ] **Step 4: Run** the same plus `apps/studio/test/assistant.test.ts apps/studio/test/chat.test.ts apps/desktop/test/keys.test.ts` — Expected: PASS.
- [ ] **Step 5: Commit** `git commit -m "Assistant: blocked requests, a stop for repeated failures, redacted error details"`

### Task 14: Codebase sweep — findings

**Files:**
- Create: `.superpowers/sdd/<plan>/sweep-findings.md` (workspace, not committed)

- [ ] **Step 1:** Dispatch five read-only reviewers in parallel (areas: `packages/core`; `packages/engine` + `packages/renderer`; `apps/cli`; `apps/studio`; `apps/desktop` + workflows). Each reports bugs, slowness and security gaps with file:line and a concrete failure scenario, at most 15 findings, excluding the work of Tasks 1–13 already in the branch.
- [ ] **Step 2:** Verify each finding by reading the code (and a quick reproduction where cheap). Record verdict per finding: confirmed / not a bug, and whether it changes behaviour a person would notice.
- [ ] **Step 3:** Send Lars, in Dutch, the confirmed findings that change noticeable behaviour, with a recommendation each; continue with the others without waiting.

### Task 15: Codebase sweep — fixes

- [ ] For each confirmed finding (Lars's answers applied): a test that fails first, the fix, the package's tests green, one commit per finding or per small group in one file: `git commit -m "Fix: <one line>"`. Findings Lars declines are recorded in the workspace ledger.

### Task 16: Transcription default and language (waits for Lars's test)

**Files:**
- Modify: `packages/engine/src/providers/whisper-local.ts`, `apps/desktop/src/settings.ts`, `apps/desktop/src/main.ts`, `apps/desktop/src/paths.ts` (env for the server and MCP), `apps/cli/src/tools.ts`, `apps/cli/src/assistant` (default language), `apps/studio/src/components/SettingsDialog.tsx`, strings, docs
- Test: `packages/engine/test/providers.test.ts`, `apps/desktop/test/bridge.test.ts`, `apps/desktop/test/paths.test.ts`

- [ ] **Step 0:** Lars's test result decides the model: `large-v3-turbo` or `large-v3-turbo-q5_0` (`DEFAULT_WHISPER_MODEL`), and the default language. Do not start before his answer.
- [ ] **Step 1: Failing tests**: with no `LYNK_WHISPER_MODEL`, the whisper args use `DEFAULT_WHISPER_MODEL` (English-only `base.en` special case removed or kept per Lars); setting `transcriptionLanguage: 'nl'` makes the desktop export `LYNK_TRANSCRIBE_LANGUAGE=nl` to the server and to the `lynk mcp` launch (`agentConfigFor` env), and `transcribe` without a language uses it; `'auto'` passes `-l auto`.
- [ ] **Step 2–4:** Implement the setting (Instellingen → Algemeen: "Taal van gesproken tekst": Automatisch / Nederlands / Engels; en: "Spoken language": Automatic / Dutch / English), run `pnpm vitest run packages/engine/test/providers.test.ts apps/desktop/test/bridge.test.ts apps/desktop/test/paths.test.ts` — Expected: PASS.
- [ ] **Step 5: Commit** `git commit -m "Transcription: better default model and a language setting"`

### Task 17: Docs

**Files:** `docs/desktop.md`, the agent playbook in `docs/`, `AGENTS.md` where it lists clip fields, `docs/screenshots/VERSCHILLEN.md` (Dutch), `docs/reference` (regenerated)

- [ ] **Step 1:** Document the connected view, ChatGPT koppelen (if not done in Task 5), the three audio switches, scene cuts and beats in the context, the new error messages. `pnpm vitest run apps/cli/test/docs.test.ts` — Expected: PASS.
- [ ] **Step 2: Commit** `git commit -m "Docs for 0.3.1"`

### Task 18: Version 0.3.1, full verification, test build for Lars

- [ ] **Step 1:** Set `0.3.1` in every `package.json` that has `0.3.0` (root, `packages/*`, `apps/*`), `apps/cli/src/version.ts`, and `apps/desktop/test/shell.test.ts` where it pins the version.
- [ ] **Step 2:** Full local run: `pnpm typecheck && LYNK_TEST_GROUP=parallel pnpm vitest run && LYNK_TEST_GROUP=serial env -u DISPLAY pnpm vitest run` (after `(cd apps/studio && pnpm -s build)`) — Expected: all green except the known flaky "playback with 200 cuts" / "five dropped files" (re-run once).
- [ ] **Step 3: Commit** `git commit -m "Lynk Motion 0.3.1"`, push, dispatch CI (`gh api -X POST repos/studiolynknl/lynkmotion/actions/workflows/ci.yml/dispatches -f ref=claude/clever-keller-kck4h2`) and the release build (`release.yml`, same ref). Expected: both green.
- [ ] **Step 4:** Ask Lars to test the build: the client names his Claude and ChatGPT apps send (`mcp-clients/*.json`), the Open buttons, the ChatGPT tab on Windows (hide it on Windows if the app cannot add STDIO servers), Compatibele weergave, and the audio switches. Fix what he finds, each with a test.
- [ ] **Step 5:** Release only when Tasks 14–16 are all decided and built (spec section 9). Lars publishes v0.3.1 on GitHub Releases; the pull request to main comes first, when Lars asks for it.
