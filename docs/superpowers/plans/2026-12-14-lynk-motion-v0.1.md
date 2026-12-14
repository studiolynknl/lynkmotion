# Lynk Motion v0.1 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Ship v0.1 of Lynk Motion: an AI-operable, human-friendly editor for short social video with an own Canvas compositor, FFmpeg/x264 export, CLI, MCP server and a professional studio UI.

**Architecture:** pnpm TypeScript monorepo. `core` (pure schema + ops + text/transcript logic) → `renderer` (pure frame evaluation + Canvas2D compositor) → `engine` (Node: files, FFmpeg, providers, export) → `apps/cli` (CLI, HTTP/WS server, MCP) and `apps/studio` (React UI; `render.html` is the headless export page).

**Tech Stack:** Node 22, pnpm 10, TypeScript 5.x/6.x, zod 4, vitest, React 18 + Vite, zustand, three, Playwright (Chromium), @modelcontextprotocol/sdk, FFmpeg ≥ 6 (libx264), commander, ws.

**Spec:** `docs/superpowers/specs/2026-12-14-lynk-motion-design.md`

## Global Constraints

- License MIT; no dependency with a non-permissive licence. FFmpeg invoked as external binary (`LYNK_FFMPEG`, `LYNK_FFPROBE` override; default `ffmpeg`/`ffprobe` on PATH).
- Node packages run from TypeScript source via `tsx`; no build step for Node code. Studio built with Vite to `apps/studio/dist`.
- Project file: `project.json`, `format: "lynkmotion.project"`, `version: 1`, integer `revision` incremented per applied batch.
- Times in seconds; engine snaps to frame grid `Math.round(t*fps)/fps`. Clip-relative times for keyframes, animations, caption words.
- Ids: `prj_`, `m_`, `t_`, `c_`, `w_`, `mk_` prefixes + 8 base36 chars.
- Tracks index 0 = bottom; clips on one track never overlap.
- Export: libx264 High, yuv420p, bt709 tags, `-preset slow`, GOP = 2·fps, AAC-LC 48 kHz, `+faststart`; quality `small` CRF 23/5 Mb/s, `balanced` CRF 20/8 Mb/s, `high` CRF 18/12 Mb/s, maxrate scaled by (w·h·fps)/(1920·1080·30), bufsize = 2·maxrate; loudness −14 LUFS / −1 dBTP.
- Error objects: `{ ok:false, opIndex, code, path, message, hint }`.
- UI strings in one module `apps/studio/src/strings.ts`.

## Review Focus

1. Source media in HEVC / variable frame rate / rotated phone video → must preview (proxy) and export at the right orientation and duration. Test: rotated (`-metadata:s:v rotate=90` / displaymatrix) VFR clip in engine analysis + export tests.
2. Project with no audio at all, or only an image + text → export still contains a valid (silent) AAC track and the right duration. Test in export e2e.
3. Agent sends a batch where op 3 of 5 is invalid → nothing applied, error names op index, path and a fix. Test in core ops tests.
4. Clips that start/end off the frame grid or exceed source duration (`in + duration·speed > media.duration`) → snapped and rejected with hint respectively. Test in core ops tests.
5. Fonts not yet loaded when the first export frame is drawn → text must render with the chosen font in frame 0. Test: export frame 0 of a text-only project and compare against a later identical frame.

---

### Task 1: Monorepo + core schema and time utilities

**Files:** root `package.json`, `pnpm-workspace.yaml`, `tsconfig.base.json`, `vitest.config.ts`, `.gitignore`, `LICENSE`; `packages/core/src/{schema/*.ts,time.ts,ids.ts,index.ts}`; `packages/core/test/{schema,time}.test.ts`

**Interfaces — Produces:**
- `ProjectSchema`, `TrackSchema`, `ClipSchema` (discriminated on `type`: `video|audio|image|text|captions|shape|three`), `TranscriptSchema`, `AnalysisSchema`, `MediaAssetSchema`; inferred types `Project, Track, Clip, VideoClip, …`.
- `createProject(opts?: {name?, width?, height?, fps?}): Project` (default 1080×1920@30, tracks: Main (visual), Overlay (visual), Audio (audio)).
- `snapTime(t, fps)`, `toTimecode(t, fps) → "HH:MM:SS:FF"`, `parseTime(s: string|number, fps) → seconds` (accepts `1.5`, `"1.5s"`, `"00:00:01:15"`, `"1:02.5"`), `projectDuration(p)`.
- `newId(prefix)`.

- [ ] Tests: schema round-trips the spec example; `toTimecode(1.5,30)==="00:00:01:15"`; `parseTime("00:00:01:15",30)===1.5`; `snapTime(0.0333,30)≈1/30`; invalid clip (negative duration) fails with path.
- [ ] Implement; `pnpm test` green; commit.

### Task 2: Operation engine

**Files:** `packages/core/src/ops/{schema.ts,apply.ts,clips.ts,tracks.ts,timeline.ts,captions.ts,animation.ts,templates.ts,errors.ts}`; `packages/core/test/ops.test.ts`

**Interfaces — Produces:**
- `OpSchema` (union on `op`) for every op in spec §8.
- `applyOps(project, ops, ctx?: {transcripts?, analysis?}) → {ok:true, project, transcripts, created:string[]} | {ok:false, error: OpError}`; never mutates input.
- `findClip(project, id) → {track, clip, index} | undefined`, `clipEnd(clip)`.

- [ ] Tests (one per op + failure modes): add/move/trim/split/remove/duplicate; overlap → `CLIP_OVERLAP` with hint; `mode:'ripple'` pushes later clips; `mode:'overwrite'` trims/splits existing; `timeline.removeRange` ripples all unlocked tracks and splits straddling clips; `removeSilences` from analysis with padding; `removeWords` from transcript ids; atomic batch failure at op 3; source overrun → `SOURCE_RANGE`; times snapped.
- [ ] Implement; green; commit.

### Task 3: Transcript mapping, captions, context, reference

**Files:** `packages/core/src/{transcript.ts,captions.ts,context.ts,reference.ts,presets.ts}`; tests alongside.

**Interfaces — Produces:**
- `timelineWords(project, transcripts) → TimelineWord[]` `{id,text,start,end,clipId,mediaId}`.
- `buildCaptionPages(words, {maxWordsPerPage=4, maxCharsPerLine=18, maxGap=0.6}) → CaptionWord[]` with `page` index.
- `generateContext(project, {transcripts, analysis}, {detail?}) → string` (Markdown).
- `referenceMarkdown() → string` generated from zod descriptions; `projectJsonSchema()`.
- `ANIMATION_PRESETS`, `TEXT_STYLE_PRESETS`, `CAPTION_STYLE_PRESETS`, `TEMPLATES` catalogues (names + descriptions + defaults).

- [ ] Tests: words outside clip ranges dropped; speed 2 halves times; split clip maps both halves; pages break on gaps/punctuation; context for fixture contains ids, timecodes and sentences under 4k chars.
- [ ] Implement; green; commit.

### Task 4: Renderer

**Files:** `packages/renderer/src/{evaluate.ts,easing.ts,animate.ts,text-layout.ts,compositor.ts,three-host.ts,chroma.ts,fonts.ts,scenes/*.ts,index.ts}`; `packages/renderer/test/evaluate.test.ts`

**Interfaces — Produces:**
- `evaluateFrame(project, t) → RenderNode[]` (`{clipId, type, trackIndex, localTime, sourceTime?, transform:{x,y,scaleX,scaleY,rotation}, opacity, filters, clip, text?: TextAnimState, captions?: {page, activeWordIndex}}`).
- `class Compositor { constructor(canvas, opts:{scale}); draw(project, nodes, sources: FrameSources): Promise<void> }`, `FrameSources { video(node) ; image(mediaId) ; mediaUrl(mediaId) }`.
- `loadFonts(project, baseUrl)`, `BUILTIN_SCENES`.

- [ ] Tests: popIn at t=0 scale≈0, at end 1; keyframes linear/easeOut interpolation; transition crossfade yields two nodes with complementary opacity; caption active word index; typewriter char count.
- [ ] Implement; green; commit.

### Task 5: Engine — project store and media analysis

**Files:** `packages/engine/src/{ffmpeg.ts,store.ts,analysis.ts,proxy.ts,paths.ts,index.ts}`; `packages/engine/test/{store,analysis}.test.ts`; `packages/engine/test/fixtures.ts` (generates lavfi media).

**Interfaces — Produces:**
- `ProjectStore.init(dir, opts)`, `ProjectStore.open(dir)`; `.project`, `.transcripts`, `.analysis`; `.apply(ops, {source}) → ApplyResult`; `.undo()`, `.redo()`; `.importMedia(path, {copy=true}) → MediaAsset`; `.saveTranscript(mediaId, t)`; `.on('change', fn)`; `.reloadFromDisk()`.
- `probe(path)`, `analyze(store, mediaId)`, `ensureProxy`, `ensureFilmstrip`, `ensureWaveform`.

- [ ] Tests: init/open round-trip; apply persists + revision++; undo/redo; external file edit detected by `reloadFromDisk`; import of generated video with speech-like tone+silence yields silences and a proxy; rotated video probes with swapped dimensions.
- [ ] Implement; green; commit.

### Task 6: Engine — providers

**Files:** `packages/engine/src/providers/{transcription.ts,whisper-cpp.ts,openai.ts,deepgram.ts,subtitles-import.ts,cutout.ts,removebg.ts,replicate.ts}`; tests with recorded responses and mocked `fetch`.

- [ ] Tests: each provider maps its response fixture to `Transcript` with word ids; SRT/VTT import splits cues into words; missing API key → clear error naming env var.
- [ ] Implement; green; commit.

### Task 7: Engine — frame server and export

**Files:** `packages/engine/src/{frames.ts,export/presets.ts,export/audio.ts,export/encode.ts,export/render.ts,export/index.ts,still.ts}`; `packages/engine/test/export.test.ts`

**Interfaces — Produces:**
- `PLATFORM_PRESETS`, `QUALITY_LEVELS`, `resolveExportSettings(project, {preset, quality, targetSizeMB}) → EncodeSettings`.
- `exportProject(store, opts, onProgress) → {file, size, duration, bitrate, warnings}`.
- `renderStill(store, t, {width?}) → Buffer(PNG)`, `renderContactSheet(store, times[]) → Buffer`.
- `FrameServer` (HTTP handler) for `/api/render/frame` sequential decode.

- [ ] Tests: export of video+image+text+captions+three project → ffprobe h264/High/yuv420p/bt709, aac 48k, faststart, duration ±1 frame; silent project has audio stream; target-size within ±10 %; still PNG of text frame 0 equals later identical frame.
- [ ] Implement; green; commit.

### Task 8: CLI, server and MCP

**Files:** `apps/cli/{bin/lynk.mjs,src/main.ts,src/server.ts,src/mcp.ts,src/commands/*.ts}`; tests `apps/cli/test/{cli,server,mcp}.test.ts`

- [ ] Tests: `lynk init/import/context/ops/export` on fixture; server `GET /api/project`, `POST /api/ops`, WS broadcast on external change; MCP `tools/list` and `apply_ops` via in-memory transport.
- [ ] Implement; green; commit.

### Task 9: Studio UI

**Files:** `apps/studio/{index.html,render.html,src/**}`; e2e `apps/studio/e2e/studio.spec.ts`

- [ ] Layout per spec §12; viewer with compositor + playback sync; timeline (ruler, tracks, drag/trim/split/delete, snapping, zoom, filmstrip, waveform, keyframe diamonds); inspector; transcript editor; media/text/captions/elements panels; export dialog with progress; keyboard shortcuts; live sync.
- [ ] Playwright e2e: load project, drag clip, split, edit caption word, export via UI.
- [ ] Commit.

### Task 10: Docs, examples, CI

**Files:** `README.md`, `AGENTS.md`, `CLAUDE.md`, `docs/agents/editing-playbook.md`, `docs/reference/*.md` (generated), `examples/`, `.github/workflows/ci.yml`, `CONTRIBUTING.md`.

- [ ] Generated reference matches `referenceMarkdown()`; README quick start verified from a clean clone; commit.
