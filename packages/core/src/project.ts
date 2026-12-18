import type { z } from 'zod';
import { newId } from './ids.ts';
import { ProjectSchema } from './schema/index.ts';
import type { Clip, Project } from './types.ts';

export interface ValidationIssue { path: string; message: string }
export type ValidationResult<T> = { ok: true; value: T } | { ok: false; errors: ValidationIssue[] };

export function formatZodIssues(error: z.ZodError): ValidationIssue[] {
  return error.issues.map((i) => ({ path: i.path.map(String).join('.'), message: i.message }));
}

export function validateProject(input: unknown): ValidationResult<Project> {
  const r = ProjectSchema.safeParse(input);
  return r.success ? { ok: true, value: r.data } : { ok: false, errors: formatZodIssues(r.error) };
}

export function createProject(opts: { name?: string; width?: number; height?: number; fps?: number } = {}): Project {
  return ProjectSchema.parse({
    format: 'lynkmotion.project',
    version: 1,
    revision: 0,
    id: newId('prj'),
    name: opts.name ?? 'Untitled',
    settings: { width: opts.width ?? 1080, height: opts.height ?? 1920, fps: opts.fps ?? 30, background: '#000000' },
    media: [],
    tracks: [
      { id: newId('t'), kind: 'visual', name: 'Main', clips: [] },
      { id: newId('t'), kind: 'visual', name: 'Overlay', clips: [] },
      { id: newId('t'), kind: 'audio', name: 'Audio', clips: [] },
    ],
    markers: [],
  });
}

export function clipEnd(clip: Pick<Clip, 'start' | 'duration'>): number {
  return clip.start + clip.duration;
}

/** Seconds of slack at a clip's edges: starts are float sums, so a cut lands a hair before or after its frame. */
export const CLIP_EPS = 1e-6;

/**
 * Whether timeline time t falls inside the clip: from just before its start to just before its end. The
 * frame (evaluateFrame) and the preview's sound use this one window, so a clip is heard exactly when it is shown.
 */
export function clipActiveAt(clip: Pick<Clip, 'start' | 'duration'>, t: number): boolean {
  return t >= clip.start - CLIP_EPS && t < clipEnd(clip) - CLIP_EPS;
}

/** End time of the last clip on any track. */
export function projectDuration(project: Project): number {
  let end = 0;
  for (const t of project.tracks) for (const c of t.clips) end = Math.max(end, clipEnd(c));
  return end;
}

export function findClip(project: Project, id: string) {
  for (let ti = 0; ti < project.tracks.length; ti++) {
    const track = project.tracks[ti];
    const index = track.clips.findIndex((c) => c.id === id);
    if (index >= 0) return { track, trackIndex: ti, clip: track.clips[index], index };
  }
  return undefined;
}

export function findMedia(project: Project, id: string) {
  return project.media.find((m) => m.id === id);
}
