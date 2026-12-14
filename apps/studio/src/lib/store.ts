import { create } from 'zustand';
import { findClip, projectDuration, snapTime, type Analysis, type Clip, type Project, type Transcript } from '@lynkmotion/core';
import { api, connectEvents, type ExportJob, type OpError, type ServerEvent } from './api.ts';

export interface Activity { id: number; source: string; kind: string; revision: number; at: number }

export type LeftTab = 'media' | 'text' | 'captions' | 'elements';
export type RightTab = 'inspector' | 'transcript';

interface Studio {
  connected: boolean;
  loaded: boolean;
  project: Project | null;
  transcripts: Record<string, Transcript>;
  analysis: Record<string, Analysis>;
  analyzing: string[];
  canUndo: boolean;
  canRedo: boolean;
  fonts: { family: string; url: string }[];
  jobs: Record<string, ExportJob>;

  time: number;
  playing: boolean;
  selection: string[];
  /** Pixels per second on the timeline. */
  zoom: number;
  snapping: boolean;
  ripple: boolean;
  leftTab: LeftTab;
  rightTab: RightTab;
  exportOpen: boolean;
  /** Edits that arrived from somewhere else (agents via MCP/CLI, other windows). */
  activity: Activity[];
  error: (OpError & { at: number }) | { message: string; at: number; code?: string; hint?: string } | null;
  busy: string | null;

  setTime(t: number): void;
  setPlaying(p: boolean): void;
  togglePlay(): void;
  select(ids: string[]): void;
  setZoom(z: number): void;
  set(partial: Partial<Studio>): void;
  apply(ops: unknown[]): Promise<{ ok: boolean; created?: string[] }>;
  undo(): Promise<void>;
  redo(): Promise<void>;
  run(label: string, fn: () => Promise<unknown>): Promise<void>;
}

let activityId = 0;

export const useStudio = create<Studio>((set, get) => ({
  connected: false,
  loaded: false,
  project: null,
  transcripts: {},
  analysis: {},
  analyzing: [],
  canUndo: false,
  canRedo: false,
  fonts: [],
  jobs: {},
  time: 0,
  playing: false,
  selection: [],
  zoom: 80,
  snapping: true,
  ripple: false,
  leftTab: 'media',
  rightTab: 'inspector',
  exportOpen: false,
  activity: [],
  error: null,
  busy: null,

  setTime(t) {
    const p = get().project;
    if (!p) return;
    const max = Math.max(0, projectDuration(p));
    set({ time: Math.min(Math.max(0, t), max) });
  },
  setPlaying(playing) {
    const p = get().project;
    if (playing && p && get().time >= projectDuration(p) - 1e-3) set({ time: 0 });
    set({ playing });
  },
  togglePlay() {
    get().setPlaying(!get().playing);
  },
  select(ids) {
    set({ selection: ids });
  },
  setZoom(z) {
    set({ zoom: Math.min(1200, Math.max(4, z)) });
  },
  set(partial) {
    set(partial);
  },
  async apply(ops) {
    try {
      const r = await api.ops(ops);
      if (!r.ok) {
        set({ error: { ...r.error, at: Date.now() } });
        return { ok: false };
      }
      acceptProject(r.project);
      set({ error: null });
      return { ok: true, created: r.created };
    } catch (e) {
      set({ error: { message: (e as Error).message, at: Date.now() } });
      return { ok: false };
    }
  },
  async undo() {
    await api.undo();
  },
  async redo() {
    await api.redo();
  },
  async run(label, fn) {
    set({ busy: label });
    try {
      await fn();
    } catch (e) {
      set({ error: { message: (e as Error).message, at: Date.now() } });
    } finally {
      set({ busy: null });
    }
  },
}));

/** Keep the newest project only (HTTP replies and WS events can cross). */
function acceptProject(project: Project) {
  const cur = useStudio.getState().project;
  if (cur && project.revision < cur.revision) return;
  const selection = useStudio.getState().selection.filter((id) => findClip(project, id));
  useStudio.setState({ project, selection });
  const dur = projectDuration(project);
  if (useStudio.getState().time > dur) useStudio.setState({ time: dur });
}

function onEvent(e: ServerEvent) {
  switch (e.type) {
    case 'hello':
      useStudio.setState({
        loaded: true, project: e.project, transcripts: e.transcripts, analysis: e.analysis, analyzing: e.analyzing,
        canUndo: e.canUndo, canRedo: e.canRedo, fonts: e.fonts, jobs: Object.fromEntries(e.jobs.map((j) => [j.id, j])),
      });
      break;
    case 'change': {
      const transcripts = { ...useStudio.getState().transcripts };
      for (const [id, t] of Object.entries(e.transcripts)) {
        if (t) transcripts[id] = t;
        else delete transcripts[id];
      }
      useStudio.setState({ transcripts, canUndo: e.canUndo, canRedo: e.canRedo });
      // Revisions only grow (undo/redo also bump them), so the newest wins.
      acceptProject(e.project);
      if (e.source !== 'studio') {
        const a: Activity = { id: ++activityId, source: e.source, kind: e.kind, revision: e.revision, at: Date.now() };
        useStudio.setState({ activity: [a, ...useStudio.getState().activity].slice(0, 20) });
      }
      break;
    }
    case 'analysis': {
      const analyzing = new Set(useStudio.getState().analyzing);
      if (e.status === 'running') analyzing.add(e.mediaId);
      else analyzing.delete(e.mediaId);
      const analysis = { ...useStudio.getState().analysis };
      if (e.analysis) analysis[e.mediaId] = e.analysis;
      useStudio.setState({ analyzing: [...analyzing], analysis });
      break;
    }
    case 'export': {
      const { type: _t, ...job } = e;
      useStudio.setState({ jobs: { ...useStudio.getState().jobs, [job.id]: job } });
      break;
    }
  }
}

export function startSync() {
  return connectEvents(onEvent, (connected) => useStudio.setState({ connected }));
}

// ---- helpers used across components ----

export function selectedClip(s: Pick<Studio, 'project' | 'selection'>): { clip: Clip; trackId: string; trackIndex: number } | null {
  if (!s.project || s.selection.length !== 1) return null;
  const f = findClip(s.project, s.selection[0]);
  if (!f) return null;
  return { clip: f.clip, trackId: f.track.id, trackIndex: s.project.tracks.indexOf(f.track) };
}

export function fps(): number {
  return useStudio.getState().project?.settings.fps ?? 30;
}

export function snapToFrame(t: number) {
  return snapTime(t, fps());
}
