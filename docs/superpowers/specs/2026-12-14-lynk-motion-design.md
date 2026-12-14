# Lynk Motion — Design (v0.1)

Status: approved direction (2026-12-14). Owner: Studio Lynk. Audience: anyone building on this repo, human or AI.

## 1. Intent

Lynk Motion is a video editor for short social content (reels, TikToks, shorts, LinkedIn clips) that contains **no AI itself**, but is built so that an AI agent can read a project and start editing immediately, and deliver high-quality edits: jump cuts, captions, animated text, animated images, small motion graphics, Three.js scenes, multi-layer compositions, and platform-ready H.264 exports.

Humans stay first-class: a professional editor UI with a real timeline (timecodes, tracks, drag/trim/split, snapping), a viewer, an inspector, and a transcript editor where wrong words can be corrected by hand.

The core idea: **the edit is data**. A project is one readable JSON file with a strict, documented schema. Media gets analysed once into readable "cheat sheets" (word-level transcript, silences, scene cuts, loudness). Every change, whether it comes from a mouse drag or from an agent, goes through the same small set of validated operations. So an agent never has to "watch" a video: it reads text, applies operations, looks at rendered stills to check its work, and exports.

## 2. Goals, non-goals, anti-goals

Goals (v0.1)
- AI-native project format + operation API, available via CLI, MCP server and HTTP.
- Token-efficient "context" view of a project for LLMs, plus still-frame and contact-sheet rendering so an agent can *see* its result.
- Media analysis on import: probe, proxy, filmstrip, waveform, silences, scene changes, loudness.
- Transcription through pluggable providers (local whisper.cpp, OpenAI, Deepgram) and import of SRT/VTT/JSON.
- Text-based editing: delete words → cut the video. Remove silences in one operation.
- Captions: plain subtitles and animated styles (word highlight / karaoke, word pop, one-word punch), generated from transcripts, editable word by word.
- Layers: unlimited visual and audio tracks; clip types video, audio, image, text, captions, shape, three.
- Animation: keyframes on transform/opacity, plus declarative presets (fade, slide, pop, zoom, Ken Burns, float, spin, typewriter, word-by-word…), transitions between clips.
- Three.js scenes as clips (built-ins + custom project scenes), deterministic by time.
- Cut-out: native chroma key; pluggable cut-out providers (remove.bg for images, Replicate video matting for video).
- Export via FFmpeg/libx264 with platform presets tuned for smallest size at top quality.
- Professional editor UI (dark, structured, timecoded), with undo/redo, keyboard shortcuts and live sync with agent edits.

Non-goals (v0.1)
- Multi-user cloud collaboration, accounts, hosting.
- Colour grading beyond basic filters; HDR; 10-bit; audio plugin chains.
- Mobile UI.
- An LLM inside the product.

Anti-goals (failure even if it "works")
- Preview and export look different.
- An agent has to guess: undocumented fields, silent failures, errors without a fix.
- Exports that platforms visibly degrade or that are needlessly large.
- A format only the app can understand.

## 3. Constraints

- Public MIT repo; every dependency must be permissively licensed (no Remotion). FFmpeg is used as an external program (system install), never linked.
- Local-first: runs on the user's machine; media never needs uploading (except to a chosen transcription/cut-out provider).
- Runtime: Node ≥ 22, pnpm, FFmpeg ≥ 6 with libx264, Chromium (via Playwright) for export rendering.
- Deterministic rendering: same project + same media ⇒ same frames.

## 4. Approaches considered

| | Approach | Trade-off | Verdict |
|---|---|---|---|
| A | Remotion as engine | Fastest to build, great animation; source-available licence, paid above 3 people (also for anyone reusing the public repo) | Rejected: licence vs. public repo |
| **B** | **Own engine: one TypeScript compositor draws preview in the browser and export frames in headless Chromium; frames piped to FFmpeg/x264; audio mixed by FFmpeg** | Fully MIT, total control over export; more upfront build | **Chosen** |
| C | FFmpeg filtergraph as compositor, separate preview | Fastest export; two implementations drift apart, keyframed animation painful | Rejected: preview ≠ export |

## 5. Architecture

```
┌──────────────┐  ops / context / frames   ┌─────────────────────────────┐
│ AI agent     │ ───── MCP (stdio) ──────▶ │                             │
│ (Claude etc.)│ ───── CLI `lynk` ───────▶ │  @lynkmotion/engine (Node)  │
└──────────────┘                           │  project store · analysis   │
┌──────────────┐  HTTP + WebSocket         │  providers · frame server   │
│ Studio UI    │ ◀──────────────────────▶  │  export (Chromium → FFmpeg) │
│ (React)      │                           └──────────────┬──────────────┘
└──────┬───────┘                                          │ files
       │ same renderer                                    ▼
┌──────▼──────────────┐                  project folder (project.json, media/,
│ @lynkmotion/renderer│                  transcripts/, analysis/, scenes/, exports/)
└──────▲──────────────┘
       │ pure data + ops
┌──────┴──────────────┐
│ @lynkmotion/core    │  schema (zod → JSON Schema) · ops · timeline math ·
└─────────────────────┘  captions · transcript mapping · context generator
```

Monorepo (pnpm workspaces, TypeScript, ESM):
- `packages/core` — isomorphic, no I/O. Zod schemas (project, transcript, analysis, ops) with descriptions that generate the reference docs and JSON Schema; the operation engine (validate → apply → new project, atomic batches); timeline math (frames, timecode, snapping); transcript→timeline word mapping; caption page building; the LLM context generator.
- `packages/renderer` — isomorphic evaluation + browser drawing. `evaluateFrame(project, t)` (pure) resolves every visible node with final transform/opacity/text-animation state; `Compositor` draws nodes to a Canvas2D context; text layout; animation presets; Three.js host; chroma key.
- `packages/engine` — Node only. Project store (atomic writes, revisions, file lock, undo history), media import + analysis (ffprobe/ffmpeg), proxies, filmstrips, waveforms, frame extraction server, export pipeline, platform presets, providers (transcription, cut-out).
- `apps/studio` — React + Vite editor UI; second entry `render.html` is the headless export page (same renderer code).
- `apps/cli` — `lynk` CLI, local HTTP/WebSocket server (`lynk studio`), MCP server (`lynk mcp`).

## 6. Project format

A project is a folder:
```
my-reel/
  project.json            # the timeline — single source of truth
  media/                  # imported files (copied by default)
  transcripts/<mediaId>.json  # editable transcripts (human corrections persist)
  analysis/<mediaId>.json     # generated analysis, readable by agents
  scenes/*.js             # custom Three.js scenes
  fonts/*                 # optional brand fonts (ttf/otf/woff2)
  exports/                # rendered output
  history.jsonl           # append-only log of applied operation batches
  .cache/                 # proxies, filmstrips, waveforms (regenerable)
```

`project.json` (abridged):
```jsonc
{
  "format": "lynkmotion.project", "version": 1, "revision": 12,
  "id": "prj_…", "name": "Product launch reel",
  "settings": { "width": 1080, "height": 1920, "fps": 30, "background": "#000000" },
  "media": [{ "id": "m_talk", "kind": "video", "path": "media/talk.mp4", "name": "talk.mp4",
              "probe": { "duration": 42.1, "width": 1080, "height": 1920, "fps": 29.97, "hasAudio": true, "hasVideo": true } }],
  "tracks": [ // index 0 = bottom layer
    { "id": "t_main", "kind": "visual", "name": "Main", "clips": [
      { "id": "c_1", "type": "video", "mediaId": "m_talk", "start": 0, "duration": 6.5, "in": 1.2,
        "transform": { "x": 540, "y": 960, "scale": 1, "rotation": 0 }, "opacity": 1,
        "volume": 1, "fit": "cover" } ] },
    { "id": "t_text", "kind": "visual", "name": "Titles", "clips": [
      { "id": "c_title", "type": "text", "start": 0.2, "duration": 2.5, "text": "3 tips for better reels",
        "style": { "preset": "bold-title" },
        "animations": [{ "preset": "popIn", "duration": 0.4 }, { "preset": "fadeOut", "duration": 0.3 }] } ] },
    { "id": "t_audio", "kind": "audio", "name": "Music", "clips": [] }
  ],
  "markers": []
}
```

Rules:
- Times are seconds (number) on the timeline; the engine snaps edits to the frame grid (`round(t·fps)/fps`). Clip-relative times (keyframes, caption words) are relative to `clip.start`.
- `in` is the source time of the clip's first frame; `speed` scales source time.
- Positions are project pixels; `x,y` is the clip's centre (default: frame centre).
- Clips on one track never overlap (except a transition's handle, see below). Higher tracks draw on top.
- Every object has a stable, prefixed id (`m_`, `t_`, `c_`, `w_`), so agents and humans can refer to it.

Clip types: `video`, `audio`, `image`, `text`, `captions`, `shape`, `three`. Shared visual fields: `transform`, `opacity`, `keyframes`, `animations`, `filters` (brightness, contrast, saturate, blur), `blendMode`, `transitionIn` (crossfade/fade/slide/wipe/zoom with duration). Video/image add `fit`, `crop`, `chromaKey`. Media clips add `in`, `speed`, `volume`, `fadeIn`, `fadeOut`, `muted`.

Captions clips store explicit words (clip-relative `start`/`end`, `text`) grouped into pages by the generator, so they are editable and survive anything; `captions.generate` rebuilds them from transcripts through the current cuts.

## 7. Analysis ("cheat sheets")

On import the engine writes `analysis/<mediaId>.json`: probe data, silences (`silencedetect`), scene changes (`select=gt(scene,…)`), integrated loudness (`ebur128`), waveform peaks summary, plus `.cache/` proxy (720p H.264, short GOP), filmstrip sprite and full-resolution waveform peaks for the UI.

Transcripts (`transcripts/<mediaId>.json`): `{ language, provider, words: [{ id, text, start, end, confidence?, speaker? }] }` in source time. Providers: `whisper-cpp` (local binary), `openai`, `deepgram`, plus import from SRT/VTT/JSON. Word-level timestamps are required; segment-level imports are split into evenly-timed words.

## 8. Operations (the editing API)

Every change is an operation; a batch is atomic (all or nothing) and one undo step. The same engine runs behind the UI, CLI, MCP and HTTP.

| Group | Operations |
|---|---|
| project | `project.update` |
| media | `media.remove` (import is a store action since it touches files) |
| tracks | `track.add`, `track.update`, `track.remove`, `track.move` |
| clips | `clip.add`, `clip.update`, `clip.move`, `clip.trim`, `clip.split`, `clip.remove` (ripple option), `clip.duplicate` |
| timeline | `timeline.removeRange` (ripple across tracks), `timeline.removeSilences`, `timeline.removeWords`, `timeline.ripple` |
| text/captions | `captions.generate`, `captions.editWord`, `captions.setStyle`, `transcript.editWord`, `transcript.replace` |
| animation | `keyframe.set`, `keyframe.remove`, `animation.add`, `animation.remove`, `transition.set` |
| templates | `template.apply` (lower third, title card, call-to-action, progress bar, highlight box, …) |
| markers | `marker.add`, `marker.remove` |

Errors are structured: `{ ok: false, opIndex, code, path, message, hint }`, e.g. `CLIP_OVERLAP` with hint "place it on track t_2, or pass mode: 'overwrite' | 'ripple'". `clip.add`/`clip.move` accept `mode: 'error' | 'overwrite' | 'ripple'`.

## 9. AI interface

- `lynk context <project>` / MCP `get_context`: compact Markdown — settings, tracks and clips table (id, type, timecodes, source range, text), timeline transcript as sentences with word-id ranges and timecodes, silences, scene changes, available presets, templates, fonts, scenes. Designed to fit a 60-second reel in a few thousand tokens.
- MCP tools: `get_context`, `get_project`, `get_reference` (schema + ops docs), `apply_ops`, `undo`, `redo`, `import_media`, `transcribe`, `render_frame` (PNG image back to the model), `render_contact_sheet` (grid of frames), `export`, `list_presets`.
- CLI mirrors this: `lynk init|import|transcribe|context|ops|undo|frame|sheet|export|validate|reference|studio|mcp`.
- Repo-level `AGENTS.md` (+ `CLAUDE.md` pointer) and `docs/agents/editing-playbook.md`: how to make a good social edit with this tool (hook in the first 2 s, jump cuts, caption styles, safe zones, pacing), with worked op examples.
- The studio server watches `project.json`; agent edits made via CLI/MCP appear live in the UI and are undoable there.

## 10. Rendering engine

- `evaluateFrame(project, t)` → ordered `RenderNode[]`: active clips per visual track (bottom→top), transition handles, resolved transform (base ⊕ presets ⊕ keyframes, with easing), opacity, filters, text animation state (per-word/per-char progress), caption page + active word, three-scene local time, video source time.
- `Compositor.draw(ctx, nodes, sources, scale)`: Canvas2D; text via own layout engine (wrapping, per-word boxes, stroke, shadow, background pills, uppercase, letter-spacing); shapes; images; video frames; Three.js scenes rendered to an offscreen WebGL canvas then composited; chroma key per pixel.
- Sources differ per mode, nodes do not: **preview** uses `<video>` proxies synced to the playhead; **export** asks the engine's frame server for the exact decoded frame (FFmpeg decodes each clip's range sequentially at project fps; no seeking per frame).
- Fonts: bundled OFL fonts (Inter, Montserrat, Poppins, Bebas Neue, Anton, Archivo Black, Roboto Mono) + project `fonts/`; explicitly loaded before any frame is drawn, in both modes.
- Three.js scene contract: `export default function scene({ THREE, width, height, params }) { …; return { object3D? | scene, camera, update(t) } }` — a pure function of clip-local time `t`; THREE is injected so versions match. Built-ins: `particles`, `gradient-orbs`, `extruded-text`, `confetti`.

## 11. Export

Pipeline (one job, progress over WebSocket/CLI):
1. **Audio mix** — FFmpeg `filter_complex`: per clip `atrim → asetpts → atempo → volume → afade (incl. 10 ms anti-click) → adelay`, `amix(normalize=0)`, then two-pass `loudnorm` to the preset target (−14 LUFS, −1 dBTP). Silent track when there is no audio.
2. **Video render** — headless Chromium loads `render.html`, renders each frame with the same compositor, and streams raw RGBA to FFmpeg, which writes a lossless intermediate (x264 qp 0).
3. **Final encode** — libx264, High profile, yuv420p, BT.709 tagged, `-preset slow`, CRF with `maxrate/bufsize` cap (constrained quality), GOP 2 s, AAC-LC 48 kHz, `+faststart`. Optional **target size** mode: two-pass ABR computed from duration (for WhatsApp/limits).
4. Report: file, size, duration, bitrate, warnings (aspect mismatch, duration over platform limit).

Quality levels (bitrates scaled by pixels·fps relative to 1080p30): `small` CRF 23 / max 5 Mb/s, `balanced` CRF 20 / max 8 Mb/s (default), `high` CRF 18 / max 12 Mb/s. Platform presets: TikTok, Instagram Reels, Instagram Feed (4:5), YouTube Shorts, YouTube (16:9), LinkedIn, X, WhatsApp (target 15 MB), plus custom. Output resolution follows the project aspect, capped to the preset's long side; mismatched aspect produces a warning, not a silent crop.

## 12. Studio UI

Dark, calm, professional; dense but legible; one accent colour. Layout:

```
┌ Lynk Motion ▸ Product launch reel        ↶ ↷     9:16 1080×1920 30fps      [Export] ┐
├──────────────┬──────────────────────────────────────────────┬─────────────────────────┤
│ Media │Text  │                                              │ Inspector │ Transcript  │
│ Captions│Elem│                 ┌────────┐                   │ Timing  00:00:01:12     │
│ ▢ talk.mp4   │                 │ viewer │  safe zones ▢    │ Transform x y scale rot │
│ ▢ logo.png   │                 │ canvas │                  │ ◆ keyframes            │
│ ♪ music.mp3  │                 └────────┘                   │ Animation in/out        │
│              │   ⏮ ◀ ▶ ▶▏ ⏭     00:00:04:17 / 00:00:31:02  │ Text style · Captions   │
├──────────────┴──────────────────────────────────────────────┴─────────────────────────┤
│ ↖ ✂  ⊓ snap  ⟲ ripple   – zoom +   Remove silences                                   │
│ 00:00 ─────┬────── 00:05 ───────── 00:10 ───────── 00:15 ─────── ruler + playhead     │
│ T3 Titles  👁 🔒 │    [ 3 tips for better reels ]                                      │
│ T2 Captions      │  [cc][cc][cc][cc][cc][cc]                                            │
│ T1 Main          │ [▓▓▓ talk ▓▓▓▓][▓▓▓ talk ▓▓▓][▓▓ talk ▓▓▓]   filmstrip             │
│ A1 Music  🔊     │ [~~~~~~~~~~~~~~ music waveform ~~~~~~~~~~~~~~~]                       │
└──────────────────────────────────────────────────────────────────────────────────────┘
```

Interactions: drag clips (also across tracks), trim edges, split at playhead (S), delete / ripple delete (⌫ / ⇧⌫), snapping (playhead, clip edges, markers), zoom (+/−, ctrl-wheel), scrub ruler, J/K/L, ←/→ frame step, space play, ⌘Z/⇧⌘Z, ⌘D duplicate. Viewer: select and drag clips on canvas; safe-zone overlay for 9:16 platforms. Inspector edits any field with keyframe toggles. Transcript panel: click word to seek, double-click to correct text, select words → "Cut" (text-based edit); caption words editable in place. Export dialog: platform cards, quality, target size, live progress, result size. UI strings centralised (English v0.1, ready for Dutch).

## 13. Testing

- Unit (vitest): core ops (every op, errors, ripple/overwrite, undo snapshots), timeline math, transcript mapping, caption pagination, context generator; renderer evaluation (presets, keyframes, transitions).
- Integration: media analysis on generated test media (`ffmpeg -f lavfi testsrc2/sine`), frame server exactness, export e2e → ffprobe assertions (h264 High, yuv420p, bt709, AAC 48 kHz, faststart, duration ±1 frame, size within bitrate bound), text/three/caption frames rendered in headless Chromium.
- E2E (Playwright): studio loads, drag/trim/split/delete, caption text edit, export from UI.

## 14. Decisions made by the builder (owner may revisit)

- Monorepo: pnpm + TypeScript, run via `tsx` (no compile step for Node packages); Vite for the UI.
- Seconds (not frames) in the file, snapped to the frame grid — most readable for agents and transcripts.
- Explicit caption words in clips (not live-linked to transcripts) — editable and predictable; regenerate on demand.
- Lossless intermediate before final encode — simpler, enables target-size two-pass and re-encoding to several presets without re-rendering.
- English UI strings and docs for v0.1 (public repo); Dutch translation is a string table away.
- Preview audio via media elements (not Web Audio mixing) in v0.1; export audio is the FFmpeg mix.
- Cut-out providers that need API keys ship as implementations tested against recorded API contracts, not live calls.

## 15. Left to the builder

Exact visual styling of the UI within the brief above; internal module boundaries inside each package; which built-in animation presets/templates beyond the listed ones; performance tuning of the frame transport.
