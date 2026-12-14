# Transform handles and reframing: design

Date: 2026-12-14. Status: approved approach, design for review.

## Intent

People should be able to size, move, rotate and crop a clip directly in the viewer, the way Premiere's Motion controls and DaVinci Resolve's Transform controls work, instead of typing numbers in the Inspector. The main job this has to do well is putting landscape footage into a vertical 9:16 frame: filling the frame and choosing which part is visible, fitting it with a blurred background, following the speaker, and stacking two crops of one video.

Everything the mouse can do, an agent must be able to do with one op and no arithmetic, and the agent must be able to check the result from text. That is the reason for this work as much as the handles are.

## Goals

- On-canvas transform handles in the studio viewer: move, scale, stretch, rotate, crop.
- Snapping with guides, keyboard nudging, viewer zoom, one undo step per gesture, keyframe-aware dragging.
- One-click layouts for landscape-in-vertical: fill, fit with blurred background, fit with a colour, stacked.
- Panning a filled clip so the right part is in frame, clamped so the frame never shows empty edges, with keyframes for pans over time.
- Face detection as an import analysis step, stored as text data, with ops that use it on request ("centre on the face", "follow the face").
- Ops that take intent ("fill", "this box", "top-right with 5% margin", "keep this source point centred") and compute transforms in core.
- `lynk context` reports where every visual clip actually is on screen.

## Non-goals

- No tracking of arbitrary objects, only faces. No body or object detection.
- No automatic edits. Lynk Motion never reframes, moves or crops anything by itself. Detection produces data; a person or an agent asks for an op that uses it.
- No perspective/corner-pin warping, no masks other than the existing crop and wipe.
- No group transforms of several clips at once in this round. Multi-selection keeps working as today.

## Anti-goals (would make this a failure even if it works)

- Preview and export drawing a clip in different places. The box geometry must have one implementation.
- A filled clip showing black or transparent edges because of a pan, a zoom or a rotation the user did not ask for.
- Media or frames leaving the machine for face detection.
- An agent having to compute scale factors from source dimensions to do something a button does.
- Dragging an animated clip silently doing nothing (today's behaviour).

## What exists today

- `TransformSchema` (`packages/core/src/schema/common.ts`): `x`, `y` (centre in project pixels), `scale`, `scaleX`, `scaleY`, `rotation`, `anchorX`, `anchorY`. Video and image clips also have `fit` (`cover` | `contain` | `fill` | `none`) and `crop` (fractions per side). Of these, `x`, `y`, `scale`, `scaleX` and `scaleY` and `rotation` can be keyframed; the anchor, `fit` and `crop` cannot.
- The compositor (`packages/renderer/src/compositor.ts`) computes each clip's drawn box from the media size, `fit`, `crop` and the transform, draws it, and records the four corners in `compositor.boxes`.
- The viewer (`apps/studio/src/components/Viewer.tsx`) hit-tests those boxes, selects on click, drags to move by writing `transform.x/y` with `clip.update`, and outlines the selection. It ignores keyframes, so dragging an animated clip has no visible effect.
- The Inspector edits x, y, scale, rotation, fit and crop as numbers, keyframe-aware.
- Import analysis (`packages/engine/src/analysis.ts`) stores silences, scene changes and loudness per media in `AnalysisSchema`. Headless Chromium is already started for rendering (`packages/engine/src/browser.ts`).
- `lynk context` prints `@x,y ×scale rotation°` for moved clips, but not where a clip ends up on screen.

## Approaches considered

1. **Own SVG handles on the existing overlay (chosen).** The viewer already has an SVG overlay in project coordinates and the compositor already knows each clip's corners. Handles and their maths are written against Lynk Motion's own transform model: anchor, separate X/Y scale, rotation, crop, fit and keyframes. No new dependency, and preview, handles and export share one geometry.
2. **react-moveable.** Mature feature list (drag, resize, rotate, snap), but it is built to transform DOM elements, while Lynk Motion's clips are pixels on a canvas. Mapping its CSS-transform results back onto anchor, fit, crop and keyframes would be more code than the handles themselves, and its maintenance status is unclear.
3. **Konva or Fabric.js.** They bring handles, but only by owning the drawing. The studio preview would then no longer be the same compositor the export uses, which breaks the core promise that preview and export match.

For face detection:

1. **MediaPipe Face Detector (BlazeFace) in the headless Chromium the engine already runs (chosen).** `@mediapipe/tasks-vision` runs as WASM in the browser, offline, Apache-2.0. The model and WASM files ship with Lynk Motion; nothing is downloaded at run time.
2. **A native ONNX runtime in Node.** Adds a native dependency per platform to the installer for no gain over approach 1.
3. **A cloud API.** Rejected: media would leave the machine.

## Design

### 1. One geometry in core

Move the box calculation out of the compositor into `packages/core` as pure functions:

- `mediaBox(project, clip, media, t)`: the drawn quad of a video or image clip at clip-local time `t`, from the source size (after rotation metadata), `fit`, `crop`, the evaluated transform (keyframes applied) and the anchor. Returns corners in project pixels plus the axis-aligned bounds.
- The same for shape and three clips, which have known sizes. Text and caption sizes depend on font measurement and stay in the renderer; for them core reports position only.
- `coverage(box, frame)`: whether the box covers the whole frame, which edges are uncovered (top, bottom, left, right) and how much of the box lies outside the frame.
- Inverse helpers the ops need: the transform that puts a clip's box into a target rectangle, and the x/y that put a given source point at a given frame point, clamped so a covering clip keeps covering.

The compositor calls `mediaBox` instead of its own maths, so the export, the preview, the handles and the agent all use the same numbers. Existing renders must not change by a pixel: the export tests guard that.

### 2. Ops (in `packages/core/src/ops/`)

All are atomic, validated, one undo step, available in the studio, CLI, MCP and HTTP like every op. When a property already has keyframes, or `at` is given, the op writes keyframes at that clip-local time instead of base values. Errors carry `code`, `path` and `hint` as usual.

- `clip.place`: `{ id, to }`, where `to` is one of:
  - `"fill"`: cover the frame (sets `fit: "cover"`, resets scale and position).
  - `"fit"`: fit inside the frame (sets `fit: "contain"`).
  - `{ box: { x, y, width, height } }`: fit inside this rectangle in project pixels.
  - `{ region: "top-left" | "top" | "top-right" | "left" | "center" | "right" | "bottom-left" | "bottom" | "bottom-right", size: 0..1, margin?: 0..0.5 }`: picture-in-picture by name; `size` is the fraction of the frame width, `margin` a fraction of the frame width.
  - Optional `align` inside a box: `"center"` (default) or an edge or corner.
- `clip.align`: `{ id, to: "frame" | clipId, edge: "left" | "hcenter" | "right" | "top" | "vcenter" | "bottom" }`.
- `clip.reframe`: for a clip that fills the frame. Chooses what is visible.
  - `{ id, focus: { x, y } }`: source pixels to keep at the frame centre, clamped so the frame stays covered. Optional `zoom` (≥ 1, extra scale on top of cover) and `at` (clip-local seconds, writes a keyframe).
  - `{ id, focus: "face" }`: uses the detected face nearest the frame centre at the playhead time `at` (required).
  - `{ id, follow: "face", smooth?: seconds }`: writes position keyframes so the clip follows the main face. One keyframe per detection sample after smoothing, then reduced to the fewest keyframes that stay within a few pixels of the smoothed path. At each detected scene change the framing jumps instead of gliding. Sections without a face hold the last framing. The result is ordinary keyframes that can be edited by hand.
- `layout.apply`: `{ id, layout }` for landscape footage in a portrait frame:
  - `"fill"`: same as `clip.place` with `"fill"`.
  - `"fit-blur"`: the clip is fitted; a duplicate on a new track directly below it is set to cover with blur, darkened slightly, linked by a shared `group` value so the studio can select both. `group` is a new optional string on visual clips (schema change, documented in the generated reference); clicking one clip of a group in the viewer selects the whole group, and Alt-click selects only that clip. Default blur and darkening are constants in core, adjustable afterwards on the background clip like any clip.
  - `"fit-color"`: the clip is fitted on a solid shape clip in a given colour (default black).
  - `"stacked"`: the clip is duplicated; the two copies each fill half of the frame (top and bottom) through `crop` and placement, each with its own `focus` (`{ focus: [{x,y},{x,y}] }`, or `"faces"` to use the two largest detected faces).
  It returns the ids of the clips it created.

Existing `clip.update` keeps working for direct values; the studio handles produce plain `clip.update` and `keyframe.set` ops, so an agent reading the history sees ordinary values.

### 3. Face detection as analysis

- New `faces` field on `AnalysisSchema`: `{ model, sampleRate, frames: [{ t, faces: [{ x, y, w, h, score }] }] }` in source pixels, sampled at 4 fps from the proxy. Plus a derived summary per scene segment (between detected scene changes): number of faces and the median box of each, which is what the context prints.
- Runs during `lynk import` and `lynk analyze` for video and image media, in a page of the headless Chromium session the engine already manages, with `@mediapipe/tasks-vision` and the BlazeFace short-range model served from the engine's static routes. `lynk analyze --faces` reruns only this step; `LYNK_FACES=0` or `--no-faces` skips it. When Chromium is unavailable the step is skipped with a warning in the analysis, not an import failure.
- The model and WASM are vendored into the repository, with their licences, and bundled in the desktop app. Nothing is fetched at run time.
- The builder checks on real talking-head footage whether short-range detects faces at typical vlog and podcast distances; if it does not, the full-range model is used instead. This choice is recorded in the analysis (`model`).

### 4. What the agent reads

`lynk context` gains, per visual clip with a known box: `box L,T W×H`, rotation if any, and one of `covers frame`, `bars top+bottom`, `bars left+right`, `partly outside frame (N%)` or `outside frame`. With keyframes it reports the box at the clip's start and notes `animated`. Per media it prints the face summary per scene segment, for example `faces 0:00–0:04 1× at x 1220–1480 (of 1920)`. The `get_context` MCP tool returns the same text. `lynk frame` stays the way to look.

The reference docs (`docs/reference/ops.md`) are generated from the op schemas, and the editing playbook gets a worked example: a landscape interview into 9:16 with `layout.apply`, `clip.reframe follow`, and a check with `lynk context` and `lynk frame`.

### 5. The studio

Selecting a visual clip in the viewer shows its box with eight handles and a rotation handle above the top edge.

- **Move:** drag inside the box. **Scale:** drag a corner (keeps proportions; Shift scales width and height separately). **Stretch:** drag an edge midpoint (one axis). Scaling is around the anchor; Alt scales around the opposite corner or edge. **Rotate:** drag the rotation handle; Shift snaps to 15°.
- **Filled clips:** for a clip with `fit: "cover"` that covers the frame, dragging inside moves what is visible and stops at the edges so the frame stays covered. Alt-drag releases the clamp.
- **Crop mode:** C, or a button in the viewer toolbar. The handles then cut away source edges (writes `crop`); the cropped-away part shows dimmed.
- **Snapping:** to frame edges and centre lines, the vertical safe zone, and the edges and centres of other visible clips, within 6 screen pixels, with guide lines while dragging. Ctrl (Cmd on macOS) while dragging turns it off.
- **Keyboard:** arrows nudge 1 project pixel, Shift+arrows 10. Delete keeps its current meaning.
- **Viewer zoom:** Fit, 50%, 100%, 200%, Ctrl+scroll to zoom at the pointer, Space-drag to pan, so handles outside the frame can be reached. The area outside the frame shows the clip dimmed.
- **Keyframes:** if the property being changed has keyframes, a gesture writes a keyframe at the playhead (as the Inspector does now); otherwise it writes base values. A gesture outside the clip's time range does nothing and says why in the status line.
- **Undo:** one gesture is one op batch and one undo step. While dragging, the preview updates locally without writing; the ops are applied on release (as the move drag does today).
- **Inspector:** a Layout section with buttons for Fill, Fit with blurred background, Fit with colour, Stacked, plus Reset transform and the align buttons. A "Faces" toggle in the viewer toolbar shows detected face boxes at the playhead. "Centre on face" and "Follow face" call `clip.reframe`.
- All new UI strings go in `apps/studio/src/strings.ts`, in the existing visual style.

### 6. Desktop app

No desktop-specific changes beyond bundling the MediaPipe files with the studio and engine. The desktop smoke test in the release workflow imports a video, so it also exercises face detection once the step is on by default.

## Testing

- **Core geometry:** unit tests for `mediaBox` and `coverage` per `fit`, crop, rotation metadata, anchor and keyframes. A test renders frames before and after the compositor switch and requires identical pixels.
- **Ops:** each op in `packages/core/test/ops.test.ts`, including the clamp (`focus` near a source edge never uncovers the frame), keyframe writing, `follow` reduction and scene jumps, and agent-facing errors (for example `clip.reframe` on a clip that does not cover the frame, `focus: "face"` without face data).
- **Face detection:** an engine test on a fixture video with a face. FFmpeg's test sources have no face, so the fixture is a short, permissively licensed clip or a still image converted to video; its source and licence go in the test fixtures README. It is checked that detection runs offline and that a missing Chromium skips the step.
- **Context:** snapshot tests for the box and coverage lines.
- **Studio:** e2e tests in `apps/cli/test/studio.e2e.test.ts`: drag a corner handle and check scale and one undo step; drag a filled clip past the edge and check it stays covered; drag an animated clip and check a keyframe is written; crop mode; snapping to the centre line.

## Left to the builder

- The exact shape of the `faces.frames` storage if it gets large (for example a separate `faces.json` next to the analysis).
- The smoothing method for `follow` (a moving average or a critically damped spring are both fine), as long as it is deterministic and tested.
- Handle size and colours within the existing studio tokens.
- Whether the blurred background uses the existing `blur` filter at a fixed radius or a scaled-down proxy for speed, as long as preview and export match.
