# Transform Handles and Reframing Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** On-canvas transform handles in the studio, and landscape-to-vertical reframing (fill, fit with blurred or coloured background, stacked, follow a face). Every feature is reachable by one agent op, and the agent can check the result in `lynk context`.

**Architecture:**
- Box geometry and frame evaluation move into `packages/core`, so the compositor, the viewer handles, the ops and the context all use one implementation.
- New clip fields `viewport` and `background`, and new ops `clip.place`, `clip.align`, `clip.reframe` and `layout.apply`, live in core.
- Face detection is an engine analysis step. It runs MediaPipe in the headless Chromium the engine already uses.
- The studio draws its handles in the existing SVG overlay and emits ordinary `clip.update` and `keyframe.set` ops.

**Tech Stack:** TypeScript, zod v4, vitest, Canvas2D, React, playwright-core, FFmpeg, `@mediapipe/tasks-vision` 1.4.0, with `@mediapipe/face_detection` as the source of the model files.

**Spec:** `docs/superpowers/specs/2026-12-14-transform-and-reframe-design.md`

## Global Constraints

- Preview and export must keep sharing one drawing path. Existing renders stay identical, except for `fit: "none"`, which now uses the probe's display size (the spec's deliberate change).
- Lynk Motion never edits on its own. Detection only writes analysis data, and only ops change the project.
- No network access at run time for face detection. The model and WASM are vendored from npm (Apache-2.0) and served by the engine and studio.
- Every new op: zod schema in `OP_DEFS` with `.describe()`, handler in `HANDLERS`, tests in `packages/core/test/`, agent-facing errors through `fail(code, message, hint, path)`.
- After schema or op changes, run `pnpm docs:reference` and commit `docs/reference/`.
- New studio UI strings go in `apps/studio/src/strings.ts`.
- Test media comes from `packages/engine/test/fixtures.ts`, built with FFmpeg. A face fixture must be public domain or CC0, with its source recorded in `packages/engine/test/fixtures/README.md`.
- `pnpm test` and `pnpm typecheck` are green at the end of every task.
- Repo docs are in English. Commit trailers as in the session rules.

## Review Focus

1. **A filled clip panned or followed near the source edge, combined with an animation preset (kenBurns) or a transition.** The viewport must stay covered by base and keyframes; presets are documented as able to move. Pinned by the `clip.reframe` clamp tests in Task 5 and the kenBurns coverage test in Task 2.
2. **Portrait media from a phone (rotation 90) used with `fill`/`fit`/`focus`.** Source coordinates must be display coordinates. Pinned by `sourceDisplaySize` and the rotated `focus` test in Tasks 2 and 5.
3. **Dragging an animated clip in the viewer.** It must write a keyframe at the playhead, never be silently ignored. Pinned by the e2e test in Task 10.
4. **`layout.apply stacked` on footage that is cut later.** The halves must stay aligned. Pinned by the removeSilences-after-stacked test in Task 7.
5. **Import when Chromium or the studio build is missing.** Face detection is skipped with a warning and the import succeeds. Pinned in Task 9.

---

### Task 1: Frame evaluation moves into core

**Files:**
- Create: `packages/core/src/evaluate/evaluate.ts`, `packages/core/src/evaluate/animate.ts` and `packages/core/src/evaluate/types.ts`, moved with `git mv` from `packages/renderer/src/{evaluate,animate,types}.ts`.
- Modify:
  - `packages/core/src/index.ts`: export `evaluateFrame`, `captionState`, `defaultY`, `applyPresets`, `noise1`, `hashString`, `RenderNode`, `Direction`, `ResolvedFilters` and `Modifiers`.
  - `packages/renderer/src/index.ts`: re-export the same from `@lynkmotion/core`, so `apps/studio` imports keep working.
  - Every renderer and studio file that imported `./evaluate.ts`, `./animate.ts` or `./types.ts`.
- Test: `git mv packages/renderer/test/evaluate.test.ts packages/core/test/evaluate.test.ts` and point its imports at `../src/index.ts`.

**Interfaces:** Produces `evaluateFrame(project: Project, t: number): RenderNode[]` from `@lynkmotion/core`. The signature is unchanged.

- [ ] **Step 1:** Move the three files and the test, and fix the imports (`@lynkmotion/core` becomes relative imports inside core).
- [ ] **Step 2:** Run `pnpm typecheck && pnpm vitest run packages/core packages/renderer`.
  Expected: PASS, with the same number of evaluate tests as before.
- [ ] **Step 3:** Run `pnpm build && pnpm test`.
  Expected: PASS. The export tests prove rendering is unchanged.
- [ ] **Step 4:** Commit with message "Move frame evaluation into core".

### Task 2: Viewport, background and box geometry in core

**Files:**
- Modify:
  - `packages/core/src/schema/common.ts`:
    - `ViewportSchema = z.object({ x: z.number(), y: z.number(), width: z.number().positive(), height: z.number().positive() }).describe('Rectangle of the frame, in project pixels, the clip is drawn into. fit and default x/y use it instead of the whole frame.')`
    - `BackgroundSchema = z.discriminatedUnion('type', [z.object({ type: z.literal('blur'), amount: z.number().min(0).default(BG_BLUR), dim: z.number().min(0).max(1).default(BG_DIM) }), z.object({ type: z.literal('color'), color: ColorSchema.default('#000000') })])`.
    - `BG_BLUR = 40`, `BG_DIM = 0.25`, exported.
  - `packages/core/src/schema/clips.ts`:
    - `viewport: ViewportSchema.optional()` in `visual`;
    - `background: BackgroundSchema.optional()` on the video and image clip schemas.
  - `packages/core/src/evaluate/evaluate.ts`: `x`/`y` defaults use the viewport centre when `clip.viewport` is set. `RenderNode` gets `viewport?: Viewport`.
- Create: `packages/core/src/geometry.ts`, exported from the index.
- Test: `packages/core/test/geometry.test.ts`.

**Interfaces:**
- `type Rect = { x: number; y: number; width: number; height: number }`, `type Point = { x: number; y: number }`.
- `sourceDisplaySize(media: MediaAsset): { width: number; height: number }`: `probe.width`/`probe.height`, which are already display dimensions. Throws `Error('media <id> has no size')` when they are missing.
- `clipViewport(project: Project, clip: VisualClip): Rect`: `clip.viewport` or the whole frame.
- `mediaSize(project, clip: VideoClip | ImageClip, media: MediaAsset): { w: number; h: number; crop: { sx: number; sy: number; sw: number; sh: number } }`: the unscaled drawn size after `crop` and `fit` against the viewport. `crop` is in source fractions times the display size. This is the formula now in `drawMedia`, but sized against the viewport.
- `nodeBox(node: RenderNode, w: number, h: number): { corners: [Point, Point, Point, Point]; bounds: Rect }`: corners of a w×h box placed by the node's x, y, scale, rotation and anchor, in the same corner order as `compositor.boxes`.
- `clipBox(project, clip, t: number): { corners; bounds } | null`, where `t` is timeline time:
  - evaluates the clip with `evaluateFrame` semantics at `t` (keyframes, presets, transitions);
  - returns the box for video, image, shape and three clips;
  - returns null for text and captions.
- `coverage(bounds: Rect, corners, area: Rect): { covers: boolean; uncovered: ('top' | 'bottom' | 'left' | 'right')[]; outside: number }`:
  - `covers` means every corner of `area` is inside the quad;
  - `outside` is the fraction of the box area outside the frame, by axis-aligned bounds.

- [ ] **Step 1: Write failing tests in `geometry.test.ts`:**
  - **`sourceDisplaySize uses probe display dims for a rotated phone video`:** probe `{width:1080,height:1920,rotation:90}` gives `{width:1080,height:1920}`.
  - **`mediaSize cover of 1920x1080 into 1080x1920 frame`:** `w ≈ 3413.33`, `h = 1920`.
  - **`mediaSize contain into a half-frame viewport {0,0,1080,960}`:** `w = 1080`, `h = 607.5`.
  - **`mediaSize with crop left 0.25 cover`:** the cropped source is 1440×1080, giving `w = 2560`, `h = 1920`.
  - **`mediaSize fit none uses display size`:** `w = 1920`, `h = 1080`.
  - **`clipBox centred cover clip covers the frame`:** `coverage(...).covers === true`, `uncovered` empty.
  - **`clipBox contain clip has bars top and bottom`:** `uncovered` equals `['top','bottom']`.
  - **`clipBox follows keyframes`:** x keyframes 540→0 over 1 s; at t=1, `bounds.x` is about −1706.67.
  - **`clipBox includes kenBurns`:** the box at t=duration/2 differs from the box without presets.
  - **`default x/y is the viewport centre`:** a viewport `{0,960,1080,960}` gives a box centre of `(540,1440)`.
- [ ] **Step 2:** Run `pnpm vitest run packages/core/test/geometry.test.ts`.
  Expected: FAIL, "geometry.ts not found".
- [ ] **Step 3:** Implement the schemas and `geometry.ts`.
- [ ] **Step 4:** Run the same command.
  Expected: PASS. Then `pnpm docs:reference` and the full core tests: PASS.
- [ ] **Step 5:** Commit with message "Viewport, background and clip box geometry in core".

### Task 3: The compositor draws with core geometry

**Files:**
- Modify: `packages/renderer/src/compositor.ts`.
  - `drawMedia` takes `w`, `h` and the crop rectangle from `mediaSize`, scaling crop fractions to the actual `src` size so the proxy and full frames both work.
  - It clips to `node.viewport` when set (`ctx.save()`, rect clip in project space before the node transform).
  - It draws `background` first:
    - `blur`: the same source, covering the viewport, with filter `blur(amount·S px) brightness(1-dim)`, unrotated, at the node's opacity.
    - `color`: fills the viewport.
  - `fit: "none"` now uses the display size.
- Modify: `packages/engine/test/export.test.ts`, or create `packages/engine/test/geometry-render.test.ts`, with a geometry-driven render check.

**Interfaces:**
- Consumes `mediaSize`, `clipViewport` and `nodeBox` from Task 2.
- `compositor.boxes` keeps its shape.

- [ ] **Step 1: Write `geometry-render.test.ts` and run it against the current compositor.**
  - Build a 1920×1080 four-quadrant image (red TL, green TR, blue BL, yellow BR) with FFmpeg into a project of 1080×1920.
  - Render stills with `frameAction` for these clips:
    - `cover`;
    - `contain`;
    - `crop {left:0.5}` with `cover`;
    - `anchorX 0` with `x:0` and `contain`;
    - `rotation 90` with `contain`.
  - Assert the colour at points whose expected quadrant follows from the geometry. Examples: cover, pixel (540,200) is red or green by the left/right half; contain, (540,100) is the project background.
  - Expected: PASS (baseline of today's behaviour).
- [ ] **Step 2: Add the new-behaviour cases and run them.**
  - viewport `{0,0,1080,960}` with `cover`: (540,1500) is the background;
  - `background: {type:'color', color:'#ff00ff'}` with `contain`: (540,100) is magenta;
  - `background blur` with `contain`: (540,100) is not the background colour;
  - `fit:'none'` on a 1920×1080 image: the drawn box is 1920 wide (red at (0,960)).
  - Expected: FAIL on these four cases.
- [ ] **Step 3:** Implement in the compositor.
- [ ] **Step 4:** Run `pnpm build && pnpm vitest run packages/engine/test/geometry-render.test.ts packages/engine/test/export.test.ts`.
  Expected: PASS, including the baseline cases unchanged.
- [ ] **Step 5:** Commit with message "Draw media with core geometry; viewport and background".

### Task 4: `clip.place` and `clip.align`

**Files:**
- Modify: `packages/core/src/ops/schema.ts` and `packages/core/src/ops/apply.ts`.
- Create: `packages/core/src/ops/placement.ts`, the pure helpers the handlers call.
- Test: `packages/core/test/placement.test.ts`.

**Interfaces:**
- `OP_DEFS['clip.place']`: `{ id, to: z.union([z.enum(['fill','fit']), z.object({ box: Rect, align: Align.default('center') }), z.object({ region: z.enum([...9 names]), size: z.number().gt(0).max(1), margin: z.number().min(0).max(0.5).default(0.04) })]), at: Time.optional() }`.
- `OP_DEFS['clip.align']`: `{ id, to: z.union([z.literal('frame'), z.string()]), edge: z.enum(['left','hcenter','right','top','vcenter','bottom']), at: Time.optional() }`.
- `placement.ts`:
  - `placeTransform(project, clip, media, to) → { set: Partial<clip>, transform: { x, y, scale } }`;
  - `alignTransform(project, clip, edge, target: Rect) → { x?: number; y?: number }`.
- Shared helper in `apply.ts`: `writeTransform(st, clip, values: Partial<Record<'x'|'y'|'scale'|'scaleX'|'scaleY'|'rotation', number>>, at?: number)`.
  - It writes keyframes at `at`, or for properties that already have keyframes (at `at`, or at the clip-local playhead `0` when `at` is missing and keyframes exist, plus a warning).
  - Otherwise it writes base values.
  - It is reused by Tasks 5 to 7.

Rules:
- `fill`/`fit` set `fit` (`cover`/`contain`), reset `scale`, `scaleX` and `scaleY` to 1, and remove `x`/`y`.
- `box` and `region` set `fit:'contain'` and a scale so the contained box fits the target, positioned by `align`.
- `region` targets a box of width `size·W` with the media's aspect ratio, offset `margin·W` from the named edges.
- `at`, combined with a `to` that changes `fit`, fails with `code: 'AT_NOT_ALLOWED'` and `hint: 'fit changes apply to the whole clip; use clip.reframe or keyframe.set for animated framing'`.
- On text or captions, `clip.place` fails with `code: 'UNSUPPORTED_CLIP'`.

- [ ] **Step 1: Write failing tests:**
  - `place fill sets cover and clears position`;
  - `place region top-right size 0.33 margin 0.04 on 1920x1080 in 1080x1920`: `clipBox` bounds equal `{x:1080-43.2-356.4, y:43.2, width:356.4, height:200.475}` within 0.5 px;
  - `place box with align left`;
  - `align right to frame puts bounds.x+width at 1080`;
  - `align to another clip's top edge`;
  - `place with at on keyframed clip writes keyframes`;
  - `place fit with at fails AT_NOT_ALLOWED`;
  - `place on text fails UNSUPPORTED_CLIP`.
- [ ] **Step 2:** Run `pnpm vitest run packages/core/test/placement.test.ts`.
  Expected: FAIL, "Unknown op".
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** Run the same command, then `pnpm docs:reference && pnpm vitest run packages/core apps/cli/test/docs.test.ts`.
  Expected: PASS.
- [ ] **Step 5:** Commit with message "clip.place and clip.align".

### Task 5: `clip.reframe` with a focus point

**Files:**
- Modify: `packages/core/src/ops/schema.ts`, `apply.ts` and `placement.ts`.
- Test: `packages/core/test/reframe.test.ts`.

**Interfaces:**
- `OP_DEFS['clip.reframe']`: `{ id, focus: z.union([z.object({x,y}), z.literal('face')]).optional(), zoom: z.number().min(1).default(1), at: Time.optional(), follow: z.literal('face').optional(), pick: z.object({x,y}).optional(), smooth: z.number().min(0).default(0.5) }`. Exactly one of `focus` or `follow` is required (`code:'INVALID'`).
- `placement.ts`: `focusTransform(project, clip, media, focus: Point, zoom: number): { x: number; y: number; scale: number }`.
  - It puts source point `focus` at the viewport centre, with `scale = zoom`.
  - It then clamps x/y so the scaled cover box contains the viewport.
  - Rotation is assumed 0; with a non-zero rotation the op fails `ROTATED`.

Rules:
- The clip must have `fit:'cover'`, otherwise the op fails `code:'NOT_FILLED'` with hint `apply {"op":"clip.place","id":…,"to":"fill"} first`.
- `focus:'face'` and `follow` are wired in Task 6. Until then they fail `NO_FACES`.

- [ ] **Step 1: Write failing tests:**
  - `focus centre keeps clip centred`;
  - `focus near the right source edge clamps so bounds.x+width === 1080`;
  - `zoom 1.5 scales and still covers`;
  - `focus at 2s writes x keyframe at 2`;
  - `focus on rotated media (probe rotation 90, display 1080x1920 in 1920x1080 project) uses display coordinates`;
  - `reframe on contain clip fails NOT_FILLED`;
  - `reframe inside a stacked viewport clamps to the viewport`.
  - Each covering case asserts `coverage(...).covers` for the result at `at`.
- [ ] **Step 2:** Run `pnpm vitest run packages/core/test/reframe.test.ts`.
  Expected: FAIL.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** Run the same command.
  Expected: PASS.
- [ ] **Step 5:** Commit with message "clip.reframe with a focus point".

### Task 6: Face data, summary and follow

**Files:**
- Modify:
  - `packages/core/src/schema/project.ts`: `AnalysisSchema.faces: FacesSchema.optional()`, where `FacesSchema = z.object({ model: z.string(), sampleRate: z.number().positive(), frames: z.array(z.object({ t: z.number(), faces: z.array(z.object({ x, y, w, h, score })) })) })`, in source display pixels.
  - `apply.ts`: `focus:'face'` and `follow:'face'`.
- Create: `packages/core/src/faces.ts`, exported from the index.
- Test: `packages/core/test/faces.test.ts`.

**Interfaces:**
- `faceSegments(analysis: Analysis): { start: number; end: number; faces: { x: number; y: number; w: number; h: number }[] }[]`: one entry per scene segment, with the median box per face cluster.
- `nearestFace(frame, point: Point)`: the face whose centre is nearest `point`.
- `followPath(analysis: Analysis, range: { in: number; out: number }, start: Point, opts: { pick?: Point; smooth: number }): { t: number; x: number; y: number; cut: boolean }[]`, in source time.
  - **Identity:** the face centre moves less than half its width between samples.
  - **Switching:** after a gap of more than 1 s, or at a scene change, it switches to the face nearest the last point.
  - **Faceless gaps:** these hold the last point.
  - **Smoothing:** a centred moving average over `smooth` seconds, never across a `cut`.
- `reduceKeyframes(points, tolerance: number): points`: Ramer–Douglas–Peucker per axis on (t, value), keeping every `cut` point and its predecessor.
- The `clip.reframe` follow handler:
  - converts source time to clip time (`(t - clip.in) / clip.speed`) and focus points to x/y with `focusTransform`;
  - reduces them with a 4 px tolerance;
  - writes x/y keyframes, replacing existing x/y keyframes. A cut is two keyframes, one frame apart, so it jumps.

- [ ] **Step 1: Write failing tests** with a synthetic `faces` analysis: a face moving 400→1400 px over 4 s, a second face appearing at 2 s, a scene cut at 3 s and a 1.5 s gap.
  - `faceSegments splits at scenes`;
  - `followPath sticks to the first face when a larger second face appears`;
  - `pick chooses the right-hand face`;
  - `after a cut follow takes the face nearest the last point`;
  - `gap holds last point`;
  - `reduceKeyframes keeps path within 4px and keeps cut pairs`;
  - `reframe follow writes x keyframes and covers at every keyframe`;
  - `reframe focus face uses nearest face at at`;
  - `reframe follow without faces fails NO_FACES with hint lynk analyze --faces`.
- [ ] **Step 2:** Run `pnpm vitest run packages/core/test/faces.test.ts`.
  Expected: FAIL.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** Run the same command.
  Expected: PASS.
- [ ] **Step 5:** Commit with message "Face data, follow path and clip.reframe on faces".

### Task 7: `layout.apply`

**Files:**
- Modify: `schema.ts` and `apply.ts`.
- Test: `packages/core/test/layout.test.ts`.

**Interfaces:**
- `OP_DEFS['layout.apply']`: `{ ids: z.array(z.string()).min(1).optional(), track: z.string().optional(), layout: z.enum(['fill','fit-blur','fit-color','stacked']), color: ColorSchema.optional(), focus: z.union([z.array(z.object({x,y})).length(2), z.literal('faces')]).optional() }`. Exactly one of `ids` or `track` is required; `track` means all of that track's video clips.
- It returns every changed and created id in `created`. The existing `ApplyResult.created` also lists changed ids for this op, and the doc string says so.

Rules:
- `fill`, `fit-blur` and `fit-color` as in the spec.
- `stacked`:
  - creates one new visual track directly above the clips' track (named "Stacked");
  - for each clip, sets `viewport {0,0,W,H/2}` and `fit:'cover'` on the original;
  - duplicates it with the same `start`/`in`/`duration` onto the new track with `viewport {0,H/2,W,H/2}`;
  - applies `focusTransform` with `focus[0]`/`focus[1]`. For `'faces'`, it uses the two largest faces in that clip's source range, left to top.

- [ ] **Step 1: Write failing tests:**
  - `fit-blur on three cut clips sets contain and background blur on each`;
  - `fit-color uses the given colour`;
  - `stacked creates one track with aligned copies`;
  - `stacked then timeline.removeSilences keeps every pair aligned (same start and duration)`;
  - `stacked faces focuses top on the left face`;
  - `ids and track together fail INVALID`.
- [ ] **Step 2:** Run `pnpm vitest run packages/core/test/layout.test.ts`.
  Expected: FAIL.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** Run the same command, then `pnpm docs:reference && pnpm vitest run packages/core apps/cli/test/docs.test.ts`.
  Expected: PASS.
- [ ] **Step 5:** Commit with message "layout.apply: fill, fit-blur, fit-color, stacked".

### Task 8: The context shows boxes and faces

**Files:**
- Modify: `packages/core/src/context.ts`.
- Test: `packages/core/test/context.test.ts` (new).

**Interfaces:**
- It uses `clipBox`, `coverage` and `faceSegments`.
- The per-clip line gains ` · box L,T W×H` (rounded), `rot N°`, `viewport x,y w×h`, `bg blur|#rrggbb`, and one of `covers frame` / `covers viewport` / `bars top+bottom` / `bars left+right` / `partly outside frame (N%)` / `outside frame`, plus `animated` for clips with keyframes, animations or a transition.
- The media section gains `faces <m:ss>–<m:ss> N× at x A–B (of W)` per segment.

- [ ] **Step 1: Write failing tests:**
  - a cover clip line contains `box -1167,0 3413×1920` and `covers frame`;
  - a contain clip contains `bars top+bottom`;
  - a PiP region clip contains `partly outside frame` when moved off the edge;
  - the media line contains `faces 0:00–0:03 1× at x`.
- [ ] **Step 2:** Run `pnpm vitest run packages/core/test/context.test.ts`.
  Expected: FAIL.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** Run `pnpm vitest run packages/core apps/cli`.
  Expected: PASS.
- [ ] **Step 5:** Commit with message "Context reports clip boxes, coverage and faces".

### Task 9: Face detection in the engine

**Files:**
- Modify:
  - `apps/studio/package.json`: devDeps `@mediapipe/tasks-vision@1.4.0` and `@mediapipe/face_detection@0.4.1646425229`.
  - `apps/studio/vite.config.ts`: a third entry `faces: faces.html`.
  - `apps/studio/scripts/` or the Vite config: copy `node_modules/@mediapipe/tasks-vision/wasm/*` and the chosen `.tflite` (plus `LICENSE`) into `dist/mediapipe/`.
- Create:
  - `apps/studio/faces.html` and `apps/studio/src/faces/faces-page.ts`. They expose `window.lynkFaces.detect(jpegBase64s: string[], sampleRate: number): Promise<{ t; faces }[]>` and set `window.lynkFacesReady = true`.
  - `packages/engine/src/faces.ts`: `detectFaces(store: ProjectStore, asset: MediaAsset): Promise<Analysis['faces']>`.
    - It extracts JPEG frames at 4 fps (`fps=4,scale=640:-2`) from the proxy, or the source for images.
    - It opens `faces.html` in a page of the render session and detects in batches of 32.
    - It scales boxes back to display pixels.
- Modify:
  - `packages/engine/src/store.ts` `analyze(mediaId, opts?: { faces?: boolean })`: after `analyzeMedia`, when `faces !== false && process.env.LYNK_FACES !== '0'` and the asset is a video or image, it runs `detectFaces`. On failure it records `analysis.warnings: string[]` (new optional schema field) and continues.
  - CLI: `lynk import --no-faces`, `lynk analyze --faces` (faces only) and `--no-faces`.
  - `vitest.config.ts`: `env: { LYNK_FACES: '0' }`, so other tests do not start detection.
  - `.github/workflows/release.yml` smoke test: after import, `lynk context` must contain `faces` or report `0 faces`. It must run without error.
- Test: `packages/engine/test/faces.test.ts` with a public-domain portrait fixture, built into a 2-second video by FFmpeg in `fixtures.ts` (`faceVideo()`).

- [ ] **Step 1: Spike.** Load `@mediapipe/tasks-vision` `FaceDetector` with `face_detection_short_range.tflite` from `@mediapipe/face_detection` in headless Chromium.
  - If the Tasks API rejects that model (missing metadata), switch to the legacy `@mediapipe/face_detection` solution API, which ships its own WASM and models.
  - Record the choice in the ledger as a Ruling. The spec allows either, and the model name goes in `faces.model`.
- [ ] **Step 2:** Get the portrait fixture: a public-domain photo, with source URL and licence in `packages/engine/test/fixtures/README.md`. If the download is blocked, stop and ask the user for an image.
- [ ] **Step 3: Write failing tests:**
  - `detects one face in the portrait video at every sample` (score > 0.5, box inside the frame);
  - `analyze stores faces and context prints them`;
  - `detection works with no network` (the page has `route('**', …)` blocking non-local hosts);
  - `a missing Chromium path skips detection with a warning and keeps the analysis` (`LYNK_CHROMIUM_PATH=/nonexistent`, in a child process).
- [ ] **Step 4:** Run `pnpm build && LYNK_FACES=1 pnpm vitest run packages/engine/test/faces.test.ts`.
  Expected: FAIL.
- [ ] **Step 5:** Implement.
- [ ] **Step 6:** Run the same command, then `pnpm test`.
  Expected: PASS.
- [ ] **Step 7:** Commit with message "Face detection as an analysis step".

### Task 10: Viewer handles

**Files:**
- Create: `apps/studio/src/lib/handles.ts`, pure maths.
- Test: `apps/studio/test/handles.test.ts` (vitest already includes `apps/*/test`); add `apps/studio/test` to the root `tsconfig.json` include.
- Modify: `apps/studio/src/components/Viewer.tsx` and `apps/studio/src/strings.ts`.
- E2E: `apps/cli/test/studio.e2e.test.ts`.

**Interfaces (`handles.ts`):**
- `type Handle = 'move' | 'n' | 's' | 'e' | 'w' | 'ne' | 'nw' | 'se' | 'sw' | 'rotate'`.
- `handlePoints(corners): Record<Exclude<Handle,'move'>, Point>`.
- `dragTransform(start: { x, y, scale, scaleX, scaleY, rotation, anchorX, anchorY, w, h }, handle: Handle, from: Point, to: Point, mods: { shift: boolean; alt: boolean }): Partial<{ x, y, scale, scaleX, scaleY, rotation }>`:
  - corners give uniform `scale` (Shift: `scaleX`/`scaleY`);
  - edges give one axis;
  - Alt scales around the opposite corner or edge (adjusts x/y);
  - `rotate` gives degrees, with Shift snapping to 15.
- `snap(bounds: Rect, targets: { x: number[]; y: number[] }, threshold: number): { dx: number; dy: number; guides: { x?: number; y?: number } }`.
- `gestureOps(clip, values, localTime): Op[]`: `keyframe.set` for properties with keyframes, `clip.update` for the rest, as one batch.

Viewer behaviour:
- **Handles:** eight handles and a rotate handle in the SVG overlay for the single selected clip.
- **Preview while dragging:** a local preview through `dragProject`, as the move drag does now. On release the ops from `gestureOps` are applied.
- **Snapping:** to frame edges and centres, the safe zone, viewports, and other boxes' edges and centres, within `6 / viewScale` project px. Ctrl or Meta disables it. Guides are drawn in the overlay.
- **Arrow keys:** nudge 1 px, Shift 10 px, through `gestureOps`.
- **Outside the clip:** a gesture with the playhead outside the clip shows `strings.viewer.outsideClip` in the status line.

- [ ] **Step 1: Write failing unit tests in `apps/studio/test/handles.test.ts`:**
  - `se corner drag doubles scale` (box 100×100 at anchor centre, drag by (+50,+50) gives scale 2);
  - `se with shift scales x only when dragged horizontally`;
  - `e edge drag changes scaleX only`;
  - `alt keeps opposite corner fixed` (x shifts by half the growth);
  - `rotate handle 90 degrees`;
  - `shift snaps rotation to 15`;
  - `snap pulls left edge to 0 within threshold`;
  - `gestureOps writes keyframe.set for keyframed x and clip.update for scale`.
- [ ] **Step 2:** Run `pnpm vitest run apps/studio/test/handles.test.ts`.
  Expected: FAIL.
- [ ] **Step 3:** Implement `handles.ts`.
- [ ] **Step 4:** Run the same command.
  Expected: PASS.
- [ ] **Step 5: Write failing e2e tests:**
  - `scales a clip by dragging its corner handle in one undo step` (scale grows; one Ctrl+Z restores it);
  - `dragging an animated clip writes a keyframe at the playhead`;
  - `snaps the clip centre to the frame centre line`.
- [ ] **Step 6:** Implement the Viewer.
- [ ] **Step 7:** Run `pnpm build && pnpm vitest run apps/cli/test/studio.e2e.test.ts apps/studio/test`.
  Expected: PASS, and the "logged no errors" test passes.
- [ ] **Step 8:** Commit with message "Transform handles, snapping and nudging in the viewer".

### Task 11: Filled-clip pan, crop mode and viewer zoom

**Files:**
- Modify: `handles.ts` (`panClamp`, `cropDrag`), `Viewer.tsx` and `strings.ts`.
- Test: `apps/studio/test/handles.test.ts`, plus the e2e file.

**Interfaces:**
- `panClamp(box: Rect, viewport: Rect, dx: number, dy: number): { dx: number; dy: number }`.
- `cropDrag(start, handle, from, to): { crop: Crop; x: number; y: number; scale: number }`, where the kept part stays in place.
- Viewer zoom state `'fit' | 0.5 | 1 | 2`, plus Ctrl+wheel at the pointer and Space-drag pan. The overlay and the canvas use one view transform.

- [ ] **Step 1: Write failing tests:**
  - unit: `panClamp stops at the right edge`; `cropDrag left 25% keeps the right edge fixed`;
  - e2e: `dragging a filled clip past the edge keeps the frame covered` (afterwards `coverage().covers` holds for the clip in `/api/state`); `crop mode cuts the left edge in place`; `zoom 200% shows handles outside the frame`.
- [ ] **Step 2:** Run them.
  Expected: FAIL.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** Run `pnpm build && pnpm vitest run apps/studio/test apps/cli/test/studio.e2e.test.ts`.
  Expected: PASS.
- [ ] **Step 5:** Commit with message "Pan filled clips, crop in place and zoom the viewer".

### Task 12: Inspector layout and faces in the studio

**Files:**
- Modify:
  - `apps/studio/src/components/Inspector.tsx`: a Layout section (Fill, Fit with blurred background, Fit on colour, Stacked) calling `layout.apply` with the selection, or with `track` of the clip under the playhead when nothing is selected. Also Reset transform, Align buttons (`clip.align`), Background controls and Viewport fields.
  - `Viewer.tsx`: a Faces toggle drawing face boxes at the playhead from `/api/state` analysis; "Centre on face" and "Follow face" buttons (`clip.reframe`).
  - `strings.ts`.
- E2E: `apps/cli/test/studio.e2e.test.ts`.

- [ ] **Step 1: Write failing e2e tests:**
  - `Fit with blurred background sets contain and background blur on the selected clip`;
  - `Stacked creates a second track`;
  - `Follow face writes x keyframes` (the project analysis is seeded with synthetic faces through the store);
  - `Reset transform clears scale and position`.
- [ ] **Step 2:** Run them.
  Expected: FAIL.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** Run `pnpm build && pnpm vitest run apps/cli/test/studio.e2e.test.ts`.
  Expected: PASS. Take one screenshot at deviceScaleFactor 1 of a fit-blur clip with handles and the Layout section, and inspect it.
- [ ] **Step 5:** Commit with message "Layout, background and faces in the studio".

### Task 13: Docs, playbook and desktop check

**Files:**
- Modify:
  - `docs/agents/editing-playbook.md`: a worked example, "Landscape interview into 9:16". It uses `layout.apply` with `fit-blur` and then `fill` plus `clip.reframe follow`, and checks with `lynk context`/`lynk frame`. Every op in it must be a real op, which `docs.test.ts` enforces.
  - `AGENTS.md`: the rules of the format mention `viewport`, `background` and placement ops.
  - `README.md`: a feature list line and a provider-free note on face detection.
  - `docs/desktop.md`: face detection runs offline from bundled files.
  - `apps/desktop/test/packaging.test.ts`: assert that `apps/studio/dist/mediapipe` is included through the existing `studio` extraResource. This is a test that `dist/mediapipe/*.wasm` exists after the build.
- [ ] **Step 1:** Write the docs.
- [ ] **Step 2:** Run `pnpm docs:reference && pnpm build && pnpm test && pnpm typecheck`.
  Expected: PASS.
- [ ] **Step 3:** Commit with message "Document placement, reframing and faces".

---

## Final checks

- Run `pnpm build && pnpm test && pnpm typecheck`.
  Expected: all green.
- Dispatch CI (`ci.yml`) and the Release workflow on the branch.
  Expected: Linux and Windows tests green; the release smoke test green with face detection on.
