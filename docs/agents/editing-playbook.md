# Editing playbook

How to make a good short social video with Lynk Motion. Part one is the craft: what the edit should do. Part two is recipes: op batches you can adapt. The ids in the examples (`t_main`, `c_talk`, `m_talk`, `w_…`) are placeholders; take the real ones from `get_context`.

These are working guidelines for vertical talking-head and product videos, not laws. When the person gives you a brief, a brand style or an example they like, follow that instead.

## Ask which project first

Through MCP, ask the person which project to edit before you change anything, then pass its folder as `project` with every call. `get_context` without `project` names the project open in the studio and the recent projects, so you can ask "Shall I edit Mijn tuin?". A tool called without `project` refuses and names the open project. This does not apply when `lynk mcp` was started with a folder, or to a project you created yourself.

The chat inside Lynk Motion is different: it always works on the project the person has open, so it does not ask, and its edits carry the source `assistant` (yours through MCP carry `mcp`). Its progress steps show inside its reply in the chat.

## Tell the person your plan

Before your first edit, call `report_progress` once with all your steps (`lynk progress <dir> --steps "Cut|Captions|Export" --current 0`). Steps are short names, 1 to 12 of them. After each step, call it again with the next `current` (a 0-based index; `steps` can be left out). When everything is finished, send `done: true`. The progress is not saved in the project and is not part of undo.

## Part one: the craft

### Start with the point

The first two seconds decide whether someone keeps watching. Open on the most interesting sentence, a result, or a question, not on "Hi, welcome back". If the strongest line is in the middle of the recording, cut the lead-in with `timeline.removeRange` or `timeline.removeWords`. A short title on screen during the first two seconds (`bold-title` with `popIn`) gives the viewer the topic before the speaker gets to it.

### Keep it moving

Remove silences and false starts. `timeline.removeSilences` with `minDuration` 0.3–0.5 s and `padding` around 0.1 s keeps breaths natural while removing dead air. Then read the transcript for filler words ("um", "so", "basically"), repeated takes and tangents, and cut those words with `timeline.removeWords`.

`timeline.removeSilences` cuts only where nobody talks. Every audible clip (unmuted, volume above 0, media with sound) votes, and a stretch is cut only where every voter is silent. Music never votes: an audio clip whose media has no transcript words, or any clip with `duckUnderSpeech` set. So background music never blocks a cut, locked or not, and the quiet or noisy soundtrack of a b-roll shot does not decide anything for a voice-over above it, as long as that voice-over is transcribed.

Three things follow. A voice-over you have not transcribed counts as music and is cut like music, so transcribe it first (the op warns when it cut one). A voter that has not been analysed yet blocks the cut, because it may be talking; the warning names the clip, and `lynk analyze <mediaId>` fixes it. Sound that is not speech, such as ambience on b-roll, also blocks; mute that clip or set its volume to 0 and cut again. Clips on locked tracks vote too, so locked dialogue is never cut from under unlocked b-roll, but locked tracks themselves are not cut. If no clip counts as speech the op cuts nothing and says why.

A jump cut is fine on social video, but a hard cut between two near-identical shots can look like a glitch. Hide it with a punch-in: scale the second half to about 1.1–1.15 (recipe 4). Change something on screen every few seconds: a punch-in, a caption page, a graphic, an image.

### Captions are part of the picture

Many people watch with the sound off, so caption everything that is said. Generate captions after the cuts, so you get one tidy clip whose pages follow the final timing. Three words per page in a large bold style (`bold-pop`, `one-word`) suits fast talking-head videos; `subtitle` or `minimal` suits calmer or longer pieces. Check names and brand words: speech recognition often gets them wrong. Fix them once in the transcript with `transcript.replace`, then regenerate, or fix a single caption word with `captions.editWord`.

### Respect the safe zone

On vertical platforms the app's buttons, captions and descriptions cover part of the frame. On a 1080×1920 canvas, keep text and faces between about x 65 and x 930 and between y 155 and y 1500. The bottom fifth and the right edge are the most covered. The studio shows this area as the dashed "Safe zone" overlay; check your contact sheet against it. Captions default to 70% of the height (y 1344), which is inside the zone.

### Text that reads on a phone

Use few words and large type: 70–110 px for titles on a 1080-wide canvas, 60–80 px for captions. Give white text a stroke or shadow so it reads on any background. Use one or two type styles in a video, not five.

### Sound

Keep music well under the voice: a volume around 0.1–0.2 on the music clip, with a short `fadeIn` and a longer `fadeOut`. Lock the music track before cutting silences so the music keeps playing under the cuts. The export normalises the final mix to −14 LUFS, so you do not need to boost anything.

The context lists scene cuts under video clips (`scene cuts: 1.20, 4.85, …`) and the tempo and beats under audio clips (`beats (120 bpm): 0.50, 1.00, …`), in timeline seconds you can use directly. A clip shows only the marks inside the part of its source that plays: at most 20 scene cuts and 64 beats, then "and N more". Beats are found for audio files only. Cut on a scene cut or a beat and the edit feels intentional. Three per-clip fields on video and audio clips do the rest, set with `clip.update` (in the studio they are the switches "Zachter bij spraak", "Gelijk niveau" and "Ruis weg" in the inspector's audio section). Preview and export use the same gains.

- `"duckUnderSpeech": -12` lowers the clip by that many dB (−30 to 0; −6 is subtle, −18 is strong) while someone speaks on another audible clip. Speech is the words in the transcripts of the other clips, merged when they are less than 0.4 s apart, with a short ramp down before them and a slower ramp back up after. An analysed video clip without a transcript counts everything that is not silent as speech. With no transcript and no analysed video in the project there is nothing to duck under: the gain stays 1 and nothing is reported. `null` turns it off.
- `"normalize": true` brings the clip to −14 LUFS from the loudness measured at import, by at most 12 dB up or down. A clip whose loudness is not measured (not analysed yet, or silent) is left as it is. The export still normalises the final mix, so this is for evening out clips against each other.
- `"denoise": true` removes steady noise such as hiss and hum. The cleaned file is made once, in the background. Until it is ready, or if it cannot be made, the original audio plays, and the export uses it too and warns.

When one is on, the context shows it under the clip, for example `duck −12 dB · even level · noise removal`.

### Changing the format of a project

`project.update` with `settings` changes the size or the frame rate. A new `fps` snaps every clip to the new frame grid: clips that touched stay touching, and a video or audio clip never runs past the end of its source. A new `width` or `height` rescales nothing. Positions, sizes, font sizes and viewports are pixels and stay as they were, so after 9:16 to 1:1 they can sit off-centre or half outside the frame. The result warns and names the clips that use such pixel values (text, captions, shapes, anything with an `x` or `y`, a viewport, or `fit: "none"`). Look at a contact sheet and fix them with `clip.place`, `clip.align` or `layout.apply`.

### Length and ending

Say it and stop. Most talking-head clips work best between 15 and 60 seconds. End on the payoff or a single call to action (`callToAction` template) rather than a long outro. Check the platform's limit: `list_presets` describes each one.

### Check before you export

Render a contact sheet (`render_contact_sheet`) and look at it: does the first frame show the topic, is text inside the safe zone, does anything overlap, do captions read? Render single frames (`render_frame`) where something animates. Then export with the platform preset.

## Part two: recipes

Each block is one `apply_ops` batch (or `lynk ops <dir> --file batch.json`). A batch is atomic: if one op fails, nothing is applied, and the error names the op and the fix.

### 1. Put a recording on the timeline with music under it

```json
[
  { "op": "clip.add", "trackId": "t_main", "clip": { "id": "c_talk", "type": "video", "mediaId": "m_talk", "start": 0 } },
  { "op": "clip.add", "trackId": "t_music", "clip": { "type": "audio", "mediaId": "m_music", "start": 0, "volume": 0.15, "fadeIn": 0.5, "fadeOut": 2 } },
  { "op": "track.update", "id": "t_music", "locked": true }
]
```

The video clip's length defaults to the rest of the source. Trim the music after the cuts with `clip.trim` so it ends with the video.

### 2. Tighten: silences, filler words, a false start

```json
[
  { "op": "timeline.removeSilences", "minDuration": 0.4, "padding": 0.1 },
  { "op": "timeline.removeWords", "wordIds": ["w_9f3a0004", "w_9f3a0005"], "padding": 0.03 },
  { "op": "timeline.removeRange", "start": "00:00:12:10", "end": "00:00:15:02" }
]
```

Word ids come from `get_context` with `words: true`. Contiguous words merge into one cut. The ops run in order, so the times in `timeline.removeRange` are timeline times after the earlier cuts. When you are unsure, send the cuts as separate batches and read the context again in between.

### 3. Captions, corrected and styled

```json
[
  { "op": "transcript.replace", "mediaId": "m_talk", "find": "ling motion", "replace": "Lynk Motion" },
  { "op": "captions.generate", "preset": "bold-pop", "maxWordsPerPage": 3 },
  { "op": "captions.setStyle", "clipId": "c_captions", "style": { "activeColor": "#C9F45C", "fontSize": 80 } }
]
```

`captions.generate` creates the clip on a top track named "Captions"; its id is in the result's `created` list and in the context. To fix one word later:

```json
[{ "op": "captions.editWord", "clipId": "c_captions", "index": 7, "text": "Lynk" }]
```

To move the captions up, for example above a lower third:

```json
[{ "op": "clip.update", "id": "c_captions", "set": { "transform": { "y": 1180 } } }]
```

### 4. Punch-in on a jump cut

Scale the clip up at the cut and back at the next one. `hold` keeps a value until the next keyframe, so the change is instant, like a camera switch. Keyframe times are relative to the clip start.

```json
[
  { "op": "keyframe.set", "clipId": "c_talk", "property": "scale", "t": 0, "value": 1, "easing": "hold" },
  { "op": "keyframe.set", "clipId": "c_talk", "property": "scale", "t": 3.2, "value": 1.12, "easing": "hold" },
  { "op": "keyframe.set", "clipId": "c_talk", "property": "scale", "t": 6.8, "value": 1 }
]
```

For a slow push-in instead, use two keyframes with `easeInOut`, or add the `kenBurns` loop animation.

### 5. A hook title for the first two seconds

```json
[
  { "op": "clip.add", "trackId": "t_overlay", "clip": {
    "type": "text", "text": "3 editing tips\nnobody tells you", "start": 0, "duration": 2.2,
    "style": { "preset": "bold-title", "fontSize": 96 },
    "transform": { "y": 420 },
    "animations": [{ "preset": "popIn" }, { "preset": "fadeOut", "duration": 0.25 }]
  } }
]
```

Text animations (`wordPop`, `wordRise`, `typewriter`, `wordByWord`) reveal the text word by word or letter by letter: add `{ "preset": "wordRise", "duration": 0.8 }` to `animations`.

### 6. An image that moves: B-roll, a product shot, a logo

```json
[
  { "op": "clip.add", "trackId": "t_overlay", "clip": {
    "id": "c_product", "type": "image", "mediaId": "m_product", "start": 4.5, "duration": 2.5, "fit": "cover",
    "animations": [{ "preset": "kenBurns", "intensity": 1.2 }, { "preset": "fadeIn", "duration": 0.2 }]
  } },
  { "op": "clip.add", "trackId": "t_overlay", "clip": {
    "type": "image", "mediaId": "m_logo", "start": 7.5, "duration": 2, "transform": { "y": 1350, "scale": 0.6 },
    "animations": [{ "preset": "dropIn" }, { "preset": "float" }]
  } }
]
```

An image cut out with `cutout` comes back as a transparent PNG; put it on a track above the video to place a person or product over another background.

### 7. A transition between two shots

Transitions sit on the second clip and need the previous clip on the same track to end exactly where it starts.

```json
[{ "op": "transition.set", "clipId": "c_shot2", "transition": { "type": "slide", "duration": 0.35, "direction": "left" } }]
```

Use transitions sparingly on talking heads: a hard cut or a punch-in usually feels faster. They suit changes of topic and B-roll sequences.

### 8. Lower third, progress bar, call to action

```json
[
  { "op": "template.apply", "template": "lowerThird", "start": 1, "duration": 3, "params": { "title": "Sam de Vries", "subtitle": "Founder, Studio Lynk" } },
  { "op": "template.apply", "template": "progressBar", "params": { "color": "#C9F45C", "height": 8 } },
  { "op": "template.apply", "template": "callToAction", "start": "00:00:24:00", "duration": 3, "params": { "text": "Follow for part 2" } },
  { "op": "marker.add", "t": "00:00:24:00", "label": "CTA" }
]
```

Templates place their clips on free tracks above the main track. `get_reference("presets")` lists each template's parameters.

### 9. A 3D moment

```json
[
  { "op": "clip.add", "trackId": "t_fx", "clip": { "type": "three", "scene": "builtin:confetti", "start": 24, "duration": 3, "params": { "count": 300 } } }
]
```

Custom scenes are JavaScript files in the project's `scenes/` folder; see [examples/scenes/spinning-badge.js](../../examples/scenes/spinning-badge.js) for the contract. A scene must be a pure function of clip time so preview and export match.

### 10. A shape that draws attention

```json
[
  { "op": "clip.add", "trackId": "t_fx", "clip": {
    "type": "shape", "shape": "rect", "start": 9, "duration": 1.5, "width": 520, "height": 180, "radius": 24,
    "fill": "#00000000", "stroke": { "color": "#C9F45C", "width": 8 },
    "transform": { "x": 540, "y": 980 }, "animations": [{ "preset": "popIn" }, { "preset": "pulse" }]
  } }
]
```

The `highlightBox` template does the same in one op.

### 11. Landscape interview into 9:16

Most interviews and podcasts are shot 16:9. In a vertical frame you have two honest options: show the whole shot small with something behind it, or fill the frame and choose which part of the shot people see. `layout.apply` does either in one op, on clips you name or on a whole track that is already cut (`"track": "t_main"`).

Start with the safe version. `fit-blur` shows the whole shot and fills the bars with a blurred, darkened copy of it:

```json
[
  { "op": "layout.apply", "track": "t_main", "layout": "fit-blur" }
]
```

`lynk context` now describes the clip as `box 0,656 1080×608 · bg blur · bars top+bottom`. Use `fit-color` with `"color": "#111111"` for a plain colour instead.

For a single speaker, filling the frame is usually stronger, but a centred crop of a 16:9 shot often cuts the speaker in half. Import with face detection (it is on by default, offline), and the context lists the faces per scene:

```
- m_interview video "interview.mp4" · 3.00s · 1920×1080 · 25fps
  - faces 0:00–0:03 1× at x 1213–1433 (of 1920)
```

Fill the frame, then let the framing follow that face. `follow` writes `x`/`y` keyframes, smoothed over `smooth` seconds and thinned out, that never leave the frame uncovered:

```json
[
  { "op": "layout.apply", "ids": ["c_int"], "layout": "fill" },
  { "op": "clip.reframe", "id": "c_int", "follow": "face", "smooth": 0.6 }
]
```

With two people in the shot, `"pick": { "x": 1500, "y": 400 }` (source pixels) follows the face nearest that point, here the one on the right. To frame one moment instead of following, use `"focus": "face"` with `"at"`, or a source point such as `"focus": { "x": 1320, "y": 380 }`. `zoom` above 1 punches in further. For a two-person conversation, `"layout": "stacked"` with `"focus": "faces"` puts the left face in the top half and the right face in the bottom half.

Check the result before you move on. The context line should say `covers frame` (or `covers viewport` for stacked halves); `bars` or `partly outside frame` means part of the frame is empty. Then look at a frame or two:

```bash
lynk context interview
lynk frame interview 1.5 --out check.png
```

No face data? The context prints `faces none` or a warning such as `Face detection skipped: …`. Run `lynk analyze interview --faces` and use `focus` with a source point until it works.

### 12. Review and export

There are no ops for this step. Call `render_contact_sheet` (or `lynk sheet <dir>`) and look at the frames. Then call `export` with the platform:

```bash
lynk export my-reel --preset instagram-reels
lynk export my-reel --preset whatsapp            # two-pass, under 15 MB
lynk export my-reel --preset tiktok --quality high
```

If something is wrong, `undo` reverts the last batch, in the studio too.
