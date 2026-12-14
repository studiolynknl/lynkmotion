# Windows Desktop App Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A Windows installer for Lynk Motion that bundles every tool it needs and updates itself from GitHub Releases.

**Architecture:** An Electron shell (`apps/desktop`) runs the existing studio server in-process. FFmpeg, Playwright's headless shell and whisper-cli are bundled and found through the engine's existing environment variables. electron-builder builds an NSIS installer, and electron-updater reads releases of `studiolynknl/lynkmotion`.

**Tech Stack:** Electron, electron-builder (NSIS), electron-updater, esbuild, playwright-core (`_electron` for tests), GitHub Actions `windows-latest`.

**Spec:** `docs/superpowers/specs/2026-12-14-windows-desktop-app-design.md`

## Global Constraints

- Node code is TypeScript run by tsx in development; the desktop app ships bundled JavaScript.
- No Windows-specific branches in the engine: tools are found through `LYNK_FFMPEG`, `LYNK_FFPROBE`, `LYNK_CHROMIUM_PATH`, `LYNK_WHISPER_BIN`, `LYNK_WHISPER_MODELS`, `LYNK_STUDIO_DIST`.
- Updates come only from published GitHub Releases of `studiolynknl/lynkmotion`; the workflow creates drafts.
- Installer: NSIS, x64, per-user, unsigned.
- Each commit ends with the session's Co-Authored-By/Claude-Session trailer.

## Review Focus

1. Paths with spaces and backslashes (`C:\Users\Jan de Vries\Videos\reel`): projects, media import, export output and the render server must all work.
2. The packaged app must find its bundled tools even when FFmpeg or Chrome are also installed system-wide (bundled wins).
3. Opening a second project while an export runs on the first must not corrupt either project.
4. A failed update check (offline, rate-limited) must not block or crash the app.
5. The `lynk` shim must work from a folder path with spaces and pass arguments through unchanged.

---

### Task 1: Test suite on Windows in CI

**Files:** Modify `.github/workflows/ci.yml`; fixes wherever Windows tests fail.

- [ ] Add a `windows-latest` job: pnpm install, install the Chromium for Playwright, FFmpeg on PATH, typecheck, test.
- [ ] Run it (workflow_dispatch). Expected: green, or a list of failures to fix with a test each.
- [ ] Commit.

### Task 2: Whisper models by name

**Files:** Modify `packages/engine/src/providers/whisper-local.ts`; Test: `packages/engine/test/providers.test.ts`.

**Interfaces:**
- Produces: `resolveWhisperModel(model: string, opts: { dir?: string; fetch?: typeof fetch }): Promise<string>`. It returns a file path; it downloads `ggml-<name>.bin` from `https://huggingface.co/ggerganov/whisper.cpp/resolve/main/` into `dir` when the name is not a file and the model is missing. The download goes to a `.part` file first and is then renamed.
- The provider is available when `LYNK_WHISPER_BIN` is set together with `LYNK_WHISPER_MODEL` or `LYNK_WHISPER_MODELS`.

- [ ] Test: a name resolves to a downloaded file (fake fetch), an existing file path is returned unchanged, and a failed download leaves no file. RED, then GREEN.
- [ ] Commit.

### Task 3: Desktop shell

**Files:** Create `apps/desktop/{package.json,tsconfig.json}`, `src/main.ts`, `src/preload.ts`, `src/settings.ts`, `src/paths.ts`, `src/welcome.html`, `src/updates.ts`, `src/menu.ts`; Test: `apps/desktop/test/*.test.ts`.

**Interfaces:**
- `settings.ts`: `loadSettings(dir)`, `addRecent(dir, projectDir)` keeps at most 10 recent projects, most recent first, existing folders only.
- `paths.ts`: `toolEnv(resourcesDir: string, platform: NodeJS.Platform, userData: string): Record<string, string>` maps the bundled tools to the LYNK_* variables, only for files that exist.
- `updates.ts`: `startUpdates({ updater, isPackaged, notify })`. It does nothing unless the app is packaged, and it reports errors through `notify` without throwing.

- [ ] Unit tests for settings, toolEnv and updates. RED, then GREEN.
- [ ] e2e with playwright `_electron` under Xvfb:
  - The welcome screen shows.
  - New project, with the dialog stubbed by `LYNK_DESKTOP_TEST_PICK`, opens the studio with the project name.
  - Reopening the app lists the project under recent projects.
- [ ] Commit.

### Task 4: Bundled `lynk`

**Files:** Create `apps/desktop/src/cli.ts`, `apps/desktop/build/lynk.cmd`.

- [ ] The CLI entry sets the tool variables from its own location and then runs the CLI.
- [ ] Test: the bundled CLI runs `init`, `import` and `export` with the tool variables pointing at local binaries.
- [ ] Commit.

### Task 5: Packaging, updates and release workflow

**Files:** Create `apps/desktop/scripts/{bundle.mjs,stage.mjs,fetch-binaries.mjs}`, `apps/desktop/electron-builder.yml`, `.github/workflows/release.yml`.

- [ ] Bundle and stage locally; electron-builder `--dir` for Linux to check the staged app starts.
- [ ] Test: the electron-builder config publishes to GitHub `studiolynknl/lynkmotion` as a draft, NSIS per-user x64, with `lynk.cmd` and the tools as extra resources.
- [ ] Release workflow on `windows-latest`:
  - fetch the binaries, build, and smoke-test the packaged `lynk` (init/import/export/ffprobe)
  - publish a draft
  - check that the tag matches the version
- [ ] Run the workflow by hand and check the installer artifact.
- [ ] Commit.

### Task 6: Docs

**Files:** `README.md`, `AGENTS.md`, `docs/desktop.md`, `apps/cli/test/docs.test.ts` if needed.

- [ ] Document installing, the release steps (bump the version, tag, publish the draft) and connecting an agent to the installed app.
- [ ] Commit.
