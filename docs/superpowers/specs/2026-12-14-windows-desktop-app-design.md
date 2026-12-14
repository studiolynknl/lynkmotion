# Lynk Motion for Windows: desktop app with automatic updates

## Intent

Studio Lynk wants to install Lynk Motion on Windows like any other program, without installing Node, pnpm, FFmpeg or a browser by hand, and to receive new versions automatically when they are published on GitHub. The editor itself (studio, engine, CLI, MCP) stays the same; this work wraps it.

## Goals

- A Windows installer (`Lynk Motion Setup <version>.exe`, x64) that installs a working app: open or create a project, edit in the studio, transcribe, export.
- Everything the app needs ships inside it: Node (through Electron), the studio, FFmpeg/FFprobe, a Chromium for rendering, and whisper.cpp for local transcription.
- Automatic updates from GitHub Releases of `studiolynknl/lynkmotion`: the app checks on start, downloads in the background and installs when it quits.
- AI agents can still drive the installed app: the installer ships a `lynk` command (CLI and MCP server) that uses the bundled FFmpeg and Chromium.
- The test suite runs on Windows in CI, so Windows path bugs show up before a release.

## Non-goals

- Code signing. Unsigned installers work; Windows SmartScreen shows an "unknown publisher" warning. Signing can be added to the release workflow later.
- macOS and Linux installers.
- Hosting the editor online.

## Approaches

1. **Electron + electron-builder (NSIS) + electron-updater (GitHub provider).** Electron brings Node and a browser window, so the existing Node server and React studio run unchanged. Mature update path. Cost: a large installer (Electron + Chromium for rendering + FFmpeg).
2. **Tauri + a Node sidecar.** Smaller app shell, but the Node server would ship as a separate executable next to a Rust shell, so there are two runtimes to build and keep in step.
3. **A Node single executable plus the user's browser.** Smallest, but it has no update mechanism and no app window.

**Chosen: 1** (approved in the conversation).

## Design

### App shell (`apps/desktop`)

- The Electron main process runs the existing studio server (`startStudioServer`) in-process for the open project. The window loads the server URL.
- **Welcome screen** (no project open): New project (choose a folder and a name), Open project (choose a folder that holds `project.json`), and a list of recent projects. Switching projects stops the old server and starts a new one.
- **Menu:** File (New project, Open project, Open recent, Close project), Help (Check for updates, Connect an AI agent, About).
- **Single instance.** Opening the app again focuses the existing window.
- **Recent projects** are stored in the user's app data (`settings.json`).

### Bundled tools

| Tool | Source | How the engine finds it |
|---|---|---|
| FFmpeg, FFprobe | A pinned Windows GPL build with libx264 | `LYNK_FFMPEG`, `LYNK_FFPROBE` |
| Chromium for rendering | Playwright's `chromium-headless-shell`, matching the pinned playwright-core version | `LYNK_CHROMIUM_PATH` |
| whisper.cpp | Pinned `whisper-cli.exe` release | `LYNK_WHISPER_BIN`; the model is downloaded on first use into app data (`LYNK_WHISPER_MODELS`) |
| Studio | `apps/studio/dist` | `LYNK_STUDIO_DIST` |

The app sets these variables before it loads the engine. They already exist in the engine, so the engine needs no Windows-specific branches. Downloading whisper models by name is new engine behaviour (`base`, `base.en`, `small`, …) when `LYNK_WHISPER_MODELS` is set.

### `lynk` for agents

The app contains a bundled CLI entry. `resources/bin/lynk.cmd` runs it with the app's own executable in Node mode (`ELECTRON_RUN_AS_NODE=1`), with the same tool variables set. Help → "Connect an AI agent" shows the path and an MCP config snippet to copy.

### Packaging and updates

- The build goes in two steps:
  1. esbuild bundles the main process, the preload script and the CLI into plain JavaScript.
  2. A staging folder is created with a flat `node_modules` holding only the runtime packages that cannot be bundled (playwright-core, electron-updater). electron-builder then builds the NSIS installer from that folder, which avoids pnpm-symlink problems.
- **Publish target:** GitHub, owner `studiolynknl`, repo `lynkmotion`. The release workflow uploads the installer, its blockmap and `latest.yml` to a **draft** release for the tag. Publishing the draft is a human step, and electron-updater only sees published releases. The person releasing therefore decides when users get an update.
- **Update behaviour:** the app checks on start (packaged builds only) and through Help → Check for updates. It downloads in the background, says so in the window, and installs when the app quits.
- **Versioning:** the app version is `apps/desktop/package.json` `version`. The tag `v<version>` triggers the release workflow, and the workflow fails if tag and version differ.

### CI

- `ci.yml` gains a `windows-latest` job that runs typecheck and the test suite, with FFmpeg from the same pinned build.
- `release.yml` (tag `v*`, or started by hand) runs on `windows-latest`. Its steps:
  1. Install dependencies and build the studio.
  2. Fetch the pinned binaries.
  3. Build the installer.
  4. Smoke-test the packaged app through its bundled `lynk`: init, import, export a short video, and check the MP4 with the bundled FFprobe.
  5. Upload the result to the draft release.

## Calls made by the builder (not decided in the conversation)

- The welcome screen, the menu layout and the "Connect an AI agent" dialog.
- Bundling Playwright's headless shell rather than rewriting the export to use Electron windows. This keeps one render path for CLI, studio and app; the cost is about 100 MB more in the installer.
- whisper.cpp models are downloaded on first use rather than shipped, which keeps the installer about 150 MB smaller and needs internet access once.
- Draft releases rather than releases that are published at once.
- A per-user NSIS install (no admin rights needed), with the choice of folder allowed.

## Left to the builder

The exact pinned versions of FFmpeg, the headless shell and whisper.cpp; file layout inside `apps/desktop`; icons.
