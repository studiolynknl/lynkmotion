import { z } from 'zod';
import { ClipSchema } from './clips.ts';
import { ColorSchema } from './common.ts';

export const MediaProbeSchema = z.object({
  duration: z.number().min(0).describe('Seconds; 0 for still images.'),
  width: z.number().int().positive().optional(),
  height: z.number().int().positive().optional(),
  fps: z.number().positive().optional(),
  hasVideo: z.boolean().default(false),
  hasAudio: z.boolean().default(false),
  rotation: z.number().default(0).describe('Display rotation already applied to width/height.'),
  videoCodec: z.string().optional(),
  audioCodec: z.string().optional(),
  sampleRate: z.number().optional(),
  alpha: z.boolean().optional(),
  size: z.number().optional().describe('Bytes.'),
});

export const MediaAssetSchema = z.object({
  id: z.string().regex(/^[a-z]+_[a-z0-9_-]+$/, 'Media ids are a lowercase prefix, "_", then lowercase letters, digits, "-" or "_" (they become file names).'),
  kind: z.enum(['video', 'audio', 'image']),
  path: z.string().min(1).describe('Relative to the project folder (or absolute).'),
  name: z.string(),
  probe: MediaProbeSchema,
});

export const TrackSchema = z.object({
  id: z.string().min(1),
  kind: z.enum(['visual', 'audio']).describe('visual tracks hold video/image/text/captions/shape/three clips; audio tracks hold audio clips.'),
  name: z.string().default(''),
  muted: z.boolean().default(false),
  hidden: z.boolean().default(false),
  locked: z.boolean().default(false),
  clips: z.array(ClipSchema).default([]),
});

export const MarkerSchema = z.object({
  id: z.string().min(1),
  t: z.number().min(0),
  label: z.string().default(''),
  color: ColorSchema.optional(),
  kind: z.enum(['marker', 'note']).default('marker'),
});

export const SettingsSchema = z.object({
  width: z.number().int().min(16).max(7680),
  height: z.number().int().min(16).max(7680),
  fps: z.number().positive().max(120),
  background: ColorSchema.default('#000000'),
});

export const ProjectSchema = z.object({
  format: z.literal('lynkmotion.project'),
  version: z.literal(1),
  revision: z.number().int().min(0).default(0),
  id: z.string().min(1),
  name: z.string().default('Untitled'),
  settings: SettingsSchema,
  media: z.array(MediaAssetSchema).default([]),
  tracks: z.array(TrackSchema).default([]).describe('Index 0 is the bottom layer.'),
  markers: z.array(MarkerSchema).default([]),
});

export const TranscriptWordSchema = z.object({
  id: z.string().min(1),
  text: z.string(),
  start: z.number().min(0).describe('Source seconds.'),
  end: z.number().min(0).describe('Source seconds.'),
  confidence: z.number().min(0).max(1).optional(),
  speaker: z.string().optional(),
});

export const TranscriptSchema = z.object({
  format: z.literal('lynkmotion.transcript').default('lynkmotion.transcript'),
  version: z.literal(1).default(1),
  mediaId: z.string(),
  language: z.string().optional(),
  provider: z.string().default('unknown'),
  words: z.array(TranscriptWordSchema),
});

export const FaceBoxSchema = z.object({
  x: z.number(), y: z.number(), w: z.number(), h: z.number(), score: z.number(),
}).describe('A detected face: top-left corner and size in source display pixels, and the detector confidence.');

export const FacesSchema = z.object({
  model: z.string().describe('Which detector model produced this.'),
  sampleRate: z.number().positive().describe('Detection frames per second of source.'),
  frames: z.array(z.object({ t: z.number().describe('Source seconds.'), faces: z.array(FaceBoxSchema) })),
}).describe('Face detection over the source, sampled at sampleRate.');

export const AnalysisSchema = z.object({
  format: z.literal('lynkmotion.analysis').default('lynkmotion.analysis'),
  version: z.literal(1).default(1),
  mediaId: z.string(),
  probe: MediaProbeSchema,
  silences: z.array(z.object({ start: z.number(), end: z.number() })).default([]),
  scenes: z.array(z.number()).default([]).describe('Source times of detected shot changes.'),
  loudness: z.object({ integrated: z.number(), truePeak: z.number().optional(), lra: z.number().optional() }).optional(),
  beats: z.array(z.number()).optional().describe('Audio media (music): source times of the beats; empty when there is no clear pulse.'),
  bpm: z.number().optional().describe('Audio media (music): the tempo in beats per minute, when there are beats.'),
  faces: FacesSchema.optional(),
  warnings: z.array(z.string()).optional().describe('Analysis steps that were skipped or failed, and why.'),
});
