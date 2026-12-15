# The desktop app

Lynk Motion ships as a Windows app built with Electron. It is the same editor as `lynk studio`, with FFmpeg, Chromium (the headless shell that renders export frames) and whisper.cpp bundled, so nothing else has to be installed. The installed app updates itself from the releases of this repository.

The code is in `apps/desktop`. The design is in [docs/superpowers/specs/2026-12-14-windows-desktop-app-design.md](superpowers/specs/2026-12-14-windows-desktop-app-design.md).

## Installing

Download `Lynk-Motion-Setup-<version>.exe` from the [latest release](https://github.com/studiolynknl/lynkmotion/releases/latest) and run it. It installs for the current user, by default in `%LOCALAPPDATA%\Programs\Lynk Motion`, and needs no administrator rights. You can choose another folder during setup.

The installer is not code-signed yet, so Windows SmartScreen shows "Windows protected your PC" the first time. Click **More info** and then **Run anyway**.

Settings, recent projects, logs and downloaded whisper models live in `%APPDATA%\Lynk Motion`. Uninstalling leaves that folder and your projects alone.

## Updates

On every start the app checks the GitHub releases of this repository. When a newer version exists it downloads it in the background and installs it when you close the app; a dialog offers to restart straight away. **Help → Check for updates** does the same check on demand and tells you the result.

Only published releases count. Drafts and pre-releases are invisible to the updater.

## What is in the app

```
Lynk Motion\
  Lynk Motion.exe
  resources\
    app\dist\         main.mjs (the window), cli.mjs (the lynk command), preload.cjs, welcome.html
    app\node_modules\ playwright-core and electron-updater
    studio\           the built studio, also used to render export frames
    tools\ffmpeg\     ffmpeg.exe, ffprobe.exe, licence and source notes
    tools\chromium\   chrome-headless-shell
    tools\whisper\    whisper-cli.exe and its DLLs
    bin\lynk.cmd      the lynk command for terminals and agents
```

At start the app points the engine at the bundled tools through `LYNK_FFMPEG`, `LYNK_FFPROBE`, `LYNK_CHROMIUM_PATH`, `LYNK_WHISPER_BIN` and `LYNK_STUDIO_DIST`. A variable you set yourself wins, so you can use your own FFmpeg build.

Local transcription uses whisper.cpp. The model is downloaded once, the first time you transcribe, into `%APPDATA%\Lynk Motion\whisper-models` (`LYNK_WHISPER_MODELS`): `base.en` for English and `base` for other languages, about 150 MB each. Pass `--model small` or another whisper.cpp model name to `lynk transcribe` for a different one. The API providers (OpenAI, Deepgram, ElevenLabs) work as described in the README, with their keys set as Windows environment variables.

Face detection runs offline too. The model and its WebAssembly files ship inside `studio\mediapipe`, and the bundled Chromium runs them on import; no files are downloaded and no frames leave the machine. Set `LYNK_FACES=0` to skip it.

## Connecting an AI agent

**Help → Connect an AI agent** shows the MCP configuration for this installation and copies it to the clipboard. It looks like this:

```json
{
  "mcpServers": {
    "lynkmotion": {
      "command": "C:\\Users\\you\\AppData\\Local\\Programs\\Lynk Motion\\Lynk Motion.exe",
      "args": ["C:\\Users\\you\\AppData\\Local\\Programs\\Lynk Motion\\resources\\app\\dist\\cli.mjs", "mcp"],
      "env": { "ELECTRON_RUN_AS_NODE": "1" }
    }
  }
}
```

`ELECTRON_RUN_AS_NODE=1` makes the app's executable behave as Node.js, so agents need no separate Node installation. Paste the block into Claude Desktop's configuration, or the equivalent of another MCP client. Without a folder the agent edits the project that is open in the app; add a project folder after `"mcp"` to always open that project, or let the agent pass one per call.

For terminals, `resources\bin\lynk.cmd` is the full `lynk` CLI. Add the `bin` folder to your `PATH` to type `lynk` anywhere:

```bat
lynk init "%USERPROFILE%\Videos\my reel" --name "My reel"
lynk context "%USERPROFILE%\Videos\my reel"
```

An agent and the app can work on the same project at the same time. Edits from the agent appear in the open window, and undo is shared.

## Developing the app

From the repository root, after `pnpm install` and `pnpm build`:

```bash
pnpm --filter @lynkmotion/desktop start
```

This bundles `apps/desktop/src` with esbuild and starts Electron. In development the app uses the FFmpeg, Chromium and whisper.cpp it finds the usual way (the `LYNK_*` variables, then `PATH` and the Playwright browser cache), unless `apps/desktop/vendor/tools` holds bundled copies.

To build an installer:

```bash
pnpm --filter @lynkmotion/desktop fetch-tools
pnpm --filter @lynkmotion/desktop dist:win
```

`fetch-tools` runs on Windows only. It downloads the pinned FFmpeg and whisper.cpp builds, checks their SHA-256 against the values in `apps/desktop/scripts/fetch-tools.mjs`, and installs the Chromium headless shell that matches playwright-core. The installer lands in `apps/desktop/release`. On Linux, `fetch-tools --from-system` links your own tools instead and `dist:dir` builds an unpacked app, which is enough to test the packaging.

The desktop tests are part of `pnpm test`: `apps/desktop/test/app.e2e.test.ts` drives the real app with Playwright (under Xvfb on Linux), `cli.test.ts` runs the bundled CLI the way an installed copy does, and `packaging.test.ts` checks the installer and updater settings.

To update a bundled tool, change its `url` and `version` in `PINNED`, set `sha256` to an empty string, run the Release workflow by hand, and copy the hash it prints into `sha256`.

## Releasing

First set `"version"` in `apps/desktop/package.json` to the new version, for example `0.2.0`, and get that commit onto `main`. Then start the release in one of two ways.

**With git.** Tag the commit and push the tag:

```bash
git tag v0.2.0 origin/main
git push origin v0.2.0
```

The Release workflow creates a **draft** release with the installer, its `.blockmap` and `latest.yml`. Check the draft on GitHub, edit the notes, and publish it.

**On GitHub's website.** Under **Releases**, choose **Draft a new release**. Type `v0.2.0` as the tag, pick **Create new tag: v0.2.0 on publish** with target `main`, write the title and notes, and click **Publish release**. Publishing starts the Release workflow, which adds the three files to your release and leaves its title, notes and status alone. Saving the release as a draft starts nothing, so nothing is built until you publish.

Either way, the workflow (`.github/workflows/release.yml`) builds the installer on Windows and smoke-tests the packaged app (the unpacked copy the installer is made from) with the system FFmpeg and Chromium out of reach: it creates a project, imports media, transcribes it with the bundled whisper.cpp and exports an MP4. Only when that passes are the files attached. Installed apps pick up a release once it is published and has its files, on their next start. With the website route that is about 10 minutes after you click Publish.

The workflow stops when the tag does not match the version in `package.json`. A release published on the website then stays without files: delete the release and its tag, fix the version, and publish again. Started by hand (**Actions → Release → Run workflow**), the workflow builds and tests without touching any release and keeps the installer as a run artifact.

The workflow never replaces files a release already has: once a release has its `latest.yml`, later runs for that tag stop straight away. Never change or delete those files by hand either: installed apps compare against `latest.yml` and the blockmap to download only what changed.
