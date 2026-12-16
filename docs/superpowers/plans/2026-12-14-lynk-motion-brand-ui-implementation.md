# Lynk Motion brand and interface: implementation plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Bring the approved Lynk Motion brand and screens (design canvas, screens 01 to 13) into the real app: tokens, fonts, logo, Dutch and English copy, the three-stage journey (Claude is editing, handover, she edits), the restyled editor, export, connect and settings, with a way for agents to report progress and read notes.

**Architecture:** The look comes from one source, the Lynk Motion design system (tokens, fonts, logos, icons, component guidelines), copied into `design/lynk-motion/` and turned into `apps/studio/src/theme/tokens.css`. The journey is a pure state function in the studio (`deriveStage`) fed by a new transient "progress" channel: agents announce a plan of steps through MCP or the CLI, the engine keeps it in memory and the server broadcasts it. Notes for Claude are project markers with `kind: "note"`, so they live in `project.json` and appear in the agent context. Electron gets a hidden title bar so the top bar is the window chrome.

**Tech Stack:** React 19 + Vite (studio), zustand, TypeScript, zod (core schemas), Node engine, MCP SDK (CLI), Electron (desktop), vitest, Playwright (e2e).

**Spec:** `docs/superpowers/specs/2026-12-14-lynk-motion-brand-ui-design.md`

**Design sources:**
- Design system "Lynk Motion": https://claude.ai/artifact/8TvS6cL9zMBP2vXL3u6gnA (README, tokens.json, fonts, Logos, Icons, 15 component cards)
- Design canvas, page "App-schermen": https://claude.ai/artifact/DjxdLtaLMZDbd34qxHURNT (screens 01 to 13; 04 is playable)

## Global Constraints

- Colours, type, spacing, radii, shadows, blurs and durations come ONLY from the design system tokens; no hex values in component CSS except inside `tokens.css`.
- Lime (`accent`) only for: the one primary action per screen, progress (bar and current-step ring), selection outlines, and the logo.
- No monospaced font in the interface. Numbers that change (timecodes, sizes, percentages, ruler) use Inter with `font-variant-numeric: tabular-nums`.
- Inter for the interface; Bricolage Grotesque only in the wordmark. Both ship as files (the app must work offline).
- The logo is the Lus, version 1: one even line, same drawing at every size, never morphs. While Claude works it only breathes (scale 1 to 1.08, 1600 ms each way); not under reduced motion.
- Every user-facing string exists in Dutch (default) and English; no string literals in components.
- WCAG 2.2 AA: text 4.5:1, UI parts and focus 3:1; focus ring 2px `accent` offset 2px; pointer targets 32/36/40/44px; real buttons, labels, switches, radio groups; colour never the only signal.
- Reduced motion (system setting or Instellingen › Rustige beweging): nothing slides or scales, only fades of at most 300 ms.
- Text on glass uses `text-dim-glass`, never `text-dim`; glass opacity stays 0.86.
- No em dashes in any copy.
- The app keeps working in a plain browser (`lynk studio`): nothing may depend on Electron being present.

## Review Focus

- An agent that never calls `report_progress`: when edits arrive from MCP or the CLI with no plan, the app shows "Claude is bezig" with an indeterminate bar, and after 30 s without new agent edits it hands over to the editor as if done. (Task 6 tests this in `deriveStage`.)
- An agent that announces a plan and then stops: after 120 s without progress or edits, the app hands over and shows the status "Claude is gestopt bij stap 3 van 6". (Task 6.)
- Opening a project that Claude finished earlier: she lands straight in the editor; the handover never replays on open. (Task 6.)
- She wants to start before Claude is done: stage 1 has a quiet "Toch zelf bewerken" link that skips to the editor without stopping Claude; later agent edits still arrive live. (Task 6 and Task 9.)
- A 4:5 project in a 1280 × 800 window with Dutch labels: video, rail, inspector and timeline all fit without clipping, and the longest Dutch labels do not overflow their buttons. (Task 8 e2e.)

---

### Task 1: Design system in the repo and tokens.css

**Files:**
- Create: `design/lynk-motion/tokens.json`, `design/lynk-motion/README.md` (copied from the design system), `design/lynk-motion/logos/*.svg` (6 files), `design/lynk-motion/icons/*.svg` (36 files), `design/lynk-motion/fonts/*.woff2` (3 files) + `licenses/*.txt`
- Create: `scripts/tokens-to-css.mjs`
- Create: `apps/studio/src/theme/tokens.css` (generated, committed)
- Test: `apps/studio/test/tokens.test.ts`

**Interfaces:**
- Produces: CSS custom properties named `--<token name>` for every colour, spacing, radius, shadow, size, blur, duration and easing token (e.g. `--bg-000`, `--accent`, `--space-3`, `--radius-pill`, `--duration-panel`, `--ease-out`), `--font-sans`, `--font-display`, and one class per type style (`.t-title-lg`, `.t-body`, `.t-timecode`…), plus `@font-face` rules pointing at `design/lynk-motion/fonts/`.
- `node scripts/tokens-to-css.mjs` writes `apps/studio/src/theme/tokens.css`; `--check` exits 1 if the file is stale.

- [ ] **Step 1: Copy the design system files** from the design system artifact into `design/lynk-motion/` (exact bytes; the SVG logos and icons as listed in its Logos and Icons groups).
- [ ] **Step 2: Write the failing test** `tokens.test.ts`: `it('declares every token from tokens.json')` reads tokens.json, collects every family's token names and asserts each `--name:` occurs in tokens.css; `it('has no monospaced family')` asserts tokens.css does not match `/mono/i`; `it('keeps the text pairs at AA')` computes WCAG contrast from tokens.json for `text/bg-000 ≥ 4.5`, `text-dim/bg-300 ≥ 4.5`, `text-dim-glass/#353739 ≥ 4.5`, `accent-ink/accent ≥ 4.5`, `line-strong/bg-100 ≥ 3`.
- [ ] **Step 3: Run** `pnpm vitest run apps/studio/test/tokens.test.ts`; expected FAIL (no tokens.css).
- [ ] **Step 4: Implement** `scripts/tokens-to-css.mjs` (plain Node, no deps) and generate `tokens.css`.
- [ ] **Step 5: Run** the test; expected PASS. Run `node scripts/tokens-to-css.mjs --check`; expected exit 0.
- [ ] **Step 6: Commit** `git add design scripts/tokens-to-css.mjs apps/studio/src/theme/tokens.css apps/studio/test/tokens.test.ts && git commit -m "Add Lynk Motion design system and generated tokens"`

### Task 2: Dutch and English strings

**Files:**
- Modify: `apps/studio/src/strings.ts` (becomes `strings/en.ts` + `strings/nl.ts` + `strings/index.ts`)
- Test: `apps/studio/test/strings.test.ts`

**Interfaces:**
- Produces: `type Strings` (the shape of `en`), `nl: Strings`, `en: Strings`, `useStrings(): Strings`, `getLang(): 'nl' | 'en'`, `setLang(l: 'nl' | 'en'): void` (persists in `localStorage['lynk.lang']`, default `'nl'`, wrapped in try/catch), and a non-React `t()` returning the current table for code outside components.
- New keys used by later tasks: `stage.waiting.*`, `stage.working.*` (incl. `step(n, total)`, `eta(minutes)`, `skip`, `stopped(n, total)`), `rail.*`, `connect.*`, `settings.*`, `notes.*`, `status.*` (`live`, `doneAt(time)`, `notStarted`). Dutch copy exactly as on the canvas screens.

- [ ] **Step 1: Write the failing test**: `it('nl has every key of en')` deep-compares key sets and value kinds (string vs function); `it('has no empty strings')`; `it('has no em dash')` asserts no value (or function result with sample args) contains the character U+2014.
- [ ] **Step 2: Run** `pnpm vitest run apps/studio/test/strings.test.ts`; expected FAIL.
- [ ] **Step 3: Implement** the two tables (English from the current file, Dutch from the canvas) and `useStrings` (zustand slice `lang`). Replace every `strings.` import in components with `useStrings()`.
- [ ] **Step 4: Run** the test and `pnpm typecheck`; expected PASS.
- [ ] **Step 5: Commit** `git commit -m "Add Dutch strings and language setting"`

### Task 3: Progress channel for agents

**Files:**
- Modify: `packages/core/src/schema/` (new `progress.ts`, export from `schema/index.ts`)
- Modify: `packages/engine/src/store.ts` (in-memory progress + event)
- Modify: `apps/cli/src/server.ts` (broadcast `{type:'progress'}`, include in `hello`), `apps/cli/src/mcp.ts` (tool `report_progress`), `apps/cli/src/main.ts` + `actions.ts` (`lynk progress`)
- Modify: `AGENTS.md`, `docs/agents/editing-playbook.md` (tell agents to announce their plan first)
- Test: `packages/engine/test/store.test.ts`, `apps/cli/test/mcp.test.ts`, `apps/cli/test/server.test.ts`, `apps/cli/test/cli.test.ts`

**Interfaces:**
- Produces: `ProgressSchema = z.object({ steps: z.array(z.string().min(1).max(80)).min(1).max(12), current: z.number().int().min(0), done: z.boolean().default(false), etaSeconds: z.number().int().min(0).optional(), source: z.string() })`, `type Progress`.
- Engine: `store.setProgress(p: Omit<Progress,'source'>, source: string): Progress`, `store.clearProgress(): void`, `store.progress: Progress | null`, event `'progress'` with `{ progress: Progress | null, at: number }`. Not written to `project.json` and not part of undo.
- MCP: `report_progress({ steps?, current, done?, etaSeconds?, project? })`: first call must include `steps`; later calls may send only `current`/`done`. Error with a fix hint if `current` ≥ `steps.length` and not `done`.
- CLI: `lynk progress <dir> --steps "A|B|C" --current 1 [--done] [--eta 120]`.
- Server events: `{ type: 'progress', progress: Progress | null, at: number }`; `hello` gains `progress`.

- [ ] **Step 1: Write failing tests**: store `it('keeps progress in memory and emits it')`, `it('rejects current past the last step')`; mcp `it('report_progress sets steps then advances current')`; server `it('broadcasts progress to studio clients')`; cli `it('lynk progress prints the stored progress as json')`.
- [ ] **Step 2: Run** `pnpm vitest run packages/engine/test/store.test.ts apps/cli/test`; expected FAIL.
- [ ] **Step 3: Implement** schema, store, server, MCP tool (description in plain words: "Tell the person what you are about to do. Call once with all steps before your first edit, then after each step."), CLI command, docs.
- [ ] **Step 4: Run** the tests and `pnpm typecheck`; expected PASS.
- [ ] **Step 5: Commit** `git commit -m "Let agents report a plan and progress"`

### Task 4: Notes for Claude

**Files:**
- Modify: `packages/core/src/ops/schema.ts` (`marker.add` gains `kind: z.enum(['marker','note']).default('marker')`), project marker schema in `packages/core/src/schema/project.ts`
- Modify: `packages/core/src/context.ts` (a "## Notes from the person" section listing notes with id, time and text, before Markers)
- Modify: `docs/reference/*` via `pnpm docs:reference`
- Test: `packages/core/test/ops.test.ts`, `packages/core/test/context.test.ts`

**Interfaces:**
- Produces: `Marker = { id, t, label, color?, kind: 'marker' | 'note' }`. Old projects without `kind` read as `'marker'`.

- [ ] **Step 1: Failing tests**: `it('marker.add stores a note')`, `it('context lists notes under Notes from the person')`, `it('old markers without kind still validate')`.
- [ ] **Step 2: Run** `pnpm vitest run packages/core/test/ops.test.ts packages/core/test/context.test.ts`; expected FAIL.
- [ ] **Step 3: Implement**, regenerate the reference docs.
- [ ] **Step 4: Run** tests, `pnpm typecheck`, and `apps/cli/test/docs.test.ts`; expected PASS.
- [ ] **Step 5: Commit** `git commit -m "Add notes for the agent as project markers"`

### Task 5: Logo and icons in the studio

**Files:**
- Create: `apps/studio/src/components/brand/LynkMark.tsx`, `apps/studio/src/components/brand/Wordmark.tsx`
- Modify: `apps/studio/src/components/Icon.tsx` (icon paths from `design/lynk-motion/icons/`, stroke `currentColor`, 1.75)
- Modify: `apps/desktop/build-resources/icon.svg` and regenerate `icon.png` (from `lynk-app-icon.svg`); Windows `.ico` from the bare mark
- Test: `apps/studio/test/brand.test.ts`

**Interfaces:**
- Produces: `<LynkMark size={number} tone="lime" | "white" | "ink" breathing?={boolean} />` (SVG of the Lus with `role="img"` and `aria-label="Lynk Motion"` unless `decorative`), `<Wordmark />` (text in the `wordmark` style), `Icon` names matching the design system file names (`media`, `text`, `captions`, `music`, `shapes`, `note`, `undo`, `redo`, `play`, `pause`, `back`, `fwd`, `split`, `trash`, `magnet`, `zoomin`, `zoomout`, `export`, `settings`, `help`, `close`, `min`, `max`, `check`, `chev`, `folder`, `plus`, `eye`, `lock`, `volume`, `pin`, `upload`, `copy`, `link2`, `globe`, `phone`) plus any existing names still in use.

- [ ] **Step 1: Failing test**: `it('LynkMark path equals the design system mark')` compares the path data in `LynkMark.tsx` with `design/lynk-motion/logos/lynk-mark-lime.svg`; `it('every design system icon is available')`.
- [ ] **Step 2: Run** `pnpm vitest run apps/studio/test/brand.test.ts`; expected FAIL.
- [ ] **Step 3: Implement**; breathing is a CSS animation on a class, disabled under `prefers-reduced-motion` and the in-app setting.
- [ ] **Step 4: Run**; expected PASS. Build the desktop icon (`pnpm --filter @lynkmotion/desktop run` icon step, or the existing packaging test).
- [ ] **Step 5: Commit** `git commit -m "Use the Lus logo and the design system icons"`

### Task 6: The journey as a state function

**Files:**
- Create: `apps/studio/src/lib/stage.ts`
- Modify: `apps/studio/src/lib/store.ts` (hold `progress`, `stage`, `skipToEditor`; handle `progress` events)
- Test: `apps/studio/test/stage.test.ts`

**Interfaces:**
- Produces: `type Stage = 'waiting' | 'working' | 'handover' | 'editing'`;
  `deriveStage(input: { hasClips: boolean; progress: Progress | null; lastAgentEditAt: number | null; lastProgressAt: number | null; openedAt: number; now: number; skipped: boolean; previous: Stage | null }): { stage: Stage; stoppedAt?: { step: number; total: number } }`.
- Rules: `editing` when `skipped`, or on first load when the project has clips and no live progress; `waiting` when no clips and no agent activity since open; `working` while progress exists and not done, or agent edits arrived in the last 30 s with no plan; `handover` for exactly one transition out of `working` (the UI moves to `editing` when its animation ends or immediately under reduced motion); stalled after 120 s without progress or edits → `handover` with `stoppedAt`.
- Store: `useStudio` gains `progress`, `stage`, `stoppedAt`, `skipToEditor()`, `finishHandover()`; a 1 s ticker re-evaluates `deriveStage`.

- [ ] **Step 1: Failing tests**, one per rule, including the five Review Focus cases (no plan, stalled plan, reopen finished project, skip during work, waiting with empty project).
- [ ] **Step 2: Run** `pnpm vitest run apps/studio/test/stage.test.ts`; expected FAIL.
- [ ] **Step 3: Implement** `deriveStage` and the store wiring.
- [ ] **Step 4: Run**; expected PASS.
- [ ] **Step 5: Commit** `git commit -m "Model the journey from waiting to editing"`

### Task 7: Window chrome and top bar

**Files:**
- Modify: `apps/desktop/src/main.ts` (`titleBarStyle: 'hidden'`; Windows `titleBarOverlay: { color: '#00000000', symbolColor: '#b4b9c0', height: 52 }`; macOS `trafficLightPosition: { x: 16, y: 18 }`), `apps/desktop/src/preload.ts` (expose `platform`)
- Create: `apps/studio/src/components/shell/TopBar.tsx`, `apps/studio/src/components/shell/StatusLine.tsx`
- Remove: `apps/studio/src/components/Header.tsx` (replaced)
- Test: `apps/desktop/test/shell.test.ts`, `apps/cli/test/studio.e2e.test.ts`

**Interfaces:**
- TopBar props: `{ center?: ReactNode; right?: ReactNode; showProject?: boolean; solid?: boolean }`; reads `window.lynkDesktop?.platform` to reserve 138px right (win32) or 76px left (darwin), none in a browser. The bar is `-webkit-app-region: drag`, its buttons `no-drag`.
- StatusLine shows `status.live` with the lime dot while `stage === 'working'`, else `status.doneAt(time)` or `status.notStarted`. Keeps `data-testid="activity"`.

- [ ] **Step 1: Failing tests**: desktop shell `it('creates the window with a hidden title bar and an overlay on Windows')`; e2e `it('top bar shows the wordmark and the project name')` (keep `data-testid="project-name"`, `export-open`).
- [ ] **Step 2: Run** `pnpm vitest run apps/desktop/test/shell.test.ts apps/cli/test/studio.e2e.test.ts`; expected FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run**; expected PASS.
- [ ] **Step 5: Commit** `git commit -m "Make the top bar the window chrome"`

### Task 8: Editor layout (screen 05 and 06)

**Files:**
- Create: `apps/studio/src/components/shell/Backdrop.tsx` (her current frame, blurred), `apps/studio/src/components/shell/ToolRail.tsx`
- Modify: `apps/studio/src/App.tsx`, `apps/studio/src/styles.css` (rewrite against tokens.css; remove old variables per the design system's mapping table), `LeftPanel.tsx` (content becomes the rail's flyout panels: Media, Tekst, Ondertitels, Muziek, Vormen, Notities), `Inspector.tsx`, `Timeline.tsx`, `TranscriptPanel.tsx` (kept as the second tab of the inspector column, labelled "Gesproken tekst"), `Viewer.tsx` (selection outline 1.5px accent, white handles)
- Test: `apps/cli/test/studio.e2e.test.ts`

**Interfaces:**
- `Backdrop` draws the viewer canvas into a 64px-wide offscreen canvas at most 4 times a second and shows it scaled with `filter: blur(var(--blur-footage)) saturate(0.75)` under `--backdrop-dim`; no work when the window is hidden.
- `ToolRail` props `{ active: RailTool; onChange(t: RailTool): void }`, `type RailTool = 'media' | 'text' | 'captions' | 'music' | 'shapes' | 'notes'`; each button `aria-pressed` and `data-testid="rail-<tool>"`.
- Keep every existing `data-testid` the e2e test uses (`viewer-canvas`, `ruler`, `clip-<id>`, `split`, `insp-text`, `caption-word-<n>`, `handle-*`, `crop-mode`, `zoom`, `layout-*`, `background-type`, `reset-transform`).

- [ ] **Step 1: Failing e2e tests**: `it('editor shows rail, stage, inspector and timeline at 1280x800 for a 4:5 project')` checks bounding boxes do not overlap or leave the window; `it('no button label overflows in Dutch')` checks `scrollWidth <= clientWidth` for every button; `it('play button and active rail item are not lime')` reads computed colours.
- [ ] **Step 2: Run** `pnpm vitest run apps/cli/test/studio.e2e.test.ts`; expected FAIL.
- [ ] **Step 3: Implement** the layout from the canvas (gutters `--space-3`, columns `--rail-width` / stage / `--inspector-width`, glass panels) and the design system component rules.
- [ ] **Step 4: Run** the whole e2e file (old tests must still pass) and `pnpm build`; expected PASS.
- [ ] **Step 5: Commit** `git commit -m "Restyle the editor to the Lynk Motion design"`

### Task 9: Waiting, working and handover (screens 02 to 04)

**Files:**
- Create: `apps/studio/src/components/stage/WaitingScreen.tsx`, `WorkingScreen.tsx`, `ProgressCard.tsx`, `Handover.tsx`
- Modify: `apps/studio/src/App.tsx` (render by `stage`)
- Test: `apps/cli/test/studio.e2e.test.ts`

**Interfaces:**
- `ProgressCard` props `{ progress: Progress | null }` (null = indeterminate bar, heading `stage.working.title`); `role="progressbar"` with `aria-valuenow`.
- `Handover` runs the choreography from the design system README (card out 400 to 500 ms, video 700 ms, top bar 450 ms, rail and inspector 450 ms with 80 ms stagger, timeline 500 ms at 160 ms), then calls `finishHandover()`. Under reduced motion: fades only, 300 ms.
- Working screen: "Toch zelf bewerken" link calls `skipToEditor()`.

- [ ] **Step 1: Failing e2e tests**: `it('shows the waiting screen for an empty project')`; `it('shows the progress card when an agent reports progress')` (drive through `lynk progress`); `it('hands over to the editor when progress is done')`; `it('under reduced motion the handover only fades')` (Playwright `reducedMotion: 'reduce'`, assert no transform on panels); `it('skip link opens the editor while Claude keeps working')`.
- [ ] **Step 2: Run**; expected FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run**; expected PASS.
- [ ] **Step 5: Commit** `git commit -m "Add the journey screens and the handover"`

### Task 10: Notes in the editor

**Files:**
- Modify: `Timeline.tsx` (note tags on the ruler), `Viewer.tsx` (note bubble at the playhead's note), rail panel "Notities" (list, add, delete)
- Test: `apps/cli/test/studio.e2e.test.ts`

**Interfaces:**
- Consumes `marker.add` with `kind: 'note'` (Task 4). Button "Notitie voor Claude" adds a note at the playhead with focus in its text field; Enter saves, Escape cancels.

- [ ] **Step 1: Failing e2e test**: `it('a note added in the studio appears in lynk context')`.
- [ ] **Step 2: Run**; expected FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run**; expected PASS.
- [ ] **Step 5: Commit** `git commit -m "Let her leave notes for Claude"`

### Task 11: Export, connect and settings dialogs (screens 07 to 11)

**Files:**
- Create: `apps/studio/src/components/ui/Dialog.tsx` (focus trap, Escape, returns focus), `SegmentedControl.tsx`, `Toggle.tsx`, `ExportOption.tsx`
- Modify: `apps/studio/src/components/ExportDialog.tsx` (platform cards, quality segments, estimate line, progress and done states)
- Create: `apps/studio/src/components/ConnectDialog.tsx` (copies the MCP config from a new `GET /api/agent-config` on the studio server), `SettingsDialog.tsx` (language, safe zones, Rustige beweging: Systeem/Aan/Uit, automatic updates when in the desktop app)
- Modify: `apps/cli/src/server.ts` (`/api/agent-config`), `apps/desktop/src/main.ts` (Help › Claude koppelen opens the in-app dialog)
- Test: `apps/cli/test/server.test.ts`, `apps/cli/test/studio.e2e.test.ts`

**Interfaces:**
- `Dialog` props `{ title: string; subtitle?: string; onClose(): void; actions: ReactNode; width?: 600 | 640; children }`, `role="dialog"`, `aria-modal`.
- Settings persist: language via `setLang`, motion via `localStorage['lynk.motion']` (`'system' | 'on' | 'off'`) read by a `useReducedMotion()` hook used by Tasks 5 and 9.

- [ ] **Step 1: Failing tests**: server `it('serves the MCP config for this project')`; e2e `it('export dialog: choosing Instagram Reels and Gebalanceerd starts an export and shows the done state')`, `it('dialogs trap focus and close on Escape')`, `it('switching to English changes the labels without reloading')`.
- [ ] **Step 2: Run**; expected FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run**; expected PASS.
- [ ] **Step 5: Commit** `git commit -m "Restyle export and add connect and settings dialogs"`

### Task 12: Start screen (screen 01)

**Files:**
- Modify: `apps/desktop/src/welcome.html` (rebuilt to screen 01 with tokens.css and the fonts; project cards with a first-frame thumbnail when available), `apps/desktop/src/main.ts` (thumbnail path in recent projects)
- Test: `apps/desktop/test/app.e2e.test.ts`

- [ ] **Step 1: Failing test**: `it('welcome lists recent projects as cards with New project first')`.
- [ ] **Step 2: Run** `pnpm vitest run apps/desktop/test/app.e2e.test.ts`; expected FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run**; expected PASS.
- [ ] **Step 5: Commit** `git commit -m "Restyle the start screen"`

### Task 13: Final check against the canvas

- [ ] **Step 1:** Run `pnpm test`, `pnpm typecheck`, `pnpm build`, `node scripts/tokens-to-css.mjs --check`; all pass.
- [ ] **Step 2:** Take screenshots of each stage at 1440 × 900 and 1280 × 800 in Dutch and English (extend the e2e file with a `--screenshots` mode writing to `docs/screenshots/`), and compare them side by side with canvas screens 01 to 12. List every visible difference for Lars; fix the ones that break a Global Constraint.
- [ ] **Step 3: Commit** `git commit -m "Add screenshots of the new interface"`
