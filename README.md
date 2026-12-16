# Lynk Motion

Lynk Motion is a video editor for short social content: reels, TikToks, Shorts and LinkedIn clips. It is built so an AI agent can open a project, understand it from text, and make good edits straight away, while people keep a normal editor with a timeline, a viewer and a transcript they can correct by hand.

You can ask an AI to edit for you in two ways: in the chat inside the app, with Claude or ChatGPT and your own API key (see [The AI chat in the app](#the-ai-chat-in-the-app)), or from an AI app outside Lynk Motion through MCP (see [Using it with an AI agent](#using-it-with-an-ai-agent)). Lynk Motion itself contains no AI model and sells no AI use.

The idea behind it: **the edit is data**.

- A project is a folder with one readable `project.json`. Its schema is strict and documented in [docs/reference](docs/reference/).
- Media is analysed once on import into text an agent can read: a word-level transcript, silences, scene changes, loudness.
- Every change goes through the same small set of validated operations, whether it comes from a mouse drag in the studio, the CLI, the MCP server or HTTP. A batch of operations is atomic and is one undo step. Errors name the failing op, the field and a fix.
- An agent never has to watch the video. It reads the context, applies ops, renders a still or a contact sheet to check its work, and exports.

What you can make with it in v0.3:

- Jump cuts: remove silences in one op, or cut by deleting words from the transcript.
- Captions from the transcript in six styles (word pop, karaoke, highlight box, one word at a time, plain subtitles, minimal), editable word by word.
- Landscape footage in a vertical frame: fill, fit on a blurred copy or a colour, stacked halves, or a crop that follows a speaker's face. Faces are found on import by a model that runs offline in the bundled browser; nothing is uploaded.
- On-canvas handles in the studio for moving, scaling, rotating and cropping, with snapping and a zoomable viewer.
- Animated text, images and shapes: keyframes on position, scale, rotation, opacity and filters, plus 25 animation presets and seven transitions.
- Motion-graphic templates: lower third, title card, call to action, progress bar, highlight box.
- Three.js scenes as clips, built in or your own file.
- Unlimited video and audio tracks, chroma key, and people cut-out through remove.bg (images) or Replicate video matting.
- H.264 exports tuned per platform: TikTok, Instagram Reels and Feed, YouTube Shorts and YouTube, LinkedIn, X, WhatsApp. Loudness is normalised to −14 LUFS.

## Desktop app (Windows and macOS)

Download `Lynk-Motion-Setup-<version>.exe` (Windows) or `Lynk-Motion-<version>-universal.dmg` (Mac; one app for Apple silicon and Intel Macs) from the [latest release](https://github.com/studiolynknl/lynkmotion/releases/latest). The app includes FFmpeg, Chromium and whisper.cpp, so you need nothing else. On Windows it updates itself when a new release is published. Neither app is code-signed yet: on Windows, when SmartScreen warns, choose **More info** and then **Run anyway**; on a Mac, allow it once under **System Settings → Privacy & Security → Open Anyway**. Until the Mac app is signed it announces new versions instead of installing them.

The Mac download is one universal app: the same file installs on Apple silicon and on Intel Macs, and each runs its own native build of the app and its tools.

**Help → Connect an AI agent** in the app gives you the MCP configuration for Claude or another agent. Installing, updates, the bundled `lynk` command and how to make a release are described in [docs/desktop.md](docs/desktop.md).

## The AI chat in the app

Open a project and the first screen asks **Wat wil je maken?** (**What do you want to make?**). Add your footage, type what you want, for example "Make this into an Instagram Reel with captions and calm music", and choose **Beginnen** (**Start**). The AI makes a plan, shows its steps in the chat and edits the video while you watch. When it is done, the editor opens. **Zelf beginnen** (**Start myself**) skips the AI and opens the editor straight away.

In the editor the chat stays on the left: the first item of the tool rail, labelled Claude or ChatGPT, shows or hides it. Ask for changes there. Each reply that changed the video has an **Ongedaan maken** (**Undo**) button, which undoes that whole reply as long as nothing changed after it. While the AI works you can stop it; the edits it made so far stay.

The AI uses the same tools as an MCP agent (see [AGENTS.md](AGENTS.md)), and its edits show up live and can be undone like any other edit.

**Bring your own key.** The chat works with an API key from Anthropic (Claude) or OpenAI (ChatGPT). Choose the provider and paste the key in **Instellingen** (**Settings**), tab **AI-assistent** (**AI assistant**); the start screen of the desktop app has a settings button too. There is no account login: a Claude or ChatGPT subscription does not work here, only an API key. **Waar vind ik mijn sleutel?** (**Where do I find my key?**) opens the provider's key page.

- **Cost.** The provider bills each use to your own account with them. Lynk Motion charges nothing and sees no payment. What a video costs depends on the provider's prices and how much the AI does.
- **Your key stays on your computer.** The desktop app encrypts it with the operating system's keychain. In the browser (`lynk studio`) the server keeps it in `keys.json` in your user settings folder, readable only by you; `ANTHROPIC_API_KEY` and `OPENAI_API_KEY` win when they are set. The page never receives the key: the model calls run in the Lynk Motion server process. The key never goes into the project folder, the chat history or a log.
- **What is sent.** Your messages, a text description of the project (the transcript, the clips and their times) and the frames the AI renders to check its work go to the provider you chose. On a long project the AI reads the transcript a part at a time, so one request stays under about 60,000 tokens. Your video files are not sent to it. (Media goes to a transcription or cut-out provider only when you or the AI use one; see [Providers and keys](#providers-and-keys).)

The conversation is kept per project, in `.cache/chat.json`. [docs/desktop.md](docs/desktop.md#settings) describes the settings in more detail.

The rest of this README is about running Lynk Motion from source, on Windows, macOS or Linux.

## Requirements

- Node.js 22 or newer and pnpm 10 (`corepack enable` gives you pnpm).
- FFmpeg 6 or newer with libx264 on your `PATH`, or set `LYNK_FFMPEG` and `LYNK_FFPROBE`.
- Chromium for rendering exports and stills: run `pnpm setup:browser` once, or point `LYNK_CHROMIUM_PATH` at a Chrome or Chromium binary.
- For transcription, one of: local whisper.cpp (`pip install pywhispercpp`, or `LYNK_WHISPER_BIN` + `LYNK_WHISPER_MODEL`), or an API key for OpenAI, Deepgram or ElevenLabs. You can also import an existing `.srt`, `.vtt` or `.json` transcript.

## Quick start

```bash
git clone https://github.com/studiolynknl/lynkmotion.git
cd lynkmotion
pnpm install
pnpm setup:browser
pnpm build
```

`pnpm build` builds the studio UI, which is also the page that renders export frames. The Node code runs from TypeScript source; it has no build step.

Create a project, bring in a video and transcribe it:

```bash
pnpm lynk init my-reel --name "My first reel"
pnpm lynk import my-reel ~/Videos/talking-head.mp4
pnpm lynk transcribe my-reel all
```

Open the studio (http://127.0.0.1:4310):

```bash
pnpm lynk studio my-reel
```

Or let an agent work on it. Read the project the way an agent does:

```bash
pnpm lynk context my-reel --words
```

To use the CLI as plain `lynk`, link it once with `pnpm link --global` from `apps/cli`, or add an alias for `node <repo>/apps/cli/bin/lynk.mjs`. The examples below use `lynk`.

[examples/build-a-reel.sh](examples/build-a-reel.sh) goes from a raw video to a captioned, cut and exported reel with the CLI alone.

## Using it with an AI agent

Besides the chat in the app, AI agents outside Lynk Motion can use it through MCP or through the CLI. Start with [AGENTS.md](AGENTS.md): it explains the workflow, the tools and the rules, and it links the [editing playbook](docs/agents/editing-playbook.md) with worked examples of good social edits.

To add the MCP server to Claude Code:

```bash
claude mcp add lynk -- node /absolute/path/to/lynkmotion/apps/cli/bin/lynk.mjs mcp /absolute/path/to/my-reel
```

Other MCP clients take the same command: `node apps/cli/bin/lynk.mjs mcp [project-dir]` over stdio.

When the studio is open, edits from an agent appear in it live, and you can undo them there. The undo history is shared between the studio, the CLI and MCP.

## CLI

| command | what it does |
|---|---|
| `lynk init <dir>` | Create a project folder (`--name`, `--width`, `--height`, `--fps`). |
| `lynk import <dir> <files...>` | Copy media in, probe it and analyse it: proxy, filmstrip, waveform, silences, scene changes, loudness, faces (`--no-faces` skips them). |
| `lynk analyze <dir> [mediaId]` | Run the media analysis again. `--faces` reruns only face detection. |
| `lynk transcribe <dir> <mediaId\|all>` | Word-level transcript (`--provider`, `--language`), or import one with `--from file.srt`. Keeps an existing transcript unless `--force`. |
| `lynk context <dir>` | Compact Markdown overview of the project for an LLM. `--words` lists every word id. |
| `lynk project <dir>` | Print `project.json`. |
| `lynk ops <dir> '<json>'` | Apply an atomic batch of ops. Also `--file ops.json` or `-` for stdin. |
| `lynk undo <dir>` / `lynk redo <dir>` | Undo or redo the last batch. |
| `lynk progress <dir> --steps "A\|B\|C" --current 0` | Tell the person your plan and advance the current step (`--done`, `--eta <seconds>`). Kept in `.cache/progress.json`, not in the project. |
| `lynk frame <dir> <time>` | Render one frame as PNG, exactly as the export will look. |
| `lynk sheet <dir>` | Contact sheet: a grid of frames with timecodes. |
| `lynk export <dir>` | Render and encode an MP4 (`--preset`, `--quality`, `--target-size`, `--range`, `-o`). |
| `lynk cutout <dir> <mediaId>` | Cut out the subject of an image or video through an API and import the result. |
| `lynk validate <dir>` | Check `project.json` against the schema and the timeline rules. |
| `lynk reference [section]` | The schema and ops reference, generated from the code. |
| `lynk presets` | Export platforms and quality levels. |
| `lynk providers` | Which transcription and cut-out providers are configured. |
| `lynk studio [dir]` | Open the editor in your browser, with live sync. |
| `lynk mcp [dir]` | Run the MCP server on stdio. Without a folder, the agent asks the person which project to edit: tools name the project open in the studio and refuse until the agent passes a project. |

Most commands take `--json` for machine-readable output. Times can be written as seconds (`1.5`), `"1.5s"`, a timecode (`"00:00:01:15"`) or `"m:ss.s"`.

## Export

Exports are H.264 High profile, yuv420p, tagged BT.709, AAC-LC 48 kHz, with `+faststart` so the video starts playing before it has fully downloaded. The encoder runs x264 `preset medium` with a quality target (CRF) and a bitrate cap, so simple footage gets a small file and busy footage keeps its detail:

| quality | CRF | max bitrate at 1080p30 |
|---|---|---|
| `small` | 23 | 5 Mb/s |
| `balanced` (default) | 20 | 8 Mb/s |
| `high` | 18 | 12 Mb/s |

The cap scales with resolution and frame rate. `--target-size 15` runs a two-pass encode that lands under 15 MB, which the `whatsapp` preset does by default. On a Mac the export uses the hardware encoder (VideoToolbox) instead, aiming at 65% of the bitrate cap and staying under the cap, and falls back to x264 when it cannot start; target-size exports always use x264. `--json` reports the `encoder` that ran. Frames are rendered by the same compositor that draws the studio preview, in parallel headless Chromium workers that each encode their part straight away, and the audio is mixed and loudness-normalised by FFmpeg.

## Providers and keys

| purpose | provider | configure with |
|---|---|---|
| transcription | whisper.cpp (local, offline) | `pip install pywhispercpp`, or `LYNK_WHISPER_BIN` + `LYNK_WHISPER_MODEL` |
| transcription | OpenAI | `OPENAI_API_KEY` (optional `OPENAI_BASE_URL`) |
| transcription | Deepgram | `DEEPGRAM_API_KEY` |
| transcription | ElevenLabs Scribe | `ELEVENLABS_API_KEY` |
| image cut-out | remove.bg | `REMOVEBG_API_KEY` |
| video cut-out | Replicate video matting | `REPLICATE_API_TOKEN` + `LYNK_REPLICATE_MATTING_VERSION` |

The AI chat in the app takes its key from **Instellingen › AI-assistent** (see [The AI chat in the app](#the-ai-chat-in-the-app)); in the browser, `ANTHROPIC_API_KEY` (Claude) and `OPENAI_API_KEY` (ChatGPT) win when they are set.

`LYNK_TRANSCRIBE_PROVIDER` picks the default transcription provider. Media is only sent to a provider when you ask for transcription or cut-out with it.

Face detection needs no provider or key. It runs MediaPipe's face detector (Apache-2.0, bundled with the studio build) in headless Chromium, on sampled frames: two a second for media up to ten minutes, one a second beyond that. In the studio it runs in the background after the rest of the analysis, so the preview comes first; `lynk import` and `import_media` wait for it, and `clip.reframe` and `layout.apply` wait for faces that are still being found. It uses the GPU on macOS (Metal) and Windows (Direct3D 11) and SwiftShader elsewhere, and runs next to exports rather than queuing behind them. Set `LYNK_FACES=0` to turn it off.

## Repository layout

```
packages/core       schema, ops, captions, transcript mapping, context and reference (pure TypeScript)
packages/renderer   frame evaluation and the Canvas2D/Three.js compositor (runs in the browser)
packages/engine     project store, FFmpeg, media analysis, providers, frame server, export (Node)
apps/cli            the lynk CLI, the studio HTTP/WebSocket server and the MCP server
apps/studio         the React editor; its render page draws export frames in headless Chromium
apps/desktop        the desktop app (Electron) for Windows and macOS: window, bundled tools, installers and updates
docs/reference      generated schema and ops reference
docs/agents         the editing playbook for agents
docs/desktop.md     the desktop app: installing, updates, agents, releases
examples            op batches, a custom Three.js scene and a CLI walkthrough
```

The design and its reasoning are in [docs/superpowers/specs](docs/superpowers/specs/2026-12-14-lynk-motion-design.md).

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md). Lynk Motion is MIT licensed, and every dependency has a permissive licence. FFmpeg is called as an external program and is never linked.
