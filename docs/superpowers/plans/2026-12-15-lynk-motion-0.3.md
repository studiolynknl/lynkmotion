# Lynk Motion 0.3: round 2 on main, a faster app, and the AI chat (round 3)

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Bring the approved brand and interface (round 2, branch `lynk-motion-brand-ui`) onto `main`, make the app fast on a Mac, remove dead code and inconsistencies, then build round 3: the AI chat inside the app, the new first screen, Settings with an AI tab, nine export platforms, and a universal macOS build.

**Architecture:**
- Round 2 arrives as one merge of `lynk-motion-brand-ui` into a branch cut from `main`. The merge keeps its 47 commits. The 5 conflicts are resolved by PR 6's rule: keep `main`'s packaging and build changes, and take the window, icon, start screen and IPC changes from round 2.
- The speed work runs on the merged code, so Viewer, Timeline and the store are changed once.
- The round 3 assistant runs in the studio server. That server is no longer in Electron's main process; it moves to a utility process.
- The assistant uses one tool table that the MCP server shares. It reports through the existing progress channel and edits with the source `assistant`, so `deriveStage` and the handover keep working unchanged.

**Tech Stack:** React 19 + Vite, zustand, TypeScript, zod, Node 22, MCP SDK, Electron 39 (`utilityProcess`, `safeStorage`), `@anthropic-ai/sdk`, `openai`, vitest, Playwright, FFmpeg 9.1, whisper.cpp 1.9.0, electron-builder 26.

**Specs:**
- `docs/superpowers/specs/2026-12-14-lynk-motion-brand-ui-design.md` (round 2)
- `docs/superpowers/specs/2026-12-15-lynk-motion-round-3-ai-in-app-design.md` (round 3)
- PR 6 ([studiolynknl/lynkmotion#6](https://github.com/studiolynknl/lynkmotion/pull/6)): the porting rules and the deferred items
- Designs: `docs/design/round-3/*.png`; the design system is in `design/lynk-motion/`

**Speed findings** that Tasks 2 to 7 fix were measured on Linux x64 with 4 vCPUs:
- An edit takes 124–156 ms with a 1,500-word transcript, and about 1.9 s with three 6,000-word transcripts (`undo.json` reaches 130 MB).
- Playback runs at 23–35 fps after 200 cuts.
- Face detection takes 21 s per minute of footage, and the proxy waits for it.
- Import decodes each source 3 times for video and 3 times for audio.
- A 20 s export takes 63 s.
- On Apple Silicon, the x64 build runs under Rosetta.

## Decisions by Lars (15 Dec 2026, in this session)

| Question | Decision |
| --- | --- |
| Mac build | **One universal build** (Apple silicon and Intel in one download). |
| "Ongedaan maken" on an AI reply after she edited later | **Only while that reply is the latest change.** Afterwards the button is disabled, with "Je hebt daarna nog iets veranderd". The top bar undo still works step by step. |
| Face detection | **In the background after the import.** Proxy, filmstrip and waveform come first; faces are found on the GPU, at fewer frames per second. Agents see the same context once it is done. |
| Assistant's tools | **All MCP tools, export included.** |
| API key in browser mode | **A file in the user config folder**, readable only by the user: `userConfigDir()/keys.json`, mode 0600. |
| Export encoder | **x264 `medium` by default, and the Mac's hardware encoder (`h264_videotoolbox`) on macOS.** |
| PR 6's deferred items | **Only those on the round 3 path or that cost speed.** Listed in Task 10 and Task 7. |
| External AI app (MCP) working | **The round 2 progress card next to the video.** The chat is only for the in-app AI. |

## Calls made by Claude (Lars can change them)

- Merge rather than cherry-pick. The merge keeps the reference commits as they are and has 5 conflicts.
- Version 0.3.0 for every package.
- Default models:
  - Claude: `claude-opus-5-5` with adaptive thinking at effort `medium`, and server-side refusal fallback (`fallbacks: "default"`).
  - ChatGPT: the model OpenAI's model page recommends for tool use on the day of the build, through the Responses API.
  - Both are constants in `apps/cli/src/assistant/models.ts`.
- Limits: at most 30 tool rounds per reply. After that the assistant stops and says so; she can ask it to go on. `max_tokens` 16000 per request.
- Images: `render_frame` and `render_contact_sheet` results go to the model as images at most 540 px wide.
- Conversation: one per project, in `.cache/chat.json`.
- Stop while a tool runs: the loop ends after the running tool returns. A running export started by the assistant is cancelled.
- J/K/L shuttle is finished rather than removed, because round 2 section 7 asks for it.
- Two PRs from the same branch, one after the other:
  - PR A: Tasks 1–8, round 2 and the speed work.
  - PR B: Tasks 9–17, round 3 and the universal build.

## Global Constraints

- Every Global Constraint of the round 2 plan (`docs/superpowers/plans/2026-12-14-lynk-motion-brand-ui-implementation.md`) still holds:
  - tokens only;
  - lime only for the primary action, progress, selection and the logo;
  - no monospace, and tabular numbers;
  - Inter, plus Bricolage Grotesque only for the wordmark;
  - Dutch and English for every string;
  - WCAG 2.2 AA, 32/36/40/44 px targets, and focus rings;
  - reduced motion means fades of at most 300 ms;
  - `text-dim-glass` on glass;
  - no em dashes;
  - everything works in a plain browser.
- Round 3 section 5:
  - In the editor, Exporteren stays the primary action, so the chat's send button is white.
  - The chat shows the provider's name ("Claude" or "ChatGPT") as the speaker.
- API keys never reach the page, `localStorage`, logs, `project.json`, `.cache/chat.json` or an error message. Model calls run in the server process.
- Assistant edits carry `source: 'assistant'`. Studio edits carry `source: 'studio'`. `/api/ops` without a `source` is refused rather than defaulting to `studio`.
- Keep `main`'s packaging, signing, release workflow and pinned-source tool builds. Tools are still built from source in CI; no downloaded prebuilt FFmpeg.
- No new prompt or dialog on a hot path: speed fixes change no behaviour she can see except speed. One exception is agreed above: faces arrive after the proxy.
- Every speed fix is measured before and after with the same script. The numbers go in the commit message.

## Review Focus

- **The assistant is working when an MCP agent or she edits the same project.** The reply's undo button turns disabled with its explanation. A later undo never removes someone else's edit.
- **The key is revoked, the network drops, or the credit runs out in the middle of a reply.** The edits made so far stay. The chat shows the plain-language error for that case. The composer becomes usable again, and the progress card ends as stopped, not as done.
- **She closes the project or the app while the assistant works.** The loop is aborted, `.cache/chat.json` keeps the conversation with a "gestopt" note, and the next open lands in the editor, not in a stale "Claude is bezig".
- **A project with long transcripts (3 × 6,000 words).**
  - An edit, an undo and a redo each take under 50 ms on the CI box.
  - The context sent to the model stays under 60k tokens: transcripts are summarised by `get_context` and fetched on request.
- **The universal app on Apple silicon** uses the arm64 FFmpeg, whisper and Chromium, and under Rosetta the x64 ones. A missing slice fails with a message that names the file.

---

## Phase 1: round 2 on main

### Task 1: Merge `lynk-motion-brand-ui`

**Files:** the conflicts are in `apps/cli/src/mcp.ts`, `apps/desktop/src/main.ts`, `apps/desktop/src/updates.ts`, `apps/desktop/test/shell.test.ts` and `docs/desktop.md`.

- [ ] **Step 1:** `git merge --no-ff origin/lynk-motion-brand-ui`.
- [ ] **Step 2: Resolve the conflicts.**
  - `mcp.ts`: keep `version: VERSION` from main and round 2's `report_progress` and current-project code. Round 2's silent current-project default is replaced in Task 11; the merge keeps it.
  - `main.ts`:
    - From main: `platformMenu`, `lynkCommand` and `autoUpdates()`.
    - From round 2: the hidden title bar, the start screen, `settings.json` prefs and the new IPC.
    - The macOS `trafficLightPosition` from round 2 Task 7 stays.
  - `updates.ts`: keep main's `autoInstall` (announce-only on unsigned Macs) together with round 2's "auto-update off" setting. Off means no check at all; on means main's behaviour.
  - `shell.test.ts`: keep the tests from both sides.
  - `docs/desktop.md`: main's macOS sections, plus round 2's dialog names ("Claude koppelen").
- [ ] **Step 3: Run:**
  - `pnpm install`
  - `pnpm build`
  - `pnpm typecheck`
  - `node scripts/tokens-to-css.mjs --check`
  - `LYNK_CHROMIUM_PATH=<chrome> pnpm test`

  Expected: everything passes except PR 6's known sandbox 404 test, if the sandbox network still causes it. Name the URL if it fails.
- [ ] **Step 4:** Commit the merge with the resolutions described in its message.

## Phase 2: speed and cleanup

### Task 2: Edits do not copy the whole history

**Files:** `packages/engine/src/store.ts`; test `packages/engine/test/store.test.ts`, plus the bench in `packages/engine/test/bench/edit.bench.ts` (vitest bench, not in `pnpm test`).

**Interfaces:**
- `Snapshot` becomes `{ project: Project; transcripts: Record<string, Transcript | null> }`. It holds only the transcripts the op batch changed, with `null` for a transcript that did not exist.
- The history is in memory. `undo.json` is written in the background, at most once per second, and flushed on `close()`.
- It is re-read only when its mtime and size differ from what this process last wrote, so cross-process undo keeps working.
- The file watcher skips the project's own writes, using `lastWrittenRevision`, which today is written but never read.

- [ ] **Step 1: Failing tests:**
  - `it('an edit with three 6,000-word transcripts takes under 50 ms')`, timed over 20 edits.
  - `it('undo restores a changed transcript and leaves the others untouched')`.
  - `it('undo works in a second process after the first wrote')`. This one already exists and must stay green.
  - `it('ignores its own write in the watcher')`.
- [ ] **Step 2:** Run them; the timing test fails, at about 1.9 s.
- [ ] **Step 3: Implement.** Snapshot the project with `structuredClone`; it is small. Keep a transcript only when it is in `changedTranscripts`.
- [ ] **Step 4:** Run the engine tests and the CLI tests.
- [ ] **Step 5:** Commit, with the before and after timings.

### Task 3: The studio server leaves Electron's main process

**Files:**
- Create `apps/desktop/src/server-process.ts`, the utility process entry.
- Modify `apps/desktop/src/main.ts` and `apps/desktop/scripts/stage.mjs` (bundle the entry).
- Tests: `apps/desktop/test/shell.test.ts` and `apps/desktop/test/app.e2e.test.ts`.

**Interfaces:**
- `startServerProcess(dir): Promise<{ url: string; name: string; stop(): Promise<void>; send(msg: ToServer): void; on(ev: 'message', fn: (m: FromServer) => void) }>`.
- Messages:
  - `ToServer = { type: 'keys'; keys: { claude?: string; chatgpt?: string } } | { type: 'stop' }`.
  - `FromServer = { type: 'ready'; url; name } | { type: 'error'; message }`.
- The tool variables (`LYNK_FFMPEG` and the others) are passed in the fork's `env`.

- [ ] **Step 1: Failing tests:**
  - shell: `it('opens a project in a utility process, not in the main process')`.
  - e2e: `it('the window stays responsive while a 60 s clip imports')`: the main process event-loop delay stays under 50 ms, measured with `monitorEventLoopDelay` through a test-only IPC that exists only when `LYNK_DESKTOP_TEST=1`.
- [ ] **Step 2:** Run; expected to fail.
- [ ] **Step 3: Implement.**
  - `stopServer` sends `stop` and waits for the exit, with a 5 s cap and then a kill.
  - `win.setTitle` uses `name` from `ready`.
- [ ] **Step 4:** Run the desktop tests and the existing app e2e (open, recent, connect dialog, settings).
- [ ] **Step 5:** Commit.

### Task 4: Smooth playback

**Files:**
- `apps/studio/src/lib/store.ts`
- `apps/studio/src/lib/playhead.ts` (new)
- `apps/studio/src/components/Viewer.tsx`, `Timeline.tsx`, `TranscriptPanel.tsx`, `Inspector.tsx`, `CaptionWords`
- `apps/studio/src/preview/engine.ts`
- Test: `apps/cli/test/studio.e2e.test.ts`

**Interfaces:**
- `playhead` is a tiny store outside zustand:
  - `get(): number`
  - `set(t: number)`
  - `subscribe(fn, { hz?: number })`: `hz` throttles the calls; there is no throttle by default.
- The rAF loop writes `playhead`, and the playhead line moves by a direct style write.
- `useStudio.time` changes only on pause, seek and scrub. While playing, the transcript highlight subscribes at 10 Hz.
- `ClipView` and the caption word spans are memoized.
- The preview keeps one media element per media file plus one pre-rolled element for the next clip, instead of one per clip.

- [ ] **Step 1: Failing e2e tests:**
  - `it('200 cuts of one source use at most 2 video elements per source')`.
  - `it('playing does not re-render the clips')`: a MutationObserver on the timeline tracks sees no changes for 2 s of playback except the playhead.
  - `it('scrubbing still updates the inspector and the transcript highlight')`.
- [ ] **Step 2:** Run; expected to fail.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** Run the whole studio e2e file.
- [ ] **Step 5:** Commit, with fps before and after for 200 cuts in headless Chromium.

### Task 5: Faster import, faces in the background

**Files:**
- `packages/engine/src/analysis.ts`, `faces.ts`, `browser.ts`, `store.ts`
- `apps/cli/src/server.ts` (queue, upload by rename)
- `apps/desktop/src/preload.ts` and `bridge.ts` (drop by path)
- `apps/studio/src/lib/upload.ts`
- `docs/desktop.md` (drop `LYNK_FACES=0` for app users)
- Tests: `packages/engine/test/analysis.test.ts`, `packages/engine/test/faces.test.ts`, `apps/cli/test/server.test.ts`

**Interfaces:**
- Analysis order:
  1. Probe.
  2. One video decode with `split` into proxy, scenes and filmstrip.
  3. One audio decode for loudness, silences and waveform.
  4. Publish `analysis[mediaId]` (without faces) and emit `'analysis'`.
  5. Start the faces job.
- `store.faces(mediaId): Promise<Faces>` resolves when faces exist. `clip.reframe` and `layout.apply` await it, so ops that need faces still get them.
- Face detection:
  - Samples 2 frames per second.
  - Reuses one page per store.
  - Uses the studio's existing `RenderRoutes` instead of a second HTTP server.
  - Chromium flags: `--use-angle=metal` on macOS, `--use-angle=d3d11` on Windows, SwiftShader elsewhere and as a fallback when GPU init fails.
- `server.ts` runs at most 2 analyses at once, from a FIFO queue.
- Upload moves the temp file into `media/` with `rename` (or `copyFile` with `COPYFILE_FICLONE` across volumes).
- The desktop app imports a dropped file by its path (`webUtils.getPathForFile`) and does not upload it.

- [ ] **Step 1: Failing tests:**
  - `it('publishes the proxy before faces are found')`.
  - `it('decodes the video once for proxy, scenes and filmstrip')`: count spawned FFmpeg processes with a spy on the runner.
  - `it('reframe waits for faces that are still being found')`.
  - `it('five dropped files run at most two analyses at once')`.
  - `it('an uploaded file is moved, not copied')`.
- [ ] **Step 2:** Run; expected to fail.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** Run the engine and CLI tests and the studio e2e.
- [ ] **Step 5:** Commit, with import time for a 60 s 1080×1920 clip before and after.

### Task 6: Faster export

**Files:**
- `packages/engine/src/export/index.ts`
- `packages/engine/src/render/render-page.ts`
- `packages/engine/src/export/presets.ts`
- `packages/engine/src/ffmpeg.ts` (encoder detection)
- Test: `packages/engine/test/export.test.ts`

**Interfaces:**
- Decoders are keyed by media file. A decoder is reused while the next clip continues forward in the same source.
- The YUV conversion reuses one buffer per worker.
- Frames go straight into the final encode; there is no lossless intermediate.
- `x264Preset` defaults to `medium`.
- `encoderFor(platform)` returns `h264_videotoolbox` on macOS when `ffmpeg -encoders` lists it, and `libx264` otherwise.
  - VideoToolbox gets the preset's target bitrate and `-allow_sw 1`.
  - Target-size exports keep using libx264 two-pass, because VideoToolbox cannot hit a size.
- The existing guarantees stay: bt709, frame order, fonts on frame 0.

- [ ] **Step 1: Failing tests:**
  - `it('a 200-cut export of one source starts one decoder')`.
  - `it('defaults to the medium x264 preset')`.
  - `it('uses VideoToolbox on macOS when ffmpeg has it')`, with a stubbed encoder list.
  - The existing bt709, order and target-size tests must still pass.
- [ ] **Step 2:** Run; expected to fail.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** Run the export tests.
- [ ] **Step 5:** Commit, with the 20 s export time before and after. The CI macOS smoke test logs which encoder ran.

### Task 7: Smaller speed fixes

**Files:**
- `apps/cli/src/server.ts`
- `apps/studio/src/lib/store.ts`
- `packages/engine/src/browser.ts`
- `apps/cli/src/static.ts`
- `apps/desktop/src/main.ts`, `welcome.ts`

The fixes:
- An edit reaches the studio once: `/api/ops` answers `{ ok, revision }` without the project, and `acceptProject` skips equal revisions.
- Render sessions and export browsers close with their project.
- Media and proxies get an `ETag` and `Last-Modified`, and answer 304.
- Start screen thumbnails are read asynchronously and cached by mtime; this is a deferred item from PR 6.
- `buildMenu` and `lynk:info` stop reading every recent `project.json` synchronously.
- The glass and footage blur get a GPU check. Measure frame time of the editor with and without `backdrop-filter` in Electron on the CI Mac runner. If the blur costs more than 4 ms a frame, report it to Lars with numbers instead of changing the design.

- [ ] **Step 1: Failing tests:**
  - server: `it('ops reply carries the revision, not the project')`.
  - studio: `it('applies each revision once')`.
  - static: `it('answers 304 for an unchanged proxy')`.
  - desktop: `it('closing a project closes its render browsers')`.
  - welcome: `it('lynk:info reads thumbnails without blocking')`.
- [ ] **Step 2:** Run; expected to fail. **Step 3:** Implement. **Step 4:** Run. **Step 5:** Commit.

### Task 8: Dead code and inconsistencies

Each removal is checked with a grep, and with `tsc --noUnusedLocals` for the unused names.

**Remove:**
- Unused names and imports:
  - `rename` import in `store.ts`
  - `HEADER_W` in `Timeline.tsx`
  - the unused destructuring in `evaluate.ts:57`
  - `AUDIO_EXT` in `probe.ts`
  - `api.state`
- Unused routes:
  - `/api/analyze`, `/api/providers`, `/api/still`, `/api/sheet` and `GET /api/export/:id` in `server.ts`
  - `GET /api/frames/:id` in `render-routes.ts`
- Unused dependencies:
  - `@lynkmotion/core` in `apps/desktop`
  - `three` in `apps/studio`, which reaches it through `@lynkmotion/renderer`
- `@lynkmotion/cli` in `apps/desktop`: replace the relative `../../cli/src` imports with the workspace package, and keep the dependency.
- Strings that no component uses, as found by `strings.test.ts`.

**Fix:**
- J/K/L shuttle in `shortcuts.ts`: J and L step the rate through −1/1/2/4, and K pauses.
- One resource lookup, `resolveResources(appPath, isPackaged, env)` in `apps/desktop/src/paths.ts`, used by both `main.ts` and `cli.ts`.
- `userDataDir` honours `LYNK_DESKTOP_USER_DATA`.
- The `studioDist()` fallback in `render-routes.ts` gets a correct bundle path.
- The pywhispercpp fallback runs only when its script exists, and otherwise gives a message that names whisper.cpp.
- One time formatter module in `packages/core/src/time.ts`, with `toTimecode`, `toShortTime` and `toClock`, used by the context, the ruler and the inspector. Fix `toShortTime(59.999)`, which today gives `0:60.00`.
- Preview reloads an edited 3D scene by `sceneVersions`, like the export.
- The macOS Edit menu gets the `undo`, `redo` and `selectAll` roles. The comment and the tooltips show ⌘ on macOS and Ctrl elsewhere.
- Docs:
  - `docs/desktop.md`: forward slashes, no `LYNK_FACES` advice for app users, and the universal build.
  - `cli.ts:1` mentions `lynk` on macOS.
  - The zod range is aligned to `^4.1.12`.
- Test hooks (`LYNK_DESKTOP_TEST_PICK`, `LYNK_DESKTOP_USER_DATA`) stay. They are read only when `LYNK_DESKTOP_TEST=1`, and a comment says why.

- [ ] **Step 1: Failing tests:**
  - `it('toShortTime rounds 59.999 to 1:00.00')`.
  - `it('J, K and L shuttle')`.
  - `it('main and the bundled lynk find the same resources')`.
  - `it('the macOS Edit menu has undo, redo and select all')`.
- [ ] **Step 2:** Run. **Step 3:** Implement. **Step 4:** `pnpm typecheck`, `pnpm test` and `pnpm build`. **Step 5:** Commit.
- [ ] **Step 6:** Open **PR A** (round 2, speed and cleanup) with the measured numbers. Lars merges it.

## Phase 3: round 3

### Task 9: Providers and the key

**Files:**
- Create in `apps/cli/src/assistant/`: `providers.ts`, `anthropic.ts`, `openai.ts`, `models.ts`, `keys.ts`.
- Modify: `apps/desktop/src/main.ts` (safeStorage), `apps/desktop/src/settings.ts` (provider choice), `apps/cli/src/server.ts` (`/api/assistant/*`).
- Tests: `apps/cli/test/assistant-providers.test.ts`, `apps/desktop/test/keys.test.ts`.

**Interfaces:**
- `type ProviderId = 'claude' | 'chatgpt'`.
- The provider interface:
  ```ts
  interface Provider {
    id: ProviderId;
    name: string;
    turn(req: {
      system: string;
      tools: ToolDef[];
      messages: ChatMessage[];
      signal: AbortSignal;
    }): Promise<{
      text: string;
      calls: ToolCall[];
      stop: 'end' | 'tools' | 'limit' | 'refusal';
    }>;
    check(): Promise<KeyStatus>;
  }
  ```
  `ChatMessage` is the app's own neutral format; each provider maps it to its own SDK types.
- `KeyStatus = 'ok' | 'missing' | 'invalid' | 'no-credit' | 'rate-limited' | 'offline'`.
  - Each provider maps its SDK's typed errors to these codes: `AuthenticationError` → `invalid`; 429 → `rate-limited`; a billing or credit error → `no-credit`; `APIConnectionError` → `offline`.
  - Raw messages never leave the server.
- Anthropic: `@anthropic-ai/sdk`, `messages.create` with `claude-opus-5-5`, `thinking: { type: 'adaptive' }` and `output_config: { effort: 'medium' }`.
  - Prompt caching on the system prompt and tools.
  - Server-side fallback beta with `fallbacks: 'default'`.
  - `max_tokens: 16000`.
- OpenAI: `openai`, the Responses API with function tools. The model is checked against OpenAI's model page at build time.
- Keys:
  - Desktop: `safeStorage.encryptString`, stored as base64 in `settings.json` under `keys`. Main decrypts and sends them to the server process (Task 3, `{ type: 'keys' }`).
  - If `safeStorage.isEncryptionAvailable()` is false, saving is refused with a message.
  - Browser mode: `userConfigDir()/keys.json`, written with mode 0600. The environment variables `ANTHROPIC_API_KEY` and `OPENAI_API_KEY` win when they are set.
- Routes:
  - `GET /api/assistant` → `{ provider, name, status: KeyStatus, keyHint: 'sk-ant-…3f9a' | null }`
  - `POST /api/assistant/key { provider, key }` → `KeyStatus`, which runs `check()`
  - `POST /api/assistant/provider { provider }`
  - In the desktop app these go through IPC to main, which owns `safeStorage`.

- [ ] **Step 1: Failing tests,** against a local fake HTTP server via each SDK's `baseURL`:
  - `it('maps a 401 to invalid, 429 to rate-limited, a billing error to no-credit, and a refused connection to offline')`, for both providers.
  - `it('the key never appears in a response, log line or chat file')`.
  - `it('keys.json is written with mode 0600')`.
  - `it('the desktop stores the key encrypted and refuses when encryption is unavailable')`.
- [ ] **Step 2:** Run. **Step 3:** Implement. **Step 4:** Run. **Step 5:** Commit.

### Task 10: The assistant loop

**Files:**
- Create: `apps/cli/src/tools.ts` (one tool table for MCP and the assistant), `apps/cli/src/assistant/loop.ts`, `apps/cli/src/assistant/chat-store.ts`, `apps/cli/src/assistant/prompt.ts`.
- Modify: `apps/cli/src/mcp.ts` (register from `tools.ts`), `apps/cli/src/server.ts`, `packages/engine/src/store.ts` (`undoTo`, heartbeat).
- Tests: `apps/cli/test/assistant-loop.test.ts`, `packages/engine/test/store.test.ts`, `apps/cli/test/mcp.test.ts`.

**Interfaces:**
- `tools.ts` exports one table of tools: `ToolDef = { name; description; input: zod schema; run(ctx, input): Promise<ToolResult> }`, with `ToolResult = { text?: string; images?: { png: Buffer }[]; isError?: boolean }`.
  - MCP registers every entry. The assistant gets every entry too, export included, but not `create_project`: the project is already open.
- `runReply({ store, provider, text, signal }): AsyncIterable<ChatEvent>`, where `ChatEvent` is one of:
  - `{ type: 'text'; delta }`
  - `{ type: 'tool'; name; status: 'start' | 'done' | 'error' }`
  - `{ type: 'progress' }`
  - `{ type: 'done'; replyId; revisionBefore; revisionAfter; changed: boolean }`
  - `{ type: 'error'; code: KeyStatus | 'limit' | 'refusal' }`
- The loop:
  - At most 30 tool rounds per reply.
  - Edits use `source: 'assistant'`.
  - The model's plan arrives through the `report_progress` tool and is stored with `source: 'assistant'`.
  - Long tools (transcribe, cutout, export) refresh `progressAt` every 10 s as a heartbeat, so the 30 s and 120 s handover windows do not fire. This is a deferred item from PR 6.
  - Stop aborts after the running tool returns; an assistant export in progress is cancelled. Progress ends as stopped.
- `store.undoTo(revision, source)` undoes as one step back to `revision`. It refuses with `'changed-since'` unless the current revision is the reply's `revisionAfter`.
- Routes and events:
  - Routes: `POST /api/chat { text }`, `POST /api/chat/stop`, `POST /api/chat/undo { replyId }`, `GET /api/chat`.
  - WebSocket events: `{ type: 'chat', event: ChatEvent }`.
- Chat file: `.cache/chat.json` holds `{ messages: StoredMessage[] }` with the text, the replies' `replyId`/`revisionBefore`/`revisionAfter`, the tool names and the errors. It holds no keys and no images.
- System prompt (`prompt.ts`): built from the MCP `INSTRUCTIONS`.
  - Plan with steps first and report progress.
  - Act on "Notes from the person".
  - Keep text inside the safe zones.
  - Answer in the app's language.
  - The text is stable, so prompt caching works.
- Deferred items from PR 6 fixed here:
  - `/api/ops` without `source` is refused.
  - A repeated `report_progress` with `done: true` and no steps on a finished plan is a no-op.
  - A transcript written by another process reaches the open studio: the watcher also covers `transcripts/`.
  - `reloadFromDisk` hashes the same bytes it loads.
  - A resumed stale plan says "Claude is gestopt" rather than "klaar".

- [ ] **Step 1: Failing tests,** with a scripted fake provider:
  - `it('a reply that calls apply_ops edits with source assistant and counts as agent activity')`
  - `it('report_progress from the assistant drives deriveStage through working to handover')`
  - `it('stop keeps the edits made so far and ends progress as stopped')`
  - `it('undo of the latest reply restores the revision before it in one step')`
  - `it('undo is refused after a later studio edit')`
  - `it('stops after 30 tool rounds with code limit')`
  - `it('MCP and the assistant list the same tools, minus create_project')`
  - `it('an invalid key mid-reply keeps the edits and reports invalid')`
  - `it('closing the project aborts the reply and saves the chat with a stopped note')`
  - `it('long tools refresh progressAt')`
- [ ] **Step 2:** Run. **Step 3:** Implement. **Step 4:** Run the whole CLI and engine suites. **Step 5:** Commit.

### Task 11: MCP asks first

**Files:** `apps/cli/src/mcp.ts`, `apps/cli/src/current.ts`, `AGENTS.md`, `docs/agents/editing-playbook.md`; test `apps/cli/test/mcp.test.ts`, `apps/cli/test/current.test.ts`.

**Interfaces:**
- Without a `project` argument, and without a folder given to `lynk mcp`:
  - Tools that edit return `isError` with "Ask the person which project to edit. Open in the studio: <name> (<dir>). Then pass project: '<dir>'".
  - Tools that only read do the same.
  - `get_context` without a project lists the open project and the recent projects.
- The MCP instructions gain this rule.
- An explicit folder still wins.

- [ ] **Step 1: Failing tests:**
  - `it('apply_ops without a project refuses and names the open project')`
  - `it('with project set it edits that project')`
- [ ] **Step 2:** Run. **Step 3:** Implement. **Step 4:** Run. **Step 5:** Commit.

### Task 12: Settings, with Algemeen and AI-assistent, also on the start screen (R3-01)

**Files:**
- `apps/studio/src/components/SettingsDialog.tsx`
- `apps/studio/src/components/ui/Tabs.tsx` (new, with the ARIA tab pattern and arrow keys, a deferred item)
- `apps/desktop/src/welcome.html`, `welcome.ts`
- `apps/desktop/src/main.ts` (IPC: `lynk:assistant-get`, `lynk:assistant-set-key`, `lynk:assistant-set-provider`)
- `apps/studio/src/strings/{nl,en}.ts`
- Tests: `apps/cli/test/studio.e2e.test.ts`, `apps/desktop/test/app.e2e.test.ts`

**Interfaces:**
- **Algemeen:** taal, Rustige beweging, veilige zones, and automatisch bijwerken (shown in the app only).
- **AI-assistent:**
  - Two provider cards: Claude ("Van Anthropic") and ChatGPT ("Van OpenAI"), as a radio group.
  - The key field is masked as `sk-ant-…3f9a`, with "Wijzigen".
  - The status line is "Werkt. Bewaard op deze computer." or the matching error.
  - The cost note "Je betaalt per gebruik bij de aanbieder, niet via Lynk Motion.", with the link "Waar vind ik mijn sleutel?". It opens the provider's key page in the system browser.
  - "Andere AI-app koppelen" with the button Koppelen opens the existing Connect dialog.
- The start screen gets the help and settings icons at the top right, as on R3-01. The settings icon opens the same dialog.
- Settings apply to all projects.

- [ ] **Step 1: Failing tests:**
  - `it('settings has Algemeen and AI-assistent tabs with arrow-key navigation')`
  - `it('saving a key shows Werkt and the masked hint, never the key')`
  - `it('the start screen opens Settings')`
  - `it('Andere AI-app koppelen opens the connect dialog')`
- [ ] **Step 2:** Run. **Step 3:** Implement. **Step 4:** Run. **Step 5:** Commit.

### Task 13: "Wat wil je maken?" (R3-02)

**Files:**
- `apps/studio/src/components/stage/StartScreen.tsx` (replaces `WaitingScreen.tsx`)
- `apps/studio/src/components/chat/Composer.tsx`
- `apps/studio/src/App.tsx`
- strings
- Test: `apps/cli/test/studio.e2e.test.ts`

**Interfaces:**
- Left: a glass panel that is a drop zone and file list. It shows "3 video's toegevoegd", each file with a thumbnail, name and duration, "Sleep meer beelden hierheen" and "Bestanden kiezen".
- Right:
  - The mark, "Wat wil je maken?" and the line "Vertel Claude wat voor video je wilt…", with the provider name filled in.
  - The composer with its placeholder and "Beginnen" as the single lime action.
  - The suggestion chips "Reel van 30 seconden", "Knip de stiltes weg", "Zet er ondertitels onder" and "Voeg muziek toe".
  - "Zelf beginnen", with the quiet note "Claude via je eigen sleutel".
- Without a key, Beginnen opens Settings on the AI tab and says why.
- "Zelf beginnen" calls `skipToEditor()`.
- The status line reads "Nog niet begonnen".

- [ ] **Step 1: Failing tests:**
  - `it('an empty project opens on Wat wil je maken?')`
  - `it('Beginnen sends the text and moves to the working stage')`
  - `it('without a key Beginnen opens Settings on the AI tab')`
  - `it('Zelf beginnen opens the editor')`
  - `it('only Beginnen is lime')`
- [ ] **Step 2:** Run. **Step 3:** Implement. **Step 4:** Run. **Step 5:** Commit.

### Task 14: The chat panel (R3-03 and R3-05A)

**Files:**
- `apps/studio/src/components/chat/ChatPanel.tsx`, `Message.tsx`
- `apps/studio/src/components/stage/WorkingScreen.tsx`
- `apps/studio/src/components/shell/ToolRail.tsx`
- `apps/studio/src/App.tsx`, `apps/studio/src/lib/store.ts`, `apps/studio/src/lib/api.ts`
- strings and CSS
- Test: `apps/cli/test/studio.e2e.test.ts`

**Interfaces:**
- `ChatPanel` props: `{ mode: 'working' | 'editing'; onClose(): void }`.
  - The header shows the provider name and a subtitle: "Bewerkt je video" while working, "Vraag wat je wilt aanpassen" while editing.
  - Her messages are bubbles on the right. The AI's messages carry the provider name as the speaker.
  - The AI's plan shows inside its message as `ProgressCard` (lime bar, "Stap 3 van 6", percentage, and the step list with checks, ring and circles).
  - A reply that changed the project ends with "Ongedaan maken". When it is disabled it says "Je hebt daarna nog iets veranderd".
  - Suggestion chips follow the last reply.
  - While working, the composer is disabled with "Claude is bezig. Je kunt ondertussen meekijken." and a round stop button. When idle, the send button is white.
- Working stage (R3-03): the video sits beside the chat. The status line reads "Claude is bezig". Under it: "De editor verschijnt als Claude klaar is. Toch zelf bewerken".
- External MCP agent working, by Lars's decision: the round 2 working screen with the progress card next to the video. The chat is not shown.
- Editor (R3-05A):
  - "Claude" (the chat icon, labelled with the provider name) is the first rail item, with a divider under it. It toggles the panel; `aria-pressed`; `data-testid="rail-chat"`.
  - The panel is about 360 px of glass between the rail and the stage. Closed, the video takes the space back.
  - At 1280 × 800 and for 4:5 projects the panel narrows to 320 px.
  - When it does not fit next to an open inspector, it overlays the stage as a floating glass panel.
- Error copy in Dutch and English: no key (with a link to Settings), wrong key, rate limit or no credit, network, the 30-round limit, and a refusal.

- [ ] **Step 1: Failing tests,** with a fake provider behind the server:
  - `it('the working stage shows the plan inside the reply and the status Claude is bezig')`
  - `it('the stop button ends the reply and keeps the edits')`
  - `it('Ongedaan maken undoes the reply and is disabled after a studio edit')`
  - `it('the rail item is labelled ChatGPT when ChatGPT is chosen')`
  - `it('closing the panel gives the video its space back')`
  - `it('at 1280x800 with the inspector open the chat floats and video, rail, inspector and timeline do not clip')`
  - `it('an external agent shows the progress card next to the video, not the chat')`
  - `it('the send button is white and Exporteren is the only lime button in the editor')`
  - `it('each error shows its Dutch text')`
- [ ] **Step 2:** Run. **Step 3:** Implement. **Step 4:** Run. **Step 5:** Commit.

### Task 15: Nine export platforms and the inspector height

**Files:** `apps/studio/src/components/ExportDialog.tsx`, `apps/studio/src/lib/exportPlan.ts`, `apps/studio/src/styles.css`, `Inspector.tsx`, strings; test `apps/cli/test/studio.e2e.test.ts`, `apps/studio/test/exportPlan.test.ts`.

**Interfaces:**
- The cards form a 3 × 3 grid, in this order: TikTok 9:16, Instagram Reels 9:16, YouTube Shorts 9:16, Instagram feed 4:5, YouTube "16:9 liggend", LinkedIn "1:1 of 4:5", X "16:9 of 1:1", WhatsApp "max. 15 MB", Eigen instelling "Alles zelf kiezen".
- The cards map to the existing engine presets.
- The inspector is centred next to the video with the same height, and scrolls inside.

- [ ] **Step 1: Failing tests:**
  - `it('export shows nine platforms in the order of R3-07')`
  - `it('LinkedIn exports with the linkedin preset')`
  - `it('the inspector bottom is level with the video bottom within 2 px')`
- [ ] **Step 2:** Run. **Step 3:** Implement. **Step 4:** Run. **Step 5:** Commit.

### Task 16: Universal macOS build

**Files:**
- `apps/desktop/scripts/fetch-tools.mjs` (both architectures)
- `apps/desktop/scripts/package.mjs`
- `apps/desktop/electron-builder.json`
- `apps/desktop/src/paths.ts` (per-arch tools)
- `.github/workflows/release.yml`
- `docs/desktop.md`, `README.md`
- Tests: `apps/desktop/test/packaging.test.ts`, `apps/desktop/test/paths.test.ts`

**Interfaces:**
- Tools are built on the Intel runner:
  - `resources/tools/darwin-x64/…` and `resources/tools/darwin-arm64/…`.
  - FFmpeg, x264 and whisper.cpp are cross-compiled with `-arch arm64` and `--enable-cross-compile`. whisper.cpp arm64 uses NEON, Metal and Accelerate.
  - The arm64 Chromium headless shell comes from Playwright's mac-arm64 build.
- `toolsDir(resources, arch = process.arch)` picks the slice.
- electron-builder target: `{ target: 'dmg', arch: ['universal'] }` and `zip` universal. `mac.x64ArchFiles` and `singleArchFiles` cover `Contents/Resources/tools/**`, so `@electron/universal` keeps both trees instead of merging them.
- The artifact is named `Lynk-Motion-${version}-universal.dmg`, and `latest-mac.yml` points at it.
- The smoke test on the Intel runner runs the x64 slice. It also checks with `lipo -archs` that Electron and every arm64 tool binary are arm64, and that otool shows only `/usr/lib` and `/System`.
- The arm64 slice cannot run in CI. Lars runs the first real test on an Apple silicon Mac; the PR says so.

- [ ] **Step 1: Failing tests:**
  - `it('builds a universal dmg and zip')`
  - `it('picks darwin-arm64 tools on arm64 and darwin-x64 under Rosetta')`
  - `it('fails naming the missing tool when a slice is absent')`
- [ ] **Step 2:** Run. **Step 3:** Implement. **Step 4:** Run the tests. Dispatch the Release workflow on the branch: `macos` must pass, `lipo` must show both architectures, and the smoke test must export h264 1080×1920 bt709 and log the encoder. **Step 5:** Commit.

### Task 17: Finish

- [ ] **Step 1:** Run `pnpm test`, `pnpm typecheck`, `pnpm build` and `node scripts/tokens-to-css.mjs --check`. Wire `--check` into CI; this is a deferred item.
- [ ] **Step 2:** Take screenshots (`LYNK_SCREENSHOTS=1`) of R3-01, 02, 03, 05A and 07, in Dutch and English, at 1440 × 900 and 1280 × 800. Use a fake provider for the chat. Update `docs/screenshots/VERSCHILLEN.md`: fix whatever breaks a Global Constraint, and list the rest for Lars.
- [ ] **Step 3:** Update the docs:
  - README: the AI chat, the key and its cost, the universal Mac download.
  - AGENTS.md and `docs/agents/editing-playbook.md`: MCP asks first, and the `assistant` source.
  - `docs/desktop.md`: Settings, AI tab.
- [ ] **Step 4:** Set the version to 0.3.0 everywhere.
- [ ] **Step 5:** Run a whole-branch review on a fresh reviewer. Then one fix pass, test-first.
- [ ] **Step 6:** Open **PR B** (round 3 and the universal build). It says the arm64 slice is untested until Lars runs it.
