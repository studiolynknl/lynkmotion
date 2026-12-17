import { isAbsolute, join } from 'node:path';
import type { MediaAsset } from '@lynkmotion/core';

export function projectPaths(dir: string) {
  return {
    dir,
    project: join(dir, 'project.json'),
    history: join(dir, 'history.jsonl'),
    lock: join(dir, '.lynk.lock'),
    media: join(dir, 'media'),
    transcripts: join(dir, 'transcripts'),
    transcript: (id: string) => join(dir, 'transcripts', `${id}.json`),
    analysisDir: join(dir, 'analysis'),
    analysis: (id: string) => join(dir, 'analysis', `${id}.json`),
    scenes: join(dir, 'scenes'),
    fonts: join(dir, 'fonts'),
    exports: join(dir, 'exports'),
    cache: join(dir, '.cache'),
    proxy: (id: string) => join(dir, '.cache', 'proxies', `${id}.mp4`),
    /** The audio of the media with background noise removed ("Ruis weg"), used by preview and export. */
    denoised: (id: string) => join(dir, '.cache', 'denoised', `${id}.m4a`),
    waveform: (id: string) => join(dir, '.cache', 'waveforms', `${id}.json`),
    filmstrip: (id: string) => join(dir, '.cache', 'filmstrips', `${id}.jpg`),
    filmstripMeta: (id: string) => join(dir, '.cache', 'filmstrips', `${id}.json`),
    /** Present while a process is finding faces for the media (its pid and when it started). */
    facesPending: (id: string) => join(dir, '.cache', 'faces', `${id}.pending`),
    tmp: join(dir, '.cache', 'tmp'),
    /**
     * A folder per media whose analysis is wanted and not finished (queued, running, or interrupted), with
     * a folder per run in it (`<pid>-<step>`) where the run writes its files until they move into place.
     */
    analysing: join(dir, '.cache', 'analysing'),
    analysisPending: (id: string) => join(dir, '.cache', 'analysing', id),
    /** Undo/redo snapshots shared by every process that edits the project (CLI, MCP, studio). */
    undo: join(dir, '.cache', 'undo.json'),
    progress: join(dir, '.cache', 'progress.json'),
    /** What the connected AI apps did, one JSON line per start/done/error (see activity.ts). */
    activity: join(dir, '.cache', 'activity.jsonl'),
    /** Who wrote project.json last (source and a hash of the file), so other processes can name the writer. */
    lastEdit: join(dir, '.cache', 'last-edit.json'),
  };
}

export type ProjectPaths = ReturnType<typeof projectPaths>;

export function mediaAbsPath(dir: string, asset: Pick<MediaAsset, 'path'>): string {
  return isAbsolute(asset.path) ? asset.path : join(dir, asset.path);
}
