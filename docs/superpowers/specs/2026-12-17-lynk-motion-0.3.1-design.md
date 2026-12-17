# Lynk Motion 0.3.1 — design

Status: approved by Lars (17 December 2026); builder check done and folded in.

## Intent

0.3.1 makes Lynk Motion more useful without making it harder to use. Casual creators stay the
main audience; professional editing (shortcuts, trim tools, masks, colour) is 0.4.0.

Four threads:

1. **AI without API costs.** People who use Claude or ChatGPT through their subscription (the MCP
   route) should see in the app that their AI app is connected, watch what it does live, and jump
   to it with one click. Today the chat panel only works with an API key and says nothing about MCP.
2. **Better information for the AI.** The agent edits better when it knows where shots change,
   how loud things are, where the beat falls and where people speak. Three audio tools for the
   person follow from the same data: music that dips under speech, even loudness, and noise removal.
3. **A sweep of the codebase** for bugs, speed and security, including hardening of the in-app
   assistant (blocked requests, stuck loops, unclear errors).
4. **Finishing work already started**: Compatibele weergave (Windows), ChatGPT in the connect
   dialog, a better transcription default, and the first published release.

## Goals

- G1. Without an API key, the chat panel is still useful: it offers to connect Claude or ChatGPT,
  and once one is connected it shows "Verbonden met <naam>", a live list of what the AI does in the
  open project, and a button that opens that AI app.
- G2. With an API key and a connected AI app, both appear in one panel.
- G3. The agent's context shows scene cuts and, for music, the tempo and beats, in timeline time.
- G4. Per clip: "Zachter bij spraak", "Gelijk niveau" and "Ruis weg". Preview and export sound the
  same.
- G5. The timeline shows scene cuts on video clips and beats on audio clips as subtle ticks.
- G6. The assistant tells blocked requests (VPN, region) apart from a bad key, stops itself when it
  repeats the same failing step, and shows unknown provider errors in plain Dutch with details.
- G7. Bugs, slowness and security gaps found in the sweep are fixed, each with a test.
- G8. Version 0.3.1, released through GitHub Releases so installed apps update themselves
  (Windows installs updates; the unsigned Mac app announces them).

## Non-goals

- Typing in the app's chat and having the ChatGPT or Claude app answer. MCP lets the AI app drive
  Lynk Motion, not the other way round; MCP "sampling" is not supported by those apps.
- Using a claude.ai or ChatGPT login inside Lynk Motion (Anthropic forbids it for third-party apps;
  OpenAI's terms are unclear). Rejected by Lars (option C).
- Professional editing features: shortcuts, ripple/roll/slip, masks, colour, multicam (0.4.0).
- Snapping to beats or scene cuts while dragging (0.4.0).
- An Apple Developer certificate (Lars decides separately; without it the Mac app keeps announcing
  updates instead of installing them).

## Anti-goals

- The UI gets busier for casual users. New controls are three switches in the inspector's audio
  section and faint ticks on the timeline, nothing more.
- Preview and export sound different. Every audio feature computes its gain once, in shared code,
  and both use it.
- A key leaks. **Verbatim rule:** "API keys must never reach the page, `localStorage`, logs,
  `project.json`, `.cache/chat.json` or error messages. Model calls run in the server process."
  The new error details are redacted and are never saved.

## Constraints

- Platforms: macOS (universal) and Windows; Linux CI. Electron 39, Node 22, pnpm monorepo, vitest,
  zod, React 19 + zustand.
- No new native modules and no new ML model downloads. Beats are found in TypeScript; denoise and
  loudness use the bundled FFmpeg.
- UI strings in nl and en (`apps/studio/src/strings`); Dutch first. Design tokens only
  (`apps/studio/src/theme/tokens.css`).
- Existing projects open unchanged: new schema fields are optional with defaults that keep today's
  sound.
- TDD for every behaviour change; CI green on Linux and Windows.

## Approaches (chosen with Lars)

**Chat without a key.**
- A. Connected view: show which AI app is connected, its live activity, and an "Open" button
  (**chosen**).
- B. Keep the text box and copy the question to the AI app (rejected: one extra step per question).
- C. Use the person's own Claude/ChatGPT login in the app (rejected: terms).

**Music under speech.**
- a. A setting on the music clip; the app computes where speech is from transcripts and silences,
  and preview and export use the same envelope (**chosen**).
- b. A sidechain compressor in the export (rejected: the preview would sound different).
- c. The agent writes volume keyframes (rejected: many points, and they go stale after every cut).

**Loudness and noise.** Per-clip switches. Gain from the loudness already measured at import;
noise removal renders a cleaned audio file once, which both preview and export play (**chosen**).

**Beats and scenes.** Scene cuts and loudness are already measured at import; only the times reach
the agent and the timeline. Beats are a new analysis step for audio assets, in TypeScript, on the
PCM the analysis already decodes (**chosen**).

**Errors.** Unknown provider errors: Dutch text plus collapsible "Details" with code, status and
the provider's message, redacted (**chosen by Lars**; alternative was the fixed text only).

## Design

### 1. Compatibele weergave (done)

Commit 1412969 on `claude/clever-keller-kck4h2`: a Windows-only setting that starts Chromium with
`disable-direct-composition`, against displays going black when the app opens or closes
(DisplayLink). Waits for Lars's Windows test; no further work unless the test fails.

### 2. Transcription default (waits for Lars's test)

Lars tests `LYNK_WHISPER_MODEL=large-v3-turbo` through the ChatGPT MCP config, with language `nl`.
Depending on that result: the default local model becomes `large-v3-turbo` (or its quantised
`large-v3-turbo-q5_0`), and the transcription language gets a setting (Instellingen → Algemeen:
"Taal van gesproken tekst": Automatisch / Nederlands / Engels, default Automatisch) that the CLI,
MCP and the in-app assistant use when a call passes no language. The model choice and the default
language are Lars's decision after the test; the plan keeps this task last among the features so it
can wait.

### 3. ChatGPT in the connect dialog

`ConnectDialog` ("Claude koppelen") becomes "AI-app koppelen" with two tabs, Claude and ChatGPT.
Claude keeps today's steps and JSON. The ChatGPT tab shows on macOS and Windows; Lars checks in the
first test build whether the Windows ChatGPT app can add STDIO servers, and if not the tab is hidden
on Windows before the release (Lars, after the check). ChatGPT gets the steps that worked on Lars's Mac: in the
ChatGPT app, Settings → MCP-servers → add, type STDIO, and three copy fields (command, arguments one
per line, environment `ELECTRON_RUN_AS_NODE=1`) filled from the same launch data as the Claude JSON
(`agentConfigFor` in `apps/desktop/src/agent.ts`). `docs/desktop.md` gets the same section.

### 4. Connected view

**Who is connected.** `lynk mcp` reads the client's name from the MCP handshake (the SDK's
`getClientVersion()` once initialised) and classifies it against a list of known names: the Claude
desktop app → `claude`, the ChatGPT app → `chatgpt`; anything else (Claude Code, Codex, Cursor, …)
→ `other`, shown with a readable name where known ("Claude Code") or the raw name (trimmed, at most
40 printable characters). Only `claude` and `chatgpt` get an Open button. *(Builder's call, after the
check: matching on "contains claude" would send Claude Code users to the desktop app.)* It writes `<userConfigDir>/mcp-clients/<pid>.json`
`{ client, name, pid, at }` and removes it on exit. A file whose pid is gone does not count (same
liveness rule as `current-project.json` in `apps/cli/src/current.ts`). The studio server reads the
folder and tells the page which AI apps are connected (the most recently started one first);
it re-reads when the folder changes. The exact name ChatGPT sends is verified in the first build on
Lars's Mac; if it matches neither pattern, the classification list is extended.

**What it does.** For every tool call on a project, the MCP process appends a line to that
project's `.cache/activity.jsonl`: `{ at, client, tool, status: 'start' | 'done' | 'error', label }`.
`label` is a short Dutch-neutral key plus parameters (for example `{ key: 'transcribe', media:
'video.mp4' }`, `{ key: 'ops', count: 3 }`), never raw tool arguments. The file keeps the last 200
lines (trimmed when it passes 400). The studio server watches it the way it watches
`.cache/progress.json` and broadcasts new lines; the page renders them as rows in the chat panel
("Transcribeert video.mp4", "3 bewerkingen toegepast", "Bekijkt beeld op 0:12"). Rows older than
the panel's open session are loaded once (the last 50). The progress card next to the video stays
as it is.

**Chat panel states.**

| Key | AI app connected | Panel |
|---|---|---|
| no | no | Two buttons: "Koppel Claude of ChatGPT (met je abonnement)" opens the connect dialog; smaller "Of vul een API-sleutel in" opens Instellingen → AI-assistent. |
| no | yes | Header "Verbonden met ChatGPT" (or Claude, or the raw name), button "Open ChatGPT", the activity rows, and in place of the composer the line "Typ je vraag in de ChatGPT-app". |
| yes | no | Today's chat. |
| yes | yes | Today's chat; activity rows from the AI app appear between the messages by time, marked with that app's name; a small "Verbonden met …" line with the Open button sits above the composer. |

The tool-rail label shows the key's provider when there is a key, otherwise the connected app's
name, otherwise "AI".

**Claude-only wording elsewhere.** Today several places assume the MCP client is Claude ("Claude is
bezig", "Claude was klaar om …", the handover "Claude bewerkt je video", "Notitie voor Claude", the
connect dialog's "Claude is gekoppeld"). They follow who is doing the work: progress reported over
MCP names the connected app (the most recently started one when there are several), progress from
the in-app assistant names the key's provider, and "de AI" is used when nobody is known
("Notitie voor de AI"). The connect dialog's "gekoppeld" line uses the presence folder for the app
of the open tab. The studio's existing `connected` flag (an MCP edit came in) stays only for its
timing use in `store.ts`; names and presence come from the new folder. *(Builder's call, after the
check.)*

**Open button.** Desktop only, through a trusted IPC call `lynk:open-ai-app` with `'claude' |
'chatgpt'`. macOS: open the installed app by bundle id; Windows: open the installed app if it can
be found, else the website (https://claude.ai, https://chatgpt.com). In the browser studio
(`lynk studio`) the button is a link to the website. How to find and open each app per platform is
left to the builder, verified on Lars's machines.

### 5. Audio features

New optional fields on video and audio clips (`packages/core/src/schema/clips.ts`), set with the
existing `clip.update` op:

- `duckUnderSpeech: number | null` — dB to lower this clip while someone speaks on another clip,
  −30..0, default null (off). The inspector switch "Zachter bij spraak" sets −12.
- `normalize: boolean` — default false. Gain = clamp(−14 − integrated LUFS of the source, −12,
  +12) dB, from the analysis loudness; no loudness measured → no gain.
- `denoise: boolean` — default false.

**Speech regions** are computed in `packages/core` from the timeline: word spans of the transcripts
of every other audible clip (mapped to timeline time with the mapping in `transcript.ts`), merged
when the gap is under 0.4 s; for an audible video clip without a transcript, its non-silent ranges
from the analysis. The ducking gain is a piecewise-linear envelope (ramp down 0.15 s before speech,
up over 0.4 s after) returned as breakpoints by one pure function, used by preview and export.

**Preview** routes each media element through Web Audio (`MediaElementAudioSourceNode` →
`GainNode`), so gains above 1 work (this also fixes the existing bug that the preview caps a clip at
100% while the export allows 400%). Gain per tick = volume × fades × normalize × duck envelope.

**Export** (`packages/engine/src/export/audio.ts`) applies the same product: normalize as a fixed
`volume`, ducking as a time-varying volume from the same breakpoints. The export's existing master
stage stays as it is: two-pass `loudnorm` on the whole mix, −14 LUFS, −1 dBTP, on by default
(`export/index.ts`, `presets.ts`). No extra limiter. Per-clip "Gelijk niveau" is about evening out
clips against each other; the master stage sets the final level. *(Builder's call, after the check:
the preview gets no master stage, as today; parity covers the per-clip gains.)* Preview and export
must agree within 0.5 dB on the per-clip gain at sampled times (a test checks the breakpoints both
sides use, not the audio).

**Denoise** renders `<project>/.cache/denoised/<mediaId>.m4a` once with FFmpeg's `afftdn`, in the
background like proxies, when a clip with `denoise` first needs it. Preview plays that file as the
clip's audio (the video element muted); export reads it in place of the source audio. Until it is
ready the original audio plays and the inspector shows "Ruis wordt verwijderd…".

**Inspector**: the audio section of a selected video or audio clip gets three switches with one-line
explanations. Nothing else in the UI changes.

### 6. Scenes and beats

**Scenes** are already in the analysis (`scenes`, source seconds). The agent context lists, per
visual clip on the timeline, the scene cuts inside the clip in timeline time (at most 20 per clip,
then "and N more").

**Beats**: a new analysis step for audio assets only (`kind === 'audio'`, in practice music
files); video assets get no beats. On the mono PCM the analysis
already decodes, compute an onset-strength curve, estimate the tempo (60–200 BPM) and track beats
(for example the dynamic-programming beat tracker). Store `beats: number[]` (source seconds) and
`bpm?: number` in the analysis; existing analyses without `beats` get the step run once in the
background when the project opens. The context lists, per audio clip, the bpm and the beats inside
the clip in timeline time (at most 64, then "and N more").

**Timeline**: faint ticks on video clips at scene cuts and on audio clips at beats, drawn only when
ticks are at least 4 px apart at the current zoom.

The engine's beat tracker is tested on synthetic click tracks at known tempos (90, 120, 128 BPM):
tempo within 2 BPM, beats within 30 ms.

### 7. Assistant hardening

- A 403 from either provider (permission or region) becomes a new code `blocked`, not `invalid`. The
  key is kept. Message: "De aanbieder weigert dit verzoek, bijvoorbeeld door een VPN of een land
  waar de dienst niet beschikbaar is. Je sleutel is bewaard." The key check maps it the same way.
- The loop stops a reply with code `stuck` when the model makes the same failing tool call (same
  tool name and the same input JSON, canonicalised) three times in a row: "De AI bleef dezelfde stap
  proberen zonder resultaat en is gestopt."
- For `failed` (an error the app does not recognise) the chat shows the Dutch text plus a collapsible
  "Details": the HTTP status, the provider's error type or code, and its message, at most 300
  characters, with redaction: the current key, anything that looks like a key (`sk-…`, `sk-ant-…`,
  long base64-like tokens) and the `Authorization` value are replaced by `•••`. Details live only in
  the live reply; `.cache/chat.json` stores the code, never the details. A test feeds a provider
  error whose message contains the key and checks it never reaches the page event, the log or the
  chat file.
- `docs/desktop.md` gets a short note: providers' safety filters can refuse or flag transcripts on
  sensitive topics; the MCP route is the alternative.

Already in place and kept: official SDKs, `maxRetries: 2` with the SDK's backoff, 30 tool rounds
per reply, refusal fallback, keys encrypted with the OS keychain (not saved when encryption is
unavailable), no key bundled in the app.

### 8. Codebase sweep

One reviewer per area (core, engine and renderer, CLI and server, studio, desktop), each looking
for bugs, slowness and security gaps with a concrete failure scenario. Every finding is verified
before it is fixed; each fix gets a test that fails first. A finding that changes behaviour a
person would notice goes to Lars before it is fixed. Already known: the preview gain cap (fixed by
section 5).

### 9. Release

0.3.1 is released only once everything in this document is decided and built, including section 2
(the transcription default) and every sweep finding Lars has to decide (Lars, after the check: the
release waits rather than leaving parts for a later version).

Version 0.3.1 in `apps/desktop/package.json` (and the packages that carry the version). Docs:
`docs/desktop.md`, the agent playbook (new clip fields, context lines), `docs/screenshots/VERSCHILLEN.md`
(Dutch, for Lars). Lars publishes v0.3.1 on GitHub Releases; the release workflow attaches the
installers and update files. A Windows install of 0.3.0 should then update itself to 0.3.1.

## Left to the builder

- How the MCP SDK exposes the client name after the handshake, and the folder watching details.
- The exact ramps' implementation in FFmpeg (expression or segments), as long as both sides use the
  same breakpoints.
- The beat-tracking algorithm's details within the accuracy targets.
- Tick styling within the design tokens; the icons and exact layout of the connected header.
- Finding and opening the Claude and ChatGPT apps per platform.
- The order of work, except that section 2 waits for Lars and the sweep comes after the features.
