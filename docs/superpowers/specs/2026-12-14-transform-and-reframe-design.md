# Transform handles and reframing: design

Date: 2026-12-14. Status: approach approved by the user; design for approval.

## Intent

People should be able to size, move, rotate and crop a clip directly in the viewer, the way Premiere's Motion controls and DaVinci Resolve's Transform controls work, instead of typing numbers in the Inspector. The main job this has to do well, in the user's own words, is putting landscape footage into a vertical frame. In practice that means:

- filling the frame and choosing which part is visible;
- fitting it with a blurred background;
- following the speaker;
- stacking two crops of one video.

Everything the mouse can do, an agent must be able to do with one op and no arithmetic, and the agent must be able to check the result from text. That is as much the reason for this work as the handles are.

## Goals

- On-canvas transform handles in the studio viewer to move, scale, stretch, rotate and crop.
- Snapping with guides, keyboard nudging and viewer zoom.
- One undo step per gesture, and dragging that respects keyframes.
- One-click layouts for landscape footage in a vertical frame: fill, fit with a blurred background, fit on a colour, and stacked.
- Panning a filled clip so the right part is in frame, clamped so the frame never shows empty edges, with keyframes for pans over time.
- Face detection as an import analysis step, stored as text data. Ops use it only when asked, for example "centre on the face" or "follow the face". (Approved by the user: detection is analysis, the app decides nothing.)
- Ops that take intent ("fill", "this box", "top-right with 5% margin", "keep this source point centred") and compute the transforms in core.
- `lynk context` reports where every visual clip actually is on screen.

## Non-goals

- No tracking of anything except faces: no body or object detection.
- No automatic edits. Lynk Motion never reframes, moves or crops anything on its own. Detection produces data, and a person or an agent asks for an op that uses it.
- No perspective or corner-pin warping, and no free-form masks. The only new clipping is the rectangular `viewport` described below.
- No group transforms of several clips at once. Multi-selection keeps working as it does today.
- No speaker-to-face matching. Following "whoever is talking" is left to agents, which can combine the transcript's speaker labels with `clip.reframe` per segment.

## Anti-goals (a failure even if everything technically works)

- Preview and export drawing a clip in different places. The box geometry must have one implementation.
- A filled clip showing black or transparent edges because of a pan, zoom or rotation the user did not ask for.
- Media or frames leaving the machine for face detection.
- An agent having to compute scale factors from source dimensions to do what a button does.
- Dragging an animated clip and nothing visibly happening (today's behaviour).
- A layout that falls apart when the footage is cut afterwards.

## What exists today

- **Transform fields.** `TransformSchema` (`packages/core/src/schema/common.ts`) has `x` and `y` (the centre in project pixels), `scale`, `scaleX`, `scaleY`, `rotation`, `anchorX` and `anchorY`.
  - Video and image clips also have `fit` (`cover` | `contain` | `fill` | `none`) and `crop` (fractions per side).
  - `x`, `y`, `scale`, `scaleX`, `scaleY` and `rotation` can be keyframed. The anchor, `fit` and `crop` cannot.
- **How a clip is drawn.** `drawMedia` in `packages/renderer/src/compositor.ts`:
  - crops the source first;
  - then sizes the cropped image against the whole frame according to `fit`;
  - then places it by anchor and transform.
  Animation presets and transitions are added on top of the keyframes by `packages/renderer/src/evaluate.ts` and `animate.ts`. The compositor records each drawn clip's corners in `compositor.boxes`.
- **The viewer.** `apps/studio/src/components/Viewer.tsx` hit-tests those boxes, selects on click, drags to move with `clip.update` on `transform.x/y`, and outlines the selection. It ignores keyframes.
- **The Inspector** edits x, y, scale, rotation, `fit` and `crop` as numbers, with keyframes.
- **Import analysis.** `packages/engine/src/analysis.ts` stores silences, scene changes and loudness per media item. The engine already runs headless Chromium for rendering (`packages/engine/src/browser.ts`).
- **Context.** `lynk context` prints `@x,y ×scale rotation°` for clips that have been moved, but not where the clip ends up on screen.
- **Cutting.** Cuts such as `timeline.removeSilences` and `timeline.removeRange` already cut every unlocked track, so clips on different tracks stay in sync when footage is cut.

## Approaches considered

### Handles

1. **Own SVG handles on the existing overlay (chosen).** The viewer already has an SVG overlay in project coordinates, and the compositor already knows each clip's corners. The handles and their maths are written against Lynk Motion's own transform model: anchor, separate X/Y scale, rotation, crop, fit, viewport and keyframes. This adds no new dependency, and preview, handles and export share one geometry.
2. **react-moveable.** Its feature list fits (drag, resize, rotate, snap), but it transforms DOM elements, while Lynk Motion's clips are pixels on a canvas. Mapping its CSS-transform results back onto anchor, fit, crop and keyframes would be more code than the handles themselves, and its maintenance status is unclear.
3. **Konva or Fabric.js.** They bring handles, but only by taking over the drawing. The studio preview would then no longer use the compositor the export uses, which breaks the promise that preview and export match.

### Face detection

1. **MediaPipe Face Detector (BlazeFace) in the headless Chromium the engine already runs (chosen).** `@mediapipe/tasks-vision` runs as WASM, offline, under Apache-2.0. The model and the WASM files ship with Lynk Motion, and nothing is downloaded at run time.
2. **A native ONNX runtime in Node.** It would add a native dependency per platform to the installer, with no gain over the first approach.
3. **A cloud API.** Rejected, because media would leave the machine.

### The blurred background

1. **A property of the clip (chosen).** `background: { type: "blur", amount, dim } | { type: "color", color }` on video and image clips. The renderer draws the clip's own frame covering the viewport, blurred and darkened, then the clip on top. Cuts, trims, splits and moves carry it automatically because it is one clip.
2. **A duplicate clip on its own track, linked as a group.** Rejected in review: every timeline op would need group-aware logic, and cut footage would produce a track or clip per piece.

## Design

### 1. Viewport: a frame within the frame

Visual clips get an optional `viewport: { x, y, width, height }` in project pixels. The default is the whole frame.

- The clip is drawn only inside its viewport (a rectangular clip path).
- `fit` sizes against the viewport, not the whole frame.
- A missing `x` or `y` centres the clip in the viewport.

This is what makes the stacked layout work: each half is an ordinary filled clip whose viewport is half the frame. It can be panned, keyframed and follow a face. A viewport is static: it cannot be keyframed in this round.

### 2. One geometry in core

The box calculation moves out of the compositor into `packages/core` as pure functions, and the compositor calls them.

- **`mediaBox(project, clip, media, transform)`.** It returns the drawn quad of a video or image clip and its axis-aligned bounds, given:
  - the source display size: the probe's width and height after rotation metadata;
  - `crop`, `fit` and `viewport`;
  - an already evaluated transform.
  Shape and three clips get the same function. Text and captions depend on font measurement, so their size stays in the renderer, and core reports only their position.
- **Evaluating transforms.** Keyframe evaluation is already pure; it is used for the transform in core.
  - The preset and transition offsets (`evaluate.ts`/`animate.ts`) are also pure maths. They move from `packages/renderer` into `packages/core`, so the box core reports at a time is the box that is drawn at that time. The renderer imports them from core.
- **`coverage(box, viewport)`.** It reports whether the box covers the viewport, which edges are uncovered, and how much of the box lies outside the frame.
- **Inverse helpers for the ops:**
  - the transform that fits a clip's box into a target rectangle;
  - the `x`/`y` that put a given source point at the viewport centre, clamped so a covering clip keeps covering at the given zoom.
- **Pixel check.** After the switch, existing renders must match pixel for pixel, with one deliberate exception: `fit: "none"` now uses the source display size. Today it uses the decoded frame size, which differs between preview (proxy, at most 960 px) and export (up to 1.5× the project's longest side). That was a preview/export mismatch, and it is fixed here. The export tests guard everything else.

### 3. Ops (`packages/core/src/ops/`)

All of these are:
- atomic and validated, one undo step each;
- available in the studio, CLI, MCP and over HTTP like every op;
- failing with a `code`, a `path` and a `hint`, as usual.

**Keyframes and `at`.** Ops that only change `x`, `y`, `scale`, `scaleX`, `scaleY` or `rotation` accept `at` (clip-local seconds). They also write keyframes when those properties already have keyframes. An op that has to change `fit`, `crop`, `viewport` or `background` rejects `at`, with a hint to use `clip.reframe` for keyframed framing.

**`clip.place`:** `{ id, to }`. `to` is one of:
- `"fill"`: cover the viewport. Sets `fit: "cover"` and resets scale and position.
- `"fit"`: fit inside the viewport. Sets `fit: "contain"`.
- `{ box: { x, y, width, height } }`: fit inside this rectangle, in project pixels. An optional `align` (`"center"` by default, or an edge or corner) places it inside the box.
- `{ region, size, margin? }`: picture-in-picture by name.
  - `region` is one of `"top-left"`, `"top"`, `"top-right"`, `"left"`, `"center"`, `"right"`, `"bottom-left"`, `"bottom"`, `"bottom-right"`.
  - `size` (0..1) is the fraction of the frame width.
  - `margin` (0..0.5) is a fraction of the frame width.

**`clip.align`:** `{ id, to: "frame" | clipId, edge }`, where `edge` is `"left"`, `"hcenter"`, `"right"`, `"top"`, `"vcenter"` or `"bottom"`.

**`clip.reframe`:** for a clip that covers its viewport. It chooses what is visible.
- `{ id, focus: { x, y }, zoom?, at? }`: keep this source point (in pixels) at the viewport centre, clamped so the viewport stays covered. `zoom` (≥ 1) is extra scale on top of cover.
- `{ id, focus: "face", at }`: use the detected face nearest the current framing at that moment.
- `{ id, follow: "face", pick?, smooth? }`: write position keyframes so the clip follows one face.
  - **Which face:** the face nearest the current framing at the clip's start, or the one nearest `pick: { x, y }` in source pixels. That lets an agent say "the person on the right".
  - **Staying on it:** a face counts as the same face in the next sample if its centre moved less than half its width. The follow sticks to the chosen face and does not jump to a larger one.
  - **Gaps:** if the face is lost for more than a second, or at a scene change, it switches to the face nearest the current framing. Sections without any face hold the last framing.
  - **Keyframes:** there is one sample per detection frame, smoothed over `smooth` seconds (default 0.5). That is then reduced to the fewest keyframes that stay within 4 project pixels of the smoothed path. At a detected scene change the framing jumps instead of gliding. The result is ordinary keyframes that can be edited by hand.
- **Errors:** on a clip that does not cover its viewport, `clip.reframe` fails with a hint to apply `clip.place … "fill"` first. Without face data it fails with a hint to run `lynk analyze --faces`.

**`layout.apply`:** `{ ids | track, layout }`. It takes one or more clip ids, or a track id meaning all its video clips, so it also works on footage that has already been cut.
- `"fill"`: `clip.place "fill"` on each clip.
- `"fit-blur"`: fits each clip and sets `background: { type: "blur" }` with the default blur and dim from core. Both can be adjusted on the clip afterwards.
- `"fit-color"`: fits each clip and sets `background: { type: "color", color }` (default black).
- `"stacked"`:
  - each clip gets the top half of the frame as its viewport, with `fit: "cover"`;
  - a copy of it goes on one new track directly above with the bottom half as viewport;
  - each half gets its own `focus` (`focus: [{x,y},{x,y}]`, or `"faces"` for the two largest faces found in that clip's range, left to top and right to bottom).
  All copies of one call share that one new track. Cutting later still keeps the halves in sync, because cuts cut every unlocked track.
- It returns the ids of the clips it changed and created.

Existing `clip.update` keeps working for direct values. The studio handles produce plain `clip.update` and `keyframe.set` ops, so an agent reading the history sees ordinary values.

### 4. Face detection as analysis

- **What is stored.** A new `faces` field on `AnalysisSchema`: `{ model, sampleRate, frames: [{ t, faces: [{ x, y, w, h, score }] }] }`, in source pixels, sampled at 4 fps from the proxy. It also holds a summary per scene segment (between detected scene changes): the number of faces and the median box of each. That summary is what the context prints.
- **When it runs.** During `lynk import` and `lynk analyze`, for video and image media, in a page of the headless Chromium session the engine already manages. The page uses `@mediapipe/tasks-vision` and the BlazeFace model, served from the engine's static routes.
  - `lynk analyze --faces` reruns only this step.
  - `LYNK_FACES=0` or `--no-faces` skips it.
  - When Chromium is unavailable, the step is skipped with a warning in the analysis, and the import does not fail.
- **No downloads at run time.** The model and the WASM are vendored into the repository with their licences and bundled in the desktop app.
- **Which model.** The builder checks on real talking-head footage whether the short-range model finds faces at typical vlog and podcast distances. If it does not, the full-range model is used. The choice is recorded in `model`.

### 5. What the agent reads

`lynk context` gains, per visual clip with a known box:
- `box L,T W×H`, and the rotation if there is one;
- `viewport …` when it is not the whole frame, and `background blur|color` when set;
- one of `covers frame`, `covers viewport`, `bars top+bottom`, `bars left+right`, `partly outside frame (N%)` or `outside frame`.

For clips with keyframes or presets it reports the box at the clip's start and adds `animated`. Per media item it prints the face summary per scene segment, for example `faces 0:00–0:04 1× at x 1220–1480 (of 1920)`. The `get_context` MCP tool returns the same text, and `lynk frame` remains the way to look.

`docs/reference` is generated from the schemas and picks up the new ops and fields. The editing playbook gets a worked example: a landscape interview into 9:16 with `layout.apply`, `clip.reframe follow`, and a check with `lynk context` and `lynk frame`.

### 6. The studio

Selecting a visual clip in the viewer shows its box with eight handles and a rotation handle above the top edge.

- **Move:** drag inside the box.
- **Scale:** drag a corner; proportions are kept. Shift scales width and height separately.
- **Stretch:** drag the middle of an edge to stretch along one axis.
- **Scale origin:** scaling happens around the anchor; with Alt, around the opposite corner or edge.
- **Rotate:** drag the rotation handle; Shift snaps to 15°.
- **Filled clips:** for a clip that covers its viewport, dragging inside moves what is visible and stops at the edges, so the viewport stays covered. Alt-drag releases the clamp.
- **Crop mode:** press C, or use a button in the viewer toolbar. The handles cut away source edges in place: the part that stays does not move or rescale.
  - The gesture writes `crop` plus a compensating `scale`/`x`/`y`.
  - If those transform properties have keyframes, the compensation goes into keyframes at the playhead, and the status line says the crop applies to the whole clip.
  - The cropped-away part shows dimmed while in crop mode.
- **Snapping:** to frame edges and centre lines, the vertical safe zone, viewports, and the edges and centres of other visible clips. It works within 6 screen pixels and shows guide lines while you drag. Ctrl (Cmd on macOS) turns it off during the drag.
- **Keyboard:** the arrow keys nudge 1 project pixel, Shift+arrows 10.
- **Viewer zoom:** Fit, 50%, 100% and 200%. Ctrl+scroll zooms at the pointer and Space-drag pans, so handles outside the frame can be reached. The part of a clip outside the frame shows dimmed.
- **Keyframes:** if a property being changed has keyframes, the gesture writes a keyframe at the playhead, as the Inspector does now; otherwise it writes base values. A gesture while the playhead is outside the clip does nothing, and the status line says why.
- **Undo:** one gesture is one op batch and one undo step. While dragging, the preview updates locally; the ops are applied on release, as the move drag already does.
- **Inspector:**
  - a Layout section with Fill, Fit with blurred background, Fit on colour and Stacked;
  - Reset transform;
  - the align buttons;
  - Background (none, blur amount and dim, colour);
  - Viewport.
  The layout buttons apply to the selected clips. With nothing selected, they apply to every video clip on the track under the playhead.
- **Faces:** a toggle in the viewer toolbar shows the detected face boxes at the playhead. "Centre on face" and "Follow face" call `clip.reframe`.
- **Strings and style:** all new UI strings go in `apps/studio/src/strings.ts`, in the existing visual style.

### 7. Desktop app

The only desktop change is bundling the MediaPipe files with the studio and engine. The release workflow's smoke test already imports a video, so it exercises face detection too once that step is on by default.

## Testing

- **Core geometry:**
  - unit tests for `mediaBox`, `coverage` and the inverse helpers per `fit`, crop, viewport, rotation metadata, anchor, keyframes, presets and transitions;
  - a render comparison before and after the compositor switch that requires identical pixels, except for the deliberate `fit: "none"` change, which gets its own test.
- **Ops,** each in `packages/core/test/ops.test.ts`:
  - the clamp: a `focus` near a source edge never uncovers the viewport;
  - keyframe writing and the `at` rejection;
  - `follow`: sticking to the chosen face, `pick`, gaps, scene jumps and keyframe reduction;
  - `layout.apply` on several cut clips: stacked copies share one track and stay aligned after `timeline.removeSilences`;
  - agent-facing errors.
- **Face detection:** an engine test on a fixture with a face. FFmpeg's test sources contain no face, so the fixture is a short permissively licensed still or clip turned into a video, with its source and licence noted next to the test fixtures. Other tests check that detection runs offline and that a missing Chromium skips the step.
- **Context:** snapshot tests for the box, viewport, background and coverage lines.
- **Studio,** as e2e tests in `apps/cli/test/studio.e2e.test.ts`:
  - drag a corner handle, then check the scale and that it was one undo step;
  - drag a filled clip past its edge and check that it stays covered;
  - drag an animated clip and check that a keyframe is written;
  - crop in place;
  - snapping to the centre line;
  - the Fit with blurred background button.

## Left to the builder

- The storage shape of `faces.frames` if it gets large, for example a separate `faces.json` next to the analysis.
- The smoothing method for `follow` (moving average or a critically damped spring), as long as it is deterministic and tested.
- Handle size and colours, within the existing studio tokens.
- How the blurred background is computed (canvas blur filter, or a scaled-down copy blurred and scaled up for speed), as long as preview and export match.

## Calls made in review (not discussed with the user)

- **The blurred background** is a clip property instead of a duplicate clip, so layouts survive cutting. The group concept is dropped.
- **A rectangular `viewport`** is added, so stacked halves can be panned and can follow faces.
- **Animation presets and transitions** move into core, so the box core reports is the box that is drawn.
- **Following a face** sticks to the chosen face (nearest the framing, or `pick`) instead of following "the biggest" or "the speaker".
- **`fit: "none"`** uses the source display size, which fixes a preview/export mismatch. Existing `fit: "none"` exports of large sources will render at a different size.
- **Crop mode** cuts in place by compensating scale and position.
