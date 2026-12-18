import { z } from 'zod';
import {
  AnimatablePropertySchema, AnimationSchema, ColorSchema, EasingSchema, TransitionSchema,
} from '../schema/common.ts';
import { MediaAssetSchema } from '../schema/project.ts';

const Time = z.union([z.number(), z.string()]).describe('Seconds (1.5), "1.5s", timecode "00:00:01:15" or "m:ss.s".');
const Mode = z.enum(['error', 'overwrite', 'ripple']).describe('What to do when the target range is occupied: error (default), overwrite (carve existing clips) or ripple (push later clips right).');
const REGIONS = ['top-left', 'top', 'top-right', 'left', 'center', 'right', 'bottom-left', 'bottom', 'bottom-right'] as const;
const Region = z.enum(REGIONS);
const Rect = z.object({ x: z.number(), y: z.number(), width: z.number().gt(0), height: z.number().gt(0) }).describe('Rectangle in project pixels (x, y = top-left corner).');
const At = Time.describe('Clip-local time. Writes keyframes there instead of base values.');
const ClipInput = z.record(z.string(), z.unknown()).describe('A clip object (see Clip types). `id` and `start` are optional; media clips default to the remaining source duration, others to 3 s.');

export const OP_DEFS = {
  'project.update': z.object({
    name: z.string().optional(),
    settings: z.object({ width: z.number().int().optional(), height: z.number().int().optional(), fps: z.number().optional(), background: ColorSchema.optional() }).optional(),
  }).describe('Rename the project or change canvas size, fps or background colour. A new fps snaps clip starts and lengths to its frame grid; clips that touched stay touching, and media clips stay inside their source. A new size rescales nothing: a warning names the clips to check, those with pixel positions, sizes or viewports and every text and captions clip (font sizes are pixels, presets too).'),
  'media.add': z.object({ asset: MediaAssetSchema }).describe('Register an already-imported media file (the store/CLI `import` does this for you).'),
  'media.remove': z.object({ id: z.string(), force: z.boolean().default(false) }).describe('Remove a media asset. With force, also removes clips that use it.'),
  'track.add': z.object({ kind: z.enum(['visual', 'audio']), name: z.string().optional(), index: z.number().int().optional(), id: z.string().optional() }).describe('Add a track. Default index: on top.'),
  'track.update': z.object({ id: z.string(), name: z.string().optional(), muted: z.boolean().optional(), hidden: z.boolean().optional(), locked: z.boolean().optional() }).describe('Rename, mute, hide or lock a track. Locked tracks are skipped by ripple edits.'),
  'track.remove': z.object({ id: z.string(), force: z.boolean().default(false) }).describe('Remove a track (force: even with clips).'),
  'track.move': z.object({ id: z.string(), index: z.number().int().min(0) }).describe('Reorder a track (0 = bottom).'),
  'clip.add': z.object({ trackId: z.string(), clip: ClipInput, mode: Mode.default('error') }).describe('Add a clip to a track.'),
  'clip.update': z.object({ id: z.string(), set: z.record(z.string(), z.unknown()) }).describe('Deep-merge fields into a clip. Arrays are replaced; null deletes a field. Cannot change id or type.'),
  'clip.move': z.object({ id: z.string(), start: Time.optional(), trackId: z.string().optional(), mode: Mode.default('error') }).describe('Move a clip in time and/or to another track.'),
  'clip.place': z.object({
    id: z.string(),
    to: z.union([
      z.enum(['fill', 'fit']).describe('fill = cover the viewport (fit "cover"), fit = show all of it (fit "contain"). Both reset scale and position.'),
      z.object({ box: Rect, align: Region.default('center').describe('Where the picture sits inside the box when their shapes differ.') }).describe('Fit inside this rectangle.'),
      z.object({
        region: Region,
        size: z.number().gt(0).max(1).describe('Width as a fraction of the viewport (default: frame) width.'),
        margin: z.number().min(0).max(0.5).default(0.04).describe('Distance from the named edges, as a fraction of the viewport width.'),
      }).describe('Picture-in-picture by name, e.g. { region: "top-right", size: 0.33 }.'),
    ]),
    at: At.optional(),
  }).describe('Size and position a video or image clip: fill the frame, fit it, fit it in a box, or put it in a named corner. Sets fit, scale and x/y for you.'),
  'clip.align': z.object({
    id: z.string(),
    to: z.union([z.literal('frame'), z.string()]).describe('"frame" or the id of another clip.'),
    edge: z.enum(['left', 'hcenter', 'right', 'top', 'vcenter', 'bottom']),
    at: At.optional(),
  }).describe("Move a clip so one edge (or centre line) of its box lines up with the frame's or another clip's."),
  'clip.reframe': z.object({
    id: z.string(),
    focus: z.union([
      z.object({ x: z.number(), y: z.number() }).describe('Source point in display pixels of the media.'),
      z.literal('face').describe('The detected face nearest the current framing at `at` (needs face analysis).'),
    ]).optional().describe('Keep this point at the viewport centre, as far as the viewport stays covered.'),
    zoom: z.number().min(1).default(1).describe('Extra scale on top of cover (1 = just fill).'),
    at: At.optional(),
    follow: z.literal('face').optional().describe('Write x/y keyframes so the clip follows one detected face (needs face analysis).'),
    pick: z.object({ x: z.number(), y: z.number() }).optional().describe('With follow: start from the face nearest this source point, e.g. the person on the right.'),
    smooth: z.number().min(0).default(0.5).describe('With follow: smoothing window in seconds.'),
  }).describe('Choose what part of a filled (fit "cover") clip is visible: centre a source point or a face, or follow a face. Never leaves the viewport uncovered. Give exactly one of focus or follow.'),
  'layout.apply': z.object({
    ids: z.array(z.string()).min(1).optional().describe('Clips to lay out.'),
    track: z.string().optional().describe('Or: every video clip on this track (works on footage that is already cut).'),
    layout: z.enum(['fill', 'fit-blur', 'fit-color', 'stacked']).describe('fill = cover the frame; fit-blur = fit with a blurred copy behind; fit-color = fit on a colour; stacked = top and bottom halves showing two parts of the same shot.'),
    color: ColorSchema.optional().describe('fit-color: the colour (default black).'),
    focus: z.union([
      z.array(z.object({ x: z.number(), y: z.number() })).length(2).describe('stacked: source points (display pixels) for the top and the bottom half.'),
      z.literal('faces').describe('stacked: the two largest faces in each clip, left one on top (needs face analysis).'),
    ]).optional(),
  }).describe('Lay out landscape footage in the frame (e.g. a vertical one). Give exactly one of ids or track. Returns the changed and created clip ids (and the new track) in `created`.'),
  'clip.trim': z.object({ id: z.string(), start: Time.optional(), end: Time.optional(), ripple: z.boolean().default(false) }).describe('Move the left edge (start) and/or right edge (end) on the timeline. Media in-points follow. ripple shifts later clips on the track.'),
  'clip.split': z.object({ id: z.string(), at: Time }).describe('Split a clip at a timeline time. Creates the right part as a new clip.'),
  'clip.remove': z.object({ id: z.string(), ripple: z.boolean().default(false) }).describe('Delete a clip. ripple closes the gap on its track.'),
  'clip.duplicate': z.object({ id: z.string(), start: Time.optional(), trackId: z.string().optional() }).describe('Copy a clip. Default: right after the original on the same track (rippling).'),
  'timeline.removeRange': z.object({ start: Time, end: Time, ripple: z.boolean().default(true), trackIds: z.array(z.string()).optional() }).describe('Cut a time range out of tracks (default: all unlocked tracks) and close the gap. The jump-cut workhorse.'),
  'timeline.insertGap': z.object({ at: Time, duration: Time, trackIds: z.array(z.string()).optional() }).describe('Push everything at/after `at` right by `duration` (splitting clips that straddle it).'),
  'timeline.ripple': z.object({ trackId: z.string(), from: Time.optional() }).describe('Close the gaps on one track from `from` (default 0) onward: each clip moves left to start where the previous one ends. Use after removing clips without ripple.'),
  'timeline.removeSilences': z.object({ minDuration: z.number().min(0).default(0.5), padding: z.number().min(0).default(0.12), mediaIds: z.array(z.string()).optional(), trackIds: z.array(z.string()).optional() }).describe('Cut silences longer than minDuration where nobody talks: every audible clip (unmuted, volume above 0) that is not music is analysed and silent there; where none plays, nothing is cut. Music never counts: an audio clip whose media has no transcript words, or a clip with duckUnderSpeech. Clips on locked tracks count but are not cut; a clip whose media is not analysed counts as talking. mediaIds: only silences of those media. Keeps `padding` seconds of air next to speech. Warns which clips kept silences from being cut, and which untranscribed audio clips were cut as music. Ripples unlocked tracks: lock a music track to keep it playing under the cuts.'),
  'timeline.removeWords': z.object({ wordIds: z.array(z.string()).min(1), padding: z.number().min(0).default(0) }).describe('Text-based edit: cut the timeline ranges where these transcript words are spoken (contiguous words merge into one cut).'),
  'captions.generate': z.object({ preset: z.string().default('bold-pop'), style: z.record(z.string(), z.unknown()).optional(), trackId: z.string().optional(), maxWordsPerPage: z.number().int().min(1).optional(), mediaIds: z.array(z.string()).optional(), replace: z.boolean().default(true) }).describe('Build captions from transcripts through the current cuts. Creates/uses a top track named "Captions".'),
  'captions.editWord': z.object({ clipId: z.string(), index: z.number().int().min(0), text: z.string().optional(), start: z.number().optional(), end: z.number().optional() }).describe('Fix a caption word (index into words). Empty text removes the word. start/end are clip-relative seconds (0 = start of the captions clip), kept inside the clip and in word order.'),
  'captions.setStyle': z.object({ clipId: z.string(), preset: z.string().optional(), style: z.record(z.string(), z.unknown()).optional() }).describe('Apply a caption style preset and/or override style fields.'),
  'transcript.editWord': z.object({ mediaId: z.string(), wordId: z.string(), text: z.string() }).describe('Correct a transcript word (persists in transcripts/<mediaId>.json).'),
  'transcript.replace': z.object({ mediaId: z.string(), find: z.string().min(1), replace: z.string(), all: z.boolean().default(true) }).describe('Find/replace words in a transcript (case-insensitive, punctuation kept). Multi-word find supported.'),
  'keyframe.set': z.object({ clipId: z.string(), property: AnimatablePropertySchema, t: Time.describe('Clip-relative time.'), value: z.number(), easing: EasingSchema.optional() }).describe('Add or replace a keyframe.'),
  'keyframe.remove': z.object({ clipId: z.string(), property: AnimatablePropertySchema, t: Time.optional() }).describe('Remove one keyframe (t) or all keyframes of a property.'),
  'animation.add': z.object({ clipId: z.string(), animation: AnimationSchema }).describe('Add a preset animation. In/out/text presets replace the existing one of the same kind.'),
  'animation.remove': z.object({ clipId: z.string(), preset: z.string().optional() }).describe('Remove a preset (or all presets).'),
  'transition.set': z.object({ clipId: z.string(), transition: TransitionSchema.nullable() }).describe('Set (or clear with null) the transition into a clip from the previous clip on its track.'),
  'template.apply': z.object({ template: z.string(), start: Time.optional(), duration: Time.optional(), params: z.record(z.string(), z.unknown()).default({}) }).describe('Insert a ready-made motion graphic (lower third, title card, CTA, progress bar, highlight box). Uses free tracks above the main track.'),
  'marker.add': z.object({ t: Time, label: z.string().default(''), color: ColorSchema.optional(), kind: z.enum(['marker', 'note']).default('marker'), id: z.string().optional() }).describe('Add a timeline marker. Kind "note" is a note the person leaves for the agent: act on it, then remove it with marker.remove.'),
  'marker.remove': z.object({ id: z.string() }).describe('Remove a marker.'),
} as const;

export type OpName = keyof typeof OP_DEFS;
export const OP_NAMES = Object.keys(OP_DEFS) as OpName[];

export type OpOf<K extends OpName> = { op: K } & z.infer<(typeof OP_DEFS)[K]>;
export type Op = { [K in OpName]: OpOf<K> }[OpName];
export type OpInput = { op: OpName } & Record<string, unknown>;
