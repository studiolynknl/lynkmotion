# The desktop app

Lynk Motion ships as a desktop app for Windows and macOS, built with Electron. It is the same editor as `lynk studio`, with FFmpeg, Chromium (the headless shell that renders export frames) and whisper.cpp bundled, so nothing else has to be installed. The installed app updates itself from the releases of this repository.

The code is in `apps/desktop`. The design is in [docs/superpowers/specs/2026-12-14-windows-desktop-app-design.md](superpowers/specs/2026-12-14-windows-desktop-app-design.md).

## Installing on Windows

Download `Lynk-Motion-Setup-<version>.exe` from the [latest release](https://github.com/studiolynknl/lynkmotion/releases/latest) and run it. It installs for the current user, by default in `%LOCALAPPDATA%/Programs/Lynk Motion`, and needs no administrator rights. You can choose another folder during setup.

The installer is not code-signed yet, so Windows SmartScreen shows "Windows protected your PC" the first time. Click **More info** and then **Run anyway**.

Settings, recent projects, logs and downloaded whisper models live in `%APPDATA%/Lynk Motion`. Uninstalling leaves that folder and your projects alone.

## Installing on macOS

The Mac app needs macOS 12 or newer. There is one download for every Mac: a universal app that runs natively on Apple silicon (M1 and later) and on Intel Macs, with FFmpeg, whisper.cpp and Chromium for both. Download `Lynk-Motion-<version>-universal.dmg` from the [latest release](https://github.com/studiolynknl/lynkmotion/releases/latest), open it and drag **Lynk Motion** to **Applications**. Started straight from the disk image, or from a copy in **Downloads** that macOS has isolated (App Translocation), the app offers to move itself to **Applications** (**Verplaatsen**). It matters for the Claude or ChatGPT connection: the MCP configuration names the path of the app that is running, and a disk image or a Downloads copy that macOS has isolated (App Translocation) lives at a path that is gone when you close the app, so the AI app would stop connecting without saying why. **Niet nu** is remembered until the next version, and the offer does not come back for that version. See [The universal Mac build](#the-universal-mac-build) for how it is made.

Until the app is signed with an Apple Developer ID, macOS refuses to open it the first time ("Apple could not verify…"). Click **Done**, open **System Settings → Privacy & Security**, scroll to the message about Lynk Motion and click **Open Anyway**. macOS asks once more; after that the app opens normally. If the app opens but importing or exporting fails because macOS blocks one of the bundled tools, remove the download mark from the whole app in Terminal:

```bash
xattr -dr com.apple.quarantine "/Applications/Lynk Motion.app"
```

Settings, recent projects, logs and downloaded whisper models live in `~/Library/Application Support/Lynk Motion`. Deleting the app leaves that folder and your projects alone.

## Updates

On every start the app checks the GitHub releases of this repository. When a newer version exists it downloads it in the background. On Windows the app is not code-signed, so nothing is installed without asking: a dialog offers **Nu installeren** (**Install now**), and **Later** keeps the current version, also when you close the app. A signed Mac app installs the update when you close it; its dialog offers to restart straight away. **Help → Check for updates** does the same check on demand and tells you the result.

Only published releases count. Drafts and pre-releases are invisible to the updater.

Switch off **Automatisch bijwerken** (**Update automatically**) in **Instellingen** (**Settings**), tab **Algemeen** (**General**), to skip the check on start; **Help → Check for updates** still works. The setting holds for every project.

On macOS this needs a signed app: macOS only installs an update signed by the same developer. A Mac build without a Developer ID (see [Signing the Mac app](#signing-the-mac-app)) still checks on start, but offers to open the releases page instead of downloading. It says so once per version; **Help → Check for updates** says it again. Install the new version by replacing the app in **Applications**; your settings and projects stay.

## Settings

The settings button at the top right opens **Instellingen** (**Settings**), on the start screen and inside a project. The settings hold for every project. They have two tabs. From the start screen the dialog opens on **AI-assistent**; inside a project it opens on **Algemeen**, unless the chat sent you there because a key is missing or does not work.

**Algemeen** (**General**):

- **Taal** (**Language**): Nederlands, the default, or English.
- **Rustige beweging** (**Calm motion**): Systeem, Aan or Uit. With less motion, panels fade instead of sliding, in 300 ms at most.
- **Veilige zones tonen** (**Show safe zones**): shows where the buttons of TikTok and Instagram fall over the video.
- **Automatisch bijwerken** (**Update automatically**), only in the app: see [Updates](#updates).
- **Compatibele weergave** (**Compatible display**), only in the Windows app, off by default. Turn it on when your screens go black for a moment as Lynk Motion opens or closes, as they can with DisplayLink docks and USB screens. The window is then drawn without DirectComposition (Chromium's `--disable-direct-composition`); the graphics card still draws it. The change applies after a restart: **Werkt na herstarten.** (**Takes effect after a restart.**) with **Nu herstarten** (**Restart now**), which closes the project and starts the app again.

**AI-assistent** (**AI assistant**) sets up the chat in the app:

- **Welke AI bewerkt je video?** (**Which AI edits your video?**): **Claude** (by Anthropic) or **ChatGPT** (by OpenAI). The choice applies to every project, and the chat and the tool rail show its name.
- **The key.** Paste an API key from that provider and choose **Bewaren** (**Save**). The app checks it with the provider straight away and says **Werkt. Bewaard op deze computer.** (**Works. Saved on this computer.**) or what is wrong: a key that does not work, no credit left, too many requests, or no connection. Afterwards the field shows only the start of the key and its last four characters; **Wijzigen** (**Change**) replaces it. Each provider has its own key, so switching back and forth keeps both. When the first look at the key fails, **Opnieuw proberen** (**Try again**) asks again.
- **A key that is stored but cannot be unlocked** shows as **Kan de opgeslagen sleutel niet ontgrendelen. Sta toegang tot de sleutelhanger toe of voer hem opnieuw in.** (**Could not unlock the stored key. Allow keychain access or enter it again.**), not as a missing key. This happens when the keychain refuses the app access. Allow it, or paste the key again with **Wijzigen**. The app notes it once in `main.log`, not at every look.
- **Cost.** The dialog says it in plain words: you pay per use to the provider, not through Lynk Motion. The provider bills each use to your own account. **Waar vind ik mijn sleutel?** (**Where do I find my key?**) opens the provider's key page in your browser.
- **Andere AI-app koppelen** (**Connect another AI app**): for advanced use. **Koppelen** (**Connect**) opens the **AI-app koppelen** dialog with the MCP configuration, so an AI app outside Lynk Motion, such as the Claude or ChatGPT app, can edit your videos. See [Connecting an AI agent](#connecting-an-ai-agent).

**Where the key is kept.** The key never leaves the computer except in the calls to the provider you chose.

- In the desktop app, the app encrypts each key with the operating system's keychain (Electron `safeStorage`: the Keychain on a Mac, DPAPI on Windows) and stores only the encrypted form in `settings.json` in the app's data folder. Where the system offers no encryption, the key is not saved. The key is decrypted only to hand it to the studio's server process, which makes the model calls and keeps the key in memory. A new key is checked in a short-lived process of its own.
- In the browser (`lynk studio`), the studio server keeps the key in `keys.json` in the user settings folder (`%APPDATA%/Lynk Motion`, `~/Library/Application Support/Lynk Motion` or `~/.config/Lynk Motion`; `LYNK_CONFIG_DIR` changes it), with file mode 0600, readable only by you. `ANTHROPIC_API_KEY` and `OPENAI_API_KEY` win when they are set.
- Either way the page never receives a key, only its start and last four characters. A key is never written to `localStorage`, `project.json`, the chat history (`.cache/chat.json`), `main.log` or an error message.

## What is in the app

On Windows:

```
Lynk Motion/
  Lynk Motion.exe
  resources/
    app/dist/          main.mjs (the window), server-process.mjs (the studio server), cli.mjs (the lynk command), preload.cjs, welcome.html and welcome-settings.js (Instellingen on the start screen)
    app/node_modules/  playwright-core and electron-updater
    studio/            the built studio, also used to render export frames
    tools/ffmpeg/      ffmpeg.exe, ffprobe.exe, licence and source notes
    tools/chromium/    chrome-headless-shell
    tools/whisper/     whisper-cli.exe and its DLLs
    bin/lynk.cmd       the lynk command for terminals and agents
```

On macOS the same folders sit inside the app bundle, and the tools have no `.exe`. The tools come twice, once per architecture:

```
Lynk Motion.app/Contents/
  MacOS/Lynk Motion    Electron, for arm64 and x86_64
  Resources/app/  Resources/studio/
  Resources/tools/darwin-arm64/{ffmpeg,chromium,whisper}/   for Apple silicon
  Resources/tools/darwin-x64/{ffmpeg,chromium,whisper}/     for Intel Macs and Rosetta
  Resources/bin/lynk   the lynk command (a shell script)
```

The studio server for the open project runs in its own process (an Electron utility process started from `server-process.mjs`), not in the window's process, so importing, analysing and exporting never hold up the window. The app points that process at the bundled tools through `LYNK_FFMPEG`, `LYNK_FFPROBE`, `LYNK_CHROMIUM_PATH`, `LYNK_WHISPER_BIN` and `LYNK_STUDIO_DIST`. A variable you set yourself wins, so you can use your own FFmpeg build.

The AI assistant's keys stay on the computer; see [Settings](#settings) for where they are kept.

Local transcription uses whisper.cpp. The model is downloaded once, the first time you transcribe, into the `whisper-models` folder of the app's data folder (`LYNK_WHISPER_MODELS`; `%APPDATA%/Lynk Motion/whisper-models` on Windows, `~/Library/Application Support/Lynk Motion/whisper-models` on a Mac): `base.en` for English and `base` for other languages, about 150 MB each. Pass `--model small` or another whisper.cpp model name to `lynk transcribe` for a different one. The API providers (OpenAI, Deepgram, ElevenLabs) work as described in the README, with their keys set as environment variables.

Files you drop on the studio, or choose with **Media importeren**, are not uploaded to the server process: the app passes their paths, and the server copies them into the project's `media` folder (on APFS a clone, which takes no time and no extra disk space), so the project folder stays complete on its own. At most two files are analysed at once; the others wait their turn.

The preview, filmstrip and waveform of an imported video come first. Face detection follows in the background, so faces show up a little later; an AI agent that reframes on a face waits for them. It runs offline too: the model and its WebAssembly files ship inside `studio/mediapipe`, and the bundled Chromium runs them on the graphics card (Metal on a Mac, Direct3D 11 on Windows), or on the processor when the graphics card cannot. No files are downloaded and no frames leave the machine.

## Connecting an AI agent

**Help → Connect an AI agent** shows the MCP configuration for this installation. With a project open it opens the editor's **AI-app koppelen** dialog (**Connect an AI app** in English), with a tab for **Claude** and one for **ChatGPT**; the Claude tab copies the configuration for you. On the start screen, where there is no editor yet, a message box shows both setups, with the same steps and field names as the dialog, and has a button for each thing to copy: the Claude configuration, the three ChatGPT fields, and the command for a terminal. **Instellingen › AI-assistent › Andere AI-app koppelen** opens the same dialog, on the start screen too. It looks like this:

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

On a Mac the command is `/Applications/Lynk Motion.app/Contents/MacOS/Lynk Motion` and the first argument `/Applications/Lynk Motion.app/Contents/Resources/app/dist/cli.mjs`; the dialog shows the right paths for your installation.

`ELECTRON_RUN_AS_NODE=1` makes the app's executable behave as Node.js, so agents need no separate Node installation. Paste the block into Claude Desktop's configuration, or the equivalent of another MCP client. Without a folder the agent asks you which project to edit before it changes anything: the tools tell it which project is open in the app, and it passes that folder per call once you agree. Add a project folder after `"mcp"` to always open that project without asking.

For terminals, `resources/bin/lynk.cmd` is the full `lynk` CLI. Add the `bin` folder to your `PATH` to type `lynk` anywhere:

```bat
lynk init "%USERPROFILE%\Videos\my reel" --name "My reel"
lynk context "%USERPROFILE%\Videos\my reel"
```

On a Mac, `Contents/Resources/bin/lynk` does the same. An alias in `~/.zshrc` makes it available as `lynk`:

```bash
alias lynk="'/Applications/Lynk Motion.app/Contents/Resources/bin/lynk'"
lynk context ~/Movies/"my reel"
```

### ChatGPT koppelen

The **ChatGPT** tab of the same dialog is for the ChatGPT app, which has a form instead of a JSON file to paste. It has the same three steps as the Claude tab:

1. Open the ChatGPT app and go to **Instellingen → MCP-servers** (Settings → MCP servers).
2. Add a server, type **STDIO**, and fill in the three fields the dialog shows, each with its own copy button:
   - **Command**: the app's executable, as in the JSON above.
   - **Arguments**, one per line: the path of `cli.mjs`, then `mcp`.
   - **Environment**: `ELECTRON_RUN_AS_NODE=1` in the installed app. Outside it (a development run) the field is empty and stays empty.
3. Ask ChatGPT to edit your video.

Each tab ends in a status line (**Claude is gekoppeld** / **ChatGPT is gekoppeld**) that turns on once that app has connected to the open project. The texts in the editor that say who is at work (**Claude is bezig**, the progress card) use the name of the app that is connected, and **de AI** (the AI) when it is not known.

### Seeing the AI app at work

You do not need an API key to use Claude or ChatGPT with Lynk Motion. Once an AI app is connected over MCP, the chat panel shows it. What the panel shows depends on whether there is a key and whether an app is connected:

| API key | AI app connected | The panel shows |
|---|---|---|
| no | no | **Koppel Claude of ChatGPT** with a **Koppelen** button that opens the connect dialog, and a smaller **Of vul een API-sleutel in** that opens **Instellingen › AI-assistent**. |
| no | yes | **Verbonden met ChatGPT** (or Claude, or the app's own name), a button **Open ChatGPT**, the rows below, and **Typ je vraag in de ChatGPT-app.** in place of the text field. Lynk Motion cannot answer from its own chat here: MCP lets the AI app drive Lynk Motion, not the other way round. |
| yes | no | The chat as before. |
| yes | yes | The chat, with the AI app's rows between the messages by time and marked with its name, and a small **Verbonden met …** line with the open button above the text field. |

The rows say what the AI app does on the open project, in plain Dutch or English: **Transcribeert video.mp4**, **3 bewerkingen toegepast**, **Bekijkt beeld op 0:12**, **Exporteert de video**. A row that failed ends in **(mislukt)**. They come from the tool and a few details such as a file name, never from the arguments themselves. The progress card next to the video stays as it is. When the editor needs a name for who is working (**Claude is bezig**, the progress card, the handover screen), it uses the connected app, or the provider of your key for the in-app chat, and **de AI** when it does not know.

How it works: each `lynk mcp` process notes who is connected in a small file in `mcp-clients` in the user settings folder (`LYNK_CONFIG_DIR` changes it), once the AI app has said hello. It refreshes the file every 30 seconds and removes it when it exits. A process that crashed leaves its file behind, so the studio ignores a file whose process is gone or that has not been refreshed for 90 seconds, and never shows **Verbonden met …** for it. The Claude desktop app and ChatGPT are recognised by the name they give in the handshake; any other client (Claude Code, Codex, Cursor) is shown under its own name, trimmed to 40 characters, and has no open button. What the AI app does goes to `.cache/activity.jsonl` in the project, one line per start, finish or failure of a tool call. The file keeps its last 200 lines, and a line that is half written (two AI apps writing at once) is skipped while the rest still shows.

**Open Claude** and **Open ChatGPT** work in the desktop app only. On a Mac they open the installed app by its bundle id. On Windows, Claude is opened from `%LOCALAPPDATA%\AnthropicClaude\claude.exe` when it is there; ChatGPT, or an app that is not found, opens the website (claude.ai, chatgpt.com) in your browser. In the browser studio (`lynk studio`) the button is a link to the website.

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
pnpm --filter @lynkmotion/desktop dist:win   # on Windows
pnpm --filter @lynkmotion/desktop dist:mac   # on an Intel Mac: the universal app
```

`fetch-tools` runs on Windows and macOS. On Windows it downloads the pinned FFmpeg and whisper.cpp builds and checks their SHA-256 against `PINNED` in `apps/desktop/scripts/fetch-tools.mjs`. On macOS, where neither project publishes a build, it compiles FFmpeg (with x264) and whisper.cpp from the source pinned in `PINNED_SOURCE`, linked so they need nothing but macOS itself, once for each architecture of the universal app; that takes about ten minutes per architecture and needs an Intel Mac with the Xcode command line tools, CMake, pkg-config and nasm. `fetch-tools --arch x64` or `--arch arm64` builds one of the two. Both install the Chromium headless shell that matches playwright-core. The installers land in `apps/desktop/release`. On Linux, `fetch-tools --from-system` links your own tools instead and `dist:dir` builds an unpacked app, which is enough to test the packaging.

The desktop tests are part of `pnpm test`: `apps/desktop/test/app.e2e.test.ts` drives the real app with Playwright (under Xvfb on Linux), `cli.test.ts` runs the bundled CLI the way an installed copy does, and `packaging.test.ts` checks the installer and updater settings.

To update a bundled tool on Windows, change its `url` and `version` in `PINNED`, set `sha256` to an empty string, run the Release workflow by hand, and copy the hash it prints into `sha256`. For macOS, change the FFmpeg tarball and its SHA-256, or the x264 and whisper.cpp commits, in `PINNED_SOURCE`.

## Releasing

First set `"version"` in `apps/desktop/package.json` to the new version, for example `0.3.0`, and get that commit onto `main`. Then start the release in one of two ways.

**With git.** Tag the commit and push the tag:

```bash
git tag v0.3.0 origin/main
git push origin v0.3.0
```

The Release workflow creates a **draft** release with the Windows installer, the Mac `.dmg` and `.zip`, their `.blockmap` files, `latest.yml` and `latest-mac.yml`. Check the draft on GitHub, edit the notes, and publish it.

**On GitHub's website.** Under **Releases**, choose **Draft a new release**. Type `v0.3.0` as the tag, pick **Create new tag: v0.3.0 on publish** with target `main`, write the title and notes, and click **Publish release**. Publishing starts the Release workflow, which adds the files to your release and leaves its title, notes and status alone. Saving the release as a draft starts nothing, so nothing is built until you publish.

Either way, the workflow (`.github/workflows/release.yml`) builds the Windows installer on Windows and the universal Mac app on an Intel Mac, and smoke-tests each packaged app with the system FFmpeg and Chromium out of reach: it creates a project, imports media (with face detection), transcribes it with the bundled whisper.cpp and exports an MP4. Only when both pass are the files attached, by one job, so the two builds never race to create the release. Installed apps pick up a release once it is published and has its files, on their next start. With the website route that is about 10 minutes after you click Publish.

The workflow stops when the tag does not match the version in `package.json`. A release published on the website then stays without files: delete the release and its tag, fix the version, and publish again. Started by hand (**Actions → Release → Run workflow**), the workflow builds and tests without touching any release and keeps the installers as run artifacts.

The workflow never replaces files a release already has: once a release has both `latest.yml` and `latest-mac.yml`, later runs for that tag stop straight away. Never change or delete those files by hand either: installed apps compare against `latest.yml` and the blockmap to download only what changed.

## The universal Mac build

The Mac download is one universal app for Apple silicon and Intel Macs. It is built on GitHub's Intel Mac runner, because GitHub had no Apple silicon runner for this repository.

**How it is made.** `fetch-tools` builds the tools twice, into `apps/desktop/vendor/tools/darwin-x64` and `apps/desktop/vendor/tools/darwin-arm64`. The x64 slice is built natively. For the arm64 slice, x264 and FFmpeg are cross-compiled with `-arch arm64` (FFmpeg with `--enable-cross-compile`), and whisper.cpp with `CMAKE_OSX_ARCHITECTURES=arm64`, so it uses NEON, Metal and Accelerate. Both FFmpeg builds have the VideoToolbox H.264 encoder (`h264_videotoolbox`), and the script stops when one does not. The arm64 Chromium headless shell is Playwright's mac-arm64 build, as the x64 one is its mac-x64 build. Nothing is downloaded prebuilt apart from Chromium. The script checks each binary with `lipo -archs` (its own architecture only) and `otool -L` (only `/usr/lib` and `/System`).

electron-builder then builds the app for x64 and for arm64 and merges the two into one with `@electron/universal`: Electron's own binaries become universal binaries. Both builds carry the same `tools` folder, so `x64ArchFiles` and `singleArchFiles` in `electron-builder.json` cover `Contents/Resources/tools/**`, and the merge keeps both slices as they are. The files are `Lynk-Motion-<version>-universal.dmg` and `Lynk-Motion-<version>-universal.zip`, and `latest-mac.yml` points at the zip, so every Mac updates from the same file. The app is signed (ad hoc without a Developer ID) after the merge, the tools included.

**How to check it.** On a Mac, `lipo` shows the architectures of each binary:

```bash
app="/Applications/Lynk Motion.app"
lipo -archs "$app/Contents/MacOS/Lynk Motion"                             # x86_64 arm64
lipo -archs "$app/Contents/Resources/tools/darwin-arm64/ffmpeg/ffmpeg"    # arm64
lipo -archs "$app/Contents/Resources/tools/darwin-x64/ffmpeg/ffmpeg"      # x86_64
otool -L "$app/Contents/Resources/tools/darwin-arm64/ffmpeg/ffmpeg"       # only /usr/lib and /System
codesign --verify --deep --strict "$app"
```

The Release workflow runs these checks on every build. Its smoke test then runs the x64 slice, because the runner is an Intel Mac: it imports, transcribes and exports, and the log shows the encoder the export used (`export encoder: h264_videotoolbox`, or `libx264` with the reason when VideoToolbox could not start).

**How the slice is chosen.** The app and the bundled `lynk` pick the tools by the architecture they run as (`toolsDir` in `apps/desktop/src/paths.ts`): `darwin-arm64` on Apple silicon, `darwin-x64` on an Intel Mac. When you open the app with Rosetta (**Get Info → Open using Rosetta**), it runs as x64 and uses the x64 slice; that works, only slower. If a tool of the slice is missing, the app does not start: it shows which file is missing (for example `…/tools/darwin-arm64/ffmpeg/ffmpeg`) and asks you to download the app again. It never falls back to tools installed elsewhere on the Mac, unless you point it at one yourself: a tool whose variable you set (`LYNK_FFMPEG`, `LYNK_FFPROBE`, `LYNK_CHROMIUM_PATH` or `LYNK_WHISPER_BIN`) may be missing from the app. `lynk` names the missing file in the terminal and exits.

**Testing on Apple silicon.** The arm64 slice cannot run in CI, which has only the Intel runner. Lars tests it first on a real Apple silicon Mac: install the universal dmg, import a video, transcribe it and export it, and check in **Activity Monitor** that Lynk Motion and `ffmpeg` show **Apple** under **Kind**, not **Intel**.

## Signing the Mac app

Without signing secrets the workflow signs the Mac app ad hoc: it runs after the **Open Anyway** step above, and it announces updates instead of installing them. With an Apple Developer account (Developer Program membership) add these repository secrets under **Settings → Secrets and variables → Actions**:

| Secret | What it is |
| --- | --- |
| `MAC_CSC_LINK` | A **Developer ID Application** certificate with its private key, exported from Keychain Access as `.p12` and encoded with `base64 -i cert.p12` |
| `MAC_CSC_KEY_PASSWORD` | The password you gave the `.p12` |
| `APPLE_ID` | The Apple ID of the developer account |
| `APPLE_APP_SPECIFIC_PASSWORD` | An app-specific password for that Apple ID, made at account.apple.com |
| `APPLE_TEAM_ID` | The team ID shown under Membership details at developer.apple.com |

With the first two the app is signed with hardened runtime; with all five it is notarized as well, so it opens without any warning and installs its own updates. A Mac that has an ad hoc build installed does not update itself to a signed build: install the first signed version by hand.

## When a reply fails

The chat names what went wrong in plain words, and none of these messages contains your key. **Je sleutel werkt niet** (the key does not work), no credit left, too many requests, overloaded and no connection each say what to do. Three more are new in 0.3.1:

- **De aanbieder weigert dit verzoek, bijvoorbeeld door een VPN of een land waar de dienst niet beschikbaar is. Je sleutel is bewaard.** (The provider refuses the request, for example because of a VPN or a country where the service is not available. Your key is saved.) The provider answered with 403. The key is fine and stays saved; Settings gives the same message when the key check is refused this way.
- **De AI bleef dezelfde stap proberen zonder resultaat en is gestopt.** (The AI kept trying the same step without a result and stopped.) The assistant stops a reply when the model makes the same failing tool call, same tool and same input, three times in a row.
- For an error the app does not recognise, the chat shows its usual **kon dit verzoek niet aannemen** text and a **Details** toggle with the HTTP status, the provider's error type and its message, at most 300 characters. Anything that looks like a key (`sk-…`, `sk-ant-…`, long token-like strings), your own key and any `Bearer` value are replaced by `•••` before they leave the server process. The details exist only in the live reply: `.cache/chat.json` keeps the error code, never the details.

## Safety filters

The providers' safety filters can refuse or flag transcripts on sensitive topics. When Claude or ChatGPT in the app declines such a video, the reply says so and your key is kept. The alternative is the MCP route: connect another AI app (Settings, AI-assistent) and let it edit the video from outside, under that app's own rules.
