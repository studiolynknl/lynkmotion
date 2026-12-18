# AGENTS.md

Instructions for AI agents. There are two kinds of work in this repository: editing a video project with Lynk Motion, and changing Lynk Motion's own code. The first part is for editing; [Working on the code](#working-on-the-code) is for the second.

## Editing a video

A project is a folder. `project.json` holds the whole edit: settings, media, tracks of clips, markers. You change it only through **ops**, small JSON operations that are validated and applied atomically. You never need to watch the video: the context gives you the transcript with timecodes, the silences and scene changes, and you can render any frame to look at the result.

### The loop

1. **Read.** `get_context` (CLI: `lynk context <dir>`) returns a compact Markdown view: media, tracks and clips with ids and times, the spoken text as sentences with word-id ranges, silences, scene cuts under video clips and beats under audio clips (in timeline seconds), the audio settings that are on, and the catalogue of presets, templates, fonts and scenes. Pass `words: true` (`--words`) when you need every word id for word-level cuts or caption fixes. On a long project, pass `from` and `to` (`--from`, `--to`) to read the spoken text of one part only.
2. **Plan** the edit against the brief. The [editing playbook](docs/agents/editing-playbook.md) describes what makes a short social video work and gives worked op batches. Then announce your plan with `report_progress` (`lynk progress <dir> --steps "Cut|Captions|Export" --current 0`) before your first edit, advance `current` after each step, and finish with `done: true` (`--done`). The person sees these steps in the studio.
3. **Apply** a batch with `apply_ops` (`lynk ops <dir> '<json>'`). A batch is all or nothing and is one undo step. On failure nothing changes, and the error tells you which op failed (`opIndex`), why (`code`), where (`path`) and how to fix it (`hint`). Read the hint, fix that op, and send the batch again.
4. **Look.** `render_frame` (`lynk frame`) returns a PNG of one moment, drawn by the same renderer as the export. `render_contact_sheet` (`lynk sheet`) shows the whole edit as a grid of frames with timecodes. Check text placement, safe zones and timing before you export.
5. **Export** with `export` (`lynk export --preset tiktok`). The result reports size, bitrate and warnings, for example an aspect ratio that does not match the platform.

If the person has the studio open, your edits show up there live, and they can undo them.

Every edit records who made it. Edits through MCP carry the source `mcp`, the CLI `cli`, and the person's own edits in the editor `studio`. Lynk Motion also has a chat of its own (Claude or ChatGPT with the person's API key), which runs this same loop with these same tools on the open project; its edits carry the source `assistant`. When you work through MCP, the studio shows your `report_progress` steps next to the video. Its chat panel shows who is connected ("Verbonden met Claude") and a row per tool call, such as "3 bewerkingen toegepast" or "Bekijkt beeld op 0:12", built from the tool name and a few details, never from your arguments. The person types their question in your app, not in that panel.

### MCP tools

| tool | CLI | use it to |
|---|---|---|
| `create_project` | `lynk init` | make a new project folder |
| `get_context` | `lynk context` | read the project as compact Markdown |
| `get_project` | `lynk project` | read the full `project.json` |
| `get_reference` | `lynk reference` | look up the schema, every op and its fields, the presets |
| `apply_ops` | `lynk ops` | change the edit |
| `undo` / `redo` | `lynk undo` / `lynk redo` | step back or forward one batch |
| `report_progress` | `lynk progress` | tell the person your steps and which one you are on |
| `import_media` | `lynk import` | add video, audio or images (analysed on import) |
| `transcribe` | `lynk transcribe` | get a word-level transcript, or import SRT/VTT/JSON |
| `render_frame` | `lynk frame` | see one frame |
| `render_contact_sheet` | `lynk sheet` | see the whole edit at a glance |
| `export` | `lynk export` | render and encode the MP4 |
| `list_presets` | `lynk presets`, `lynk providers` | see platforms, quality levels and configured providers |
| `cutout` | `lynk cutout` | cut a person or product out of an image or video |

Tools that work on a project take a `project` folder. **Ask the person which project to edit before you start**, and pass its folder with every call. When `lynk mcp` runs without a folder (the config the studio's Connect dialog copies), a tool called without `project` changes nothing: it refuses and names the project open in the studio, for example "Ask the person which project to edit. Open in the studio: Mijn tuin (/Users/an/Mijn tuin). Then pass project: '/Users/an/Mijn tuin'". `get_context` without `project` lists the project open in the studio and the recent projects, so you can ask "Shall I edit Mijn tuin?". Without `project`, the tools use only the folder passed to `lynk mcp <dir>`, or the last project you created with `create_project`.

### Rules of the format

- Times are seconds on the timeline. They are snapped to the frame grid. Ops also accept `"1.5s"`, `"00:00:01:15"` (hh:mm:ss:frames) and `"m:ss.s"`.
- Keyframe times, animation timing and caption word times are relative to the start of their clip.
- Track index 0 is the bottom layer. Higher tracks draw on top.
- Clips on one track never overlap. `clip.add` and `clip.move` fail with `CLIP_OVERLAP` and suggest a free track, unless you pass `mode: "overwrite"` or `mode: "ripple"`.
- A video clip plays source time `in` to `in + duration × speed`. Asking for more source than exists fails with `SOURCE_RANGE` and tells you the longest duration that fits.
- Audio clips go on audio tracks; everything else, including video with sound, goes on visual tracks.
- Ids have a prefix (`m_` media, `t_` track, `c_` clip, `w_` word, `mk_` marker). Use the ids from the context; you may also give new clips your own id in `clip.add` so later ops in the same batch can refer to it.
- `timeline.removeRange`, `timeline.removeSilences` and `timeline.removeWords` cut every unlocked track and close the gap. Lock a music track with `track.update` first if it should keep playing under the cuts. `timeline.removeSilences` cuts only where nobody talks. Music never votes, ducked or not, locked or not (music: an audio clip without transcript words, or a clip with `duckUnderSpeech`), so an untranscribed voice-over is cut like music; the op warns when that happens, so transcribe voice-overs first. Every other audible clip must be analysed and silent there, including clips on locked tracks, which vote but are never cut; an unanalysed clip blocks. The op warns which clips kept silences from being cut. After `clip.remove` without ripple, `timeline.ripple` closes the gaps left on that one track.
- Video and audio clips have three optional sound fields, set with `clip.update`: `duckUnderSpeech` (dB to lower the clip while another clip speaks, −30 to 0, `null` off), `normalize` (bring the clip to −14 LUFS from its measured loudness, at most ±12 dB) and `denoise` (remove steady noise; the original audio plays until the cleaned file is ready). Preview and export apply the same gains.
- `project.update` with `settings` snaps clips to a new `fps` (clips that touched stay touching, and none runs past its source). A new `width` or `height` rescales nothing and warns, naming the clips with pixel positions or sizes that may no longer fit.
- Captions hold their own words, so you can fix them with `captions.editWord` without touching the transcript. Cuts keep them in sync. If you change the transcript itself, run `captions.generate` again.
- Transcribing media that already has a transcript is refused, because hand corrections would be lost; `all` skips it. Pass `force` (CLI `--force`) only when the user wants a fresh transcript.
- Unknown preset, template or scene names are errors, not silent defaults. The hint lists the valid names.
- A visual clip's `transform` has `x`/`y` (the anchor point, default the centre of its viewport), `scale`, `scaleX`/`scaleY`, `rotation`, `anchorX`/`anchorY`. Video and image clips first fit their source into the viewport with `fit` (`cover`, `contain`, `fill`, `none`) after `crop` (fractions per side).
- `viewport` is the rectangle of the frame a clip is drawn into (default: the whole frame); nothing outside it is drawn. `background` (`blur` or `color`) fills the viewport behind a fitted video or image.
- Place clips with ops instead of computing pixels: `clip.place` (fill, fit, a box or a named region), `clip.align` (to the frame or another clip), `clip.reframe` (centre a source point or a face, or follow a face) and `layout.apply` (fill, fit-blur, fit-color or stacked, on clips or a whole track). The context gives each clip's box and whether it `covers frame`.

### Reference

- [docs/reference/ops.md](docs/reference/ops.md): every op and its fields, and the error codes.
- [docs/reference/clips.md](docs/reference/clips.md): the clip types and their fields.
- [docs/reference/project.md](docs/reference/project.md): `project.json`, transforms, animations, transitions, filters, text styles.
- [docs/reference/presets.md](docs/reference/presets.md): animation presets, text and caption styles, templates, 3D scenes, fonts.
- [docs/reference/project.schema.json](docs/reference/project.schema.json): JSON Schema for `project.json`.
- [docs/agents/editing-playbook.md](docs/agents/editing-playbook.md): how to make a good edit, with worked examples.

The reference is generated from the code (`pnpm docs:reference`), so it matches the version you are running. `get_reference` returns the same text.

## Working on the code

Read [CONTRIBUTING.md](CONTRIBUTING.md) first. The short version:

- `pnpm install`, `pnpm setup:browser`, `pnpm build`, then `pnpm test` and `pnpm typecheck`. Tests need FFmpeg on the `PATH` and the built studio.
- `packages/core` is pure TypeScript with no Node or DOM APIs: schema, ops, captions, transcript mapping, context and reference. Every op lives in `packages/core/src/ops/` and must have tests in `packages/core/test/ops.test.ts`.
- `packages/renderer` draws frames. Preview and export use the same code, so a change shows up in both.
- `packages/engine` is the Node side: project store, FFmpeg, analysis, providers, frame server, export.
- `apps/cli` has the CLI, the studio server and the MCP server. All three call the shared actions in `apps/cli/src/actions.ts`; add a capability there and expose it in all three. The MCP tools live in one table, `apps/cli/src/tools.ts`, which the in-app assistant (`apps/cli/src/assistant/`) uses too, without `create_project`.
- Every edit says who made it: `studio` (the editor), `cli`, `mcp`, `assistant` (the in-app chat) or `import`. The studio server's `/api/ops` refuses a batch without a `source` rather than assuming `studio`; the studio uses the source to tell an agent's work from hers.
- `apps/studio` is the React editor. UI strings live in `apps/studio/src/strings/` (`nl.ts` and `en.ts`).
- `apps/desktop` is the desktop app for Windows and macOS: an Electron window around the studio, with FFmpeg, Chromium and whisper.cpp bundled and updates from GitHub releases. It reuses `apps/cli` and the engine and adds no editing logic of its own. See [docs/desktop.md](docs/desktop.md).
- After changing the schema, an op or a preset, run `pnpm docs:reference` and commit the result. A test fails when the reference is out of date, when README misses a CLI command, or when this file misses an MCP tool.
- Write the failing test first. Errors that agents can hit need a `code`, a `path` where it helps, and a `hint` that says how to fix it.
