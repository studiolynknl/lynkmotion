import { useCallback, useSyncExternalStore } from 'react';
import { create } from 'zustand';
import { audioEnvelopes, findClip, projectDuration, snapTime, type Analysis, type Clip, type Envelope, type Progress, type Project, type SilenceReport, type Transcript } from '@lynkmotion/core';
import { assistant, type KeyStatus, type ProviderId } from './assistant.ts';
import { deriveStage, type Stage } from './stage.ts';
import { api, CHAT_ERRORS, errorDetails, connectEvents, type ActivityEntry, type ChatErrorCode, type ChatEvent, type ChatMessage, type ChatReply, type ChatSendResult, type ChatUndoResult, type ClientPresence, type ExportJob, type OpError, type ServerEvent } from './api.ts';
import { playhead } from './playhead.ts';

export interface Activity { id: number; source: string; kind: string; revision: number; at: number }

/** The tools in the rail at the left of the editor, in their fixed order. */
export type RailTool = 'media' | 'text' | 'captions' | 'music' | 'shapes' | 'notes';
export const RAIL_TOOLS: readonly RailTool[] = ['media', 'text', 'captions', 'music', 'shapes', 'notes'];
export type RightTab = 'inspector' | 'transcript';
/**
 * Why Settings opened on its AI tab by itself: no key yet, or a key that does not work now, for the
 * provider she has chosen (named in the sentence).
 */
export interface SettingsReason { kind: 'needKey' | 'keyProblem'; provider: ProviderId }

interface Studio {
  connected: boolean;
  loaded: boolean;
  project: Project | null;
  transcripts: Record<string, Transcript>;
  analysis: Record<string, Analysis>;
  analyzing: string[];
  /** Media whose noise-free audio file is ready: the preview plays it for clips with "Ruis weg". */
  denoised: string[];
  /** Media whose noise-free file is being made right now: the inspector shows "Ruis wordt verwijderd…". */
  denoising: string[];
  canUndo: boolean;
  canRedo: boolean;
  fonts: { family: string; url: string }[];
  /** Versions of the scene files in use, from the server: the preview reloads a scene when its version changes. */
  sceneVersions: Record<string, number>;
  jobs: Record<string, ExportJob>;

  /**
   * The playhead when paused: changes on pause, seek and scrub only. While playing, the live time is
   * `playhead.get()` (lib/playhead.ts); read that in actions that need "now".
   */
  time: number;
  playing: boolean;
  /** Playback rate: timeline seconds per second (1 normal, 0 holds, negative backwards). The clock follows it. */
  rate: number;
  selection: string[];
  /** Pixels per second on the timeline. */
  zoom: number;
  snapping: boolean;
  ripple: boolean;
  /** The rail tool whose panel is open next to the rail (null = closed). */
  railTool: RailTool | null;
  /** A note being written: where it goes (seconds), null when none. */
  noteDraft: number | null;
  rightTab: RightTab;
  exportOpen: boolean;
  /** The export job the export dialog follows, so closing and reopening it during an export shows the progress. */
  exportJob: string | null;
  /** The last platform (engine preset id) and quality chosen in the export dialog. */
  exportChoice: { preset: string; quality: string };
  /** The open settings or "Claude koppelen" dialog (export has `exportOpen`). */
  dialog: 'settings' | 'connect' | null;
  /**
   * Settings opened for a reason (Beginnen without a working key): on the AI tab, saying why. Null when
   * she opened it herself (on Algemeen).
   */
  settingsReason: SettingsReason | null;
  /** AI apps connected over MCP now (the presence folder, via the server). */
  aiApps: ClientPresence[];
  /** What those apps did in this project, the last 200 lines of its activity log (`activity` below is the edits). */
  aiActivity: ActivityEntry[];
  /** How the in-app assistant's key does; null until asked. Only 'missing' means there is no key. */
  keyStatus: KeyStatus | null;
  /** Edits that arrived from somewhere else (agents via MCP/CLI, other windows). */
  activity: Activity[];
  /** What the toast shows: a refused edit, or a notice; `title` replaces the "edit rejected" heading. */
  error: (OpError & { at: number }) | { message: string; at: number; code?: string; hint?: string; title?: string } | null;
  busy: string | null;

  /** The agent's announced plan (null = none) and when it last changed (0/null = unknown). */
  progress: Progress | null;
  progressAt: number | null;
  /** Where she is in the journey, see lib/stage.ts. */
  stage: Stage;
  stoppedAt: { step: number; total: number } | null;
  /** She chose "Toch zelf bewerken". */
  skipped: boolean;
  /** When the first hello arrived; null until then. */
  openedAt: number | null;
  /** A reply of the in-app assistant is running (from her message until its `done` event). */
  chatRunning: boolean;
  /** The conversation with the in-app assistant, her messages and its replies, the running one included. */
  chat: ChatMessage[];
  /** The provider she has chosen: the chat's name in the rail and the panel's header. */
  chatProvider: ProviderId;
  /** The chat panel in the editor is open; kept per project (`.cache/studio.json`). */
  chatOpen: boolean;
  /** What she is writing in the chat, kept while the working stage hands over to the editor. */
  chatDraft: string;
  /**
   * Who the working stage is for: the in-app assistant (the video beside the chat, R3-03) or another
   * agent (the video beside the progress card). Set when the work starts; kept through the handover.
   */
  workingBy: 'assistant' | 'agent' | null;

  skipToEditor(): void;
  /** Send her message to the in-app assistant; the reply counts as the agent at work at once. */
  sendChat(text: string, lang: string): Promise<ChatSendResult>;
  /** Stop the running reply; its edits so far stay. */
  stopChat(): Promise<void>;
  /** Undo a reply in one step (only while it is the latest change). */
  undoReply(replyId: string): Promise<ChatUndoResult>;
  /** Open or close the chat panel, and keep that for this project. */
  setChatOpen(open: boolean): void;
  /** Close the export dialog; a finished job is forgotten, a running one is still followed. */
  closeExport(): void;
  finishHandover(): void;
  setTime(t: number): void;
  startNote(): void;
  setPlaying(p: boolean): void;
  setRate(rate: number): void;
  togglePlay(): void;
  select(ids: string[]): void;
  setZoom(z: number): void;
  set(partial: Partial<Studio>): void;
  apply(ops: unknown[]): Promise<{ ok: boolean; created?: string[]; warnings?: string[]; silences?: SilenceReport }>;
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
  denoised: [],
  denoising: [],
  canUndo: false,
  canRedo: false,
  fonts: [],
  sceneVersions: {},
  jobs: {},
  time: 0,
  playing: false,
  rate: 1,
  selection: [],
  zoom: 80,
  snapping: true,
  ripple: false,
  railTool: null,
  noteDraft: null,
  rightTab: 'inspector',
  exportOpen: false,
  exportJob: null,
  exportChoice: { preset: 'tiktok', quality: 'balanced' },
  dialog: null,
  settingsReason: null,
  activity: [],
  aiApps: [],
  aiActivity: [],
  keyStatus: null,
  error: null,
  busy: null,
  progress: null,
  progressAt: null,
  stage: 'waiting',
  stoppedAt: null,
  skipped: false,
  openedAt: null,
  chatRunning: false,
  chat: [],
  chatProvider: 'claude',
  chatOpen: false,
  chatDraft: '',
  workingBy: null,

  closeExport() {
    const { exportJob, jobs } = get();
    const running = !!exportJob && jobs[exportJob]?.status === 'running';
    set({ exportOpen: false, ...(running ? {} : { exportJob: null }) });
  },
  skipToEditor() {
    set({ skipped: true, stage: 'editing' });
  },
  async sendChat(text, lang) {
    // her message and the reply's place show at once; the reply's events fill it
    const at = Date.now();
    const revision = get().project?.revision ?? 0;
    const user: ChatMessage = { role: 'user', text, at };
    const reply: ChatReply = { role: 'assistant', replyId: '', provider: get().chatProvider, text: '', tools: [], revisionBefore: revision, revisionAfter: revision, changed: false, pending: true, at };
    chatSeq++;
    set({ chat: [...get().chat, user, reply] });
    const r = await api.chat(text, lang);
    chatSeq++;
    if (!r.ok) {
      // nothing was sent: her words stay in the composer, not in the chat
      set({ chat: get().chat.filter((m) => m !== user && !(m.role === 'assistant' && m.replyId === '' && m.pending)) });
      return r;
    }
    set({ chat: get().chat.map((m) => (m.role === 'assistant' && m.replyId === '' ? { ...m, replyId: r.replyId } : m)) });
    // a reply that ended before this answer came (its `done` arrived first) is not running
    if (finishedReply !== r.replyId) {
      set({ chatRunning: true });
      evaluateStage();
    }
    return r;
  },
  async stopChat() {
    await api.chatStop();
  },
  async undoReply(replyId) {
    const r = await api.chatUndo(replyId);
    if (r.ok) {
      chatSeq++;
      set({ chat: get().chat.map((m) => (m.role === 'assistant' && m.replyId === replyId ? { ...m, undone: true } : m)) });
    }
    void loadChat();
    return r;
  },
  setChatOpen(open) {
    if (get().chatOpen !== open) set({ chatOpen: open });
    void api.saveUi({ chatOpen: open });
  },
  finishHandover() {
    if (get().stage === 'handover') set({ stage: 'editing' });
  },
  startNote() {
    if (get().project) set({ noteDraft: playhead.get() });
  },
  setTime(t) {
    const p = get().project;
    if (!p) return;
    const max = Math.max(0, projectDuration(p));
    set({ time: Math.min(Math.max(0, t), max) });
  },
  setPlaying(playing) {
    const p = get().project;
    // Forwards from the end starts again at 0. Backwards from 0 does nothing (there is nothing before it);
    // backwards from the end plays.
    if (playing && p) {
      const { time, rate } = get();
      if (rate < 0 && time <= 1e-3) return;
      if (rate >= 0 && time >= projectDuration(p) - 1e-3) set({ time: 0 });
    }
    set({ playing });
  },
  setRate(rate) {
    // NaN or an endless rate would put the clock and the playhead line nowhere
    if (!Number.isFinite(rate)) return;
    set({ rate });
  },
  togglePlay() {
    // Space plays forwards at normal speed, whatever the shuttle did
    if (!get().playing) get().setRate(1);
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
      // the reply has the revision only; the project comes in the broadcast (callers select what they created)
      await untilRevision(r.revision);
      set({ error: null });
      return { ok: true, created: r.created, warnings: r.warnings, ...(r.silences ? { silences: r.silences } : {}) };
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

// Every change of the store's time moves the playhead too (seek, scrub, pause, a shorter project).
useStudio.subscribe((s, prev) => { if (s.time !== prev.time) playhead.set(s.time); });
// Settings closed: she may have chosen the other provider, whose name the chat shows.
useStudio.subscribe((s, prev) => {
  if (prev.dialog !== 'settings' || s.dialog === 'settings') return;
  void refreshKey();
});

/** The provider and key status as the backend has them: the chat panel's states and the rail label follow. */
export async function refreshKey(): Promise<void> {
  const r = await assistant.get();
  if (!r.ok) return;
  const st = useStudio.getState();
  if (r.info.provider !== st.chatProvider || r.info.status !== st.keyStatus) useStudio.setState({ chatProvider: r.info.provider, keyStatus: r.info.status });
}

let evaluated = false;
/** The id of the reply whose `done` came last: the answer to its POST may arrive after it. */
let finishedReply: string | null = null;
/** Counts local changes of the chat: a fetched conversation older than one of them is dropped. */
let chatSeq = 0;

/** Take the stored conversation from the server (on connect, and once a reply has ended). */
export async function loadChat(): Promise<void> {
  const seq = chatSeq;
  const log = await api.chatLog();
  // a reply she just sent is not stored yet when the fetch started: keep it
  if (!log || seq !== chatSeq) return;
  // `running` as the server has it now: a hello built before a reply ended may have said it still ran
  const changed = useStudio.getState().chatRunning !== log.running;
  useStudio.setState({ chat: log.messages, chatProvider: log.provider, chatRunning: log.running });
  if (changed) evaluateStage();
}

let chatFetch: Promise<void> | null = null;
let chatFetchAgain = false;

/**
 * Fetch the conversation, once at a time: asked again while a fetch runs, it fetches once more after it
 * (an event that came meanwhile may be newer than what that fetch got), not once per ask.
 */
function refreshChat() {
  if (chatFetch) {
    chatFetchAgain = true;
    return;
  }
  chatFetch = loadChat().finally(() => {
    chatFetch = null;
    if (!chatFetchAgain) return;
    chatFetchAgain = false;
    refreshChat();
  });
}

/** One event of the running reply, into the reply it belongs to. */
function followReply(ev: ChatEvent) {
  const chat = useStudio.getState().chat;
  let i = ev.type === 'done' ? chat.findLastIndex((m) => m.role === 'assistant' && m.replyId === ev.replyId) : -1;
  if (i < 0) i = chat.findLastIndex((m) => m.role === 'assistant' && m.pending === true);
  if (i < 0) {
    // a reply this window did not start (another window sent it): fetch the conversation, whose stored
    // reply the next events then follow
    refreshChat();
    return;
  }
  const r = chat[i] as ChatReply;
  let next: ChatReply = r;
  switch (ev.type) {
    case 'text':
      if (ev.delta) next = { ...r, text: r.text ? `${r.text}\n\n${ev.delta}` : ev.delta };
      break;
    case 'tool':
      if (ev.name && (ev.status === 'done' || ev.status === 'error')) next = { ...r, tools: [...r.tools, { name: ev.name, status: ev.status }] };
      break;
    case 'progress':
      next = { ...r, plan: true };
      break;
    case 'error':
      {
        const details = errorDetails(ev.details);
        const { details: _old, ...rest } = r;
        next = { ...rest, error: CHAT_ERRORS.includes(ev.code as ChatErrorCode) ? ev.code as ChatErrorCode : 'failed', ...(details ? { details } : {}) };
      }
      break;
    case 'done': {
      const { pending: _p, ...rest } = r;
      next = {
        ...rest, replyId: ev.replyId,
        revisionBefore: ev.revisionBefore ?? r.revisionBefore, revisionAfter: ev.revisionAfter ?? r.revisionAfter, changed: ev.changed === true,
        ...(ev.stopped ? { stopped: true } : {}), ...(ev.mixed ? { mixed: true } : {}),
      };
      break;
    }
  }
  // `done` carries how the reply ended, so the reply here is the stored one without a fetch
  chatSeq++;
  if (next !== r) useStudio.setState({ chat: chat.map((m, j) => (j === i ? next : m)) });
}

/**
 * Whether the assistant starting work may open the chat. Not when a reload finds its reply running and she
 * had chosen open or closed in this project: her stored choice wins.
 */
let openChatOnWork = true;

/** Re-derive the journey stage from the current store state. */
export function evaluateStage(now = Date.now()) {
  const s = useStudio.getState();
  if (s.openedAt === null || !s.project) return;
  const r = deriveStage({
    hasClips: s.project.tracks.some((t) => t.clips.length > 0),
    progress: s.progress,
    lastAgentEditAt: s.activity[0]?.at ?? null,
    lastProgressAt: s.progressAt,
    openedAt: s.openedAt,
    now,
    skipped: s.skipped,
    previous: evaluated ? s.stage : null,
    previousStoppedAt: s.stoppedAt,
    replying: s.chatRunning,
  });
  evaluated = true;
  const stoppedAt = r.stoppedAt ?? null;
  const same = s.stoppedAt?.step === stoppedAt?.step && s.stoppedAt?.total === stoppedAt?.total;
  // Who works: her reply to the in-app assistant (also after a reload), or another agent. Decided when
  // the work starts, and again when her reply starts while another agent's work shows.
  const assistantNow = s.chatRunning || (s.progress?.source === 'assistant' && !s.progress.done && !s.progress.stopped);
  let workingBy = s.workingBy;
  if (r.stage === 'working' && (s.stage !== 'working' || workingBy === null || (assistantNow && workingBy !== 'assistant'))) {
    workingBy = assistantNow ? 'assistant' : 'agent';
  }
  if (r.stage !== s.stage || !same || workingBy !== s.workingBy) useStudio.setState({ stage: r.stage, stoppedAt, workingBy });
  // the assistant's work shows in the chat, so the editor it hands over to has the chat open
  if (workingBy === 'assistant' && s.workingBy !== 'assistant' && openChatOnWork) s.setChatOpen(true);
  openChatOnWork = true;
}

/** Forget the journey so a remount (StrictMode, HMR) starts clean. */
export function resetJourney() {
  evaluated = false;
  finishedReply = null;
  chatSeq++;
  chatFetchAgain = false;
  openChatOnWork = true;
  useStudio.setState({ openedAt: null, skipped: false, stage: 'waiting', stoppedAt: null, progress: null, progressAt: null, chatRunning: false, chat: [], chatDraft: '', workingBy: null });
}

/**
 * Take a project from the broadcast (or a fetch) once per revision: every edit, undo and redo makes a new
 * revision, so an equal one is the same project and an older one has been overtaken.
 */
function acceptProject(project: Project) {
  const cur = useStudio.getState().project;
  if (cur && project.revision <= cur.revision) return;
  useStudio.setState({ project, ...fitTo(project) });
  settleRevisions();
}

/** The selection and playhead kept inside a project that just arrived: clips it lost are unselected, a time past its end is clamped. */
function fitTo(project: Project): { selection?: string[]; time?: number } {
  const { selection, time } = useStudio.getState();
  const kept = selection.filter((id) => findClip(project, id));
  const dur = projectDuration(project);
  return { ...(kept.length !== selection.length ? { selection: kept } : {}), ...(time > dur ? { time: dur } : {}) };
}

/** How long an edit waits for its project in the broadcast before it fetches it (the socket may be reconnecting). */
const BROADCAST_WAIT_MS = 2_000;
const revisionWaiters = new Set<{ revision: number; done(): void }>();

function settleRevisions() {
  const have = useStudio.getState().project?.revision ?? -1;
  for (const w of [...revisionWaiters]) if (w.revision <= have) w.done();
}

/**
 * Resolves once the store holds `revision` or a newer one. While the socket is not open no broadcast is
 * coming, so the project is fetched at once; otherwise only after BROADCAST_WAIT_MS without it.
 */
function untilRevision(revision: number): Promise<void> {
  if ((useStudio.getState().project?.revision ?? -1) >= revision) return Promise.resolve();
  return new Promise((resolve) => {
    const w = {
      revision,
      done() {
        clearTimeout(timer);
        revisionWaiters.delete(w);
        resolve();
      },
    };
    const fetchIt = () => { api.project().then((p) => acceptProject(p.project), () => undefined).finally(() => w.done()); };
    const timer = useStudio.getState().connected ? setTimeout(fetchIt, BROADCAST_WAIT_MS) : undefined;
    revisionWaiters.add(w);
    if (timer === undefined) fetchIt();
  });
}

/** New scene versions as a state update, or none when they are the same (the preview then keeps its frame). */
function sceneVersionsUpdate(next: Record<string, number> | undefined): { sceneVersions?: Record<string, number> } {
  if (!next) return {};
  const cur = useStudio.getState().sceneVersions;
  const same = Object.keys(next).length === Object.keys(cur).length && Object.entries(next).every(([k, v]) => cur[k] === v);
  return same ? {} : { sceneVersions: next };
}

/** Lines of the AI apps' activity the page keeps. */
const AI_ACTIVITY_KEPT = 200;

export function onEvent(e: ServerEvent) {
  switch (e.type) {
    case 'hello': {
      const first = useStudio.getState().openedAt === null;
      useStudio.setState({
        // A reconnect must not count as a fresh open: the handover never replays.
        ...(first ? { openedAt: Date.now() } : {}),
        progress: e.progress ?? null, progressAt: e.progressAt ?? null, chatRunning: e.chatRunning === true, chatOpen: e.ui?.chatOpen === true,
        loaded: true, project: e.project, transcripts: e.transcripts, analysis: e.analysis, analyzing: e.analyzing, denoised: e.denoised ?? [], denoising: e.denoising ?? [],
        canUndo: e.canUndo, canRedo: e.canRedo, fonts: e.fonts, jobs: Object.fromEntries(e.jobs.map((j) => [j.id, j])),
        ...sceneVersionsUpdate(e.sceneVersions),
        aiApps: e.clients ?? [], aiActivity: (e.activity ?? []).slice(-AI_ACTIVITY_KEPT),
        // after a reconnect the project may have lost clips she had selected, or got shorter
        ...fitTo(e.project),
      });
      if (e.testHooks) exposeTestHooks();
      settleRevisions();
      // a reply already running when the page (re)connects: the panel stays as she left it
      openChatOnWork = typeof e.ui?.chatOpen !== 'boolean';
      // the conversation as stored: also what happened while the socket was away
      refreshChat();
      // after a reload, follow an export that is still running (so a second one is not started by mistake)
      const running = e.jobs.find((j) => j.status === 'running');
      if (running && !useStudio.getState().exportJob) useStudio.setState({ exportJob: running.id });
      evaluateStage();
      break;
    }
    case 'change': {
      const transcripts = { ...useStudio.getState().transcripts };
      for (const [id, t] of Object.entries(e.transcripts)) {
        if (t) transcripts[id] = t;
        else delete transcripts[id];
      }
      useStudio.setState({ transcripts, canUndo: e.canUndo, canRedo: e.canRedo, ...sceneVersionsUpdate(e.sceneVersions) });
      // Revisions only grow (undo/redo also bump them), so the newest wins.
      acceptProject(e.project);
      if (e.source !== 'studio') {
        const a: Activity = { id: ++activityId, source: e.source, kind: e.kind, revision: e.revision, at: Date.now() };
        useStudio.setState({ activity: [a, ...useStudio.getState().activity].slice(0, 20) });
      }
      evaluateStage();
      break;
    }
    case 'analysis': {
      const analyzing = new Set(useStudio.getState().analyzing);
      if (e.status === 'running') analyzing.add(e.mediaId);
      // faces arrive after the analysis, while she works: they change no busy state
      else if (e.status !== 'faces') analyzing.delete(e.mediaId);
      const analysis = { ...useStudio.getState().analysis };
      if (e.analysis) analysis[e.mediaId] = e.analysis;
      useStudio.setState({ analyzing: [...analyzing], analysis });
      break;
    }
    case 'denoise': {
      const have = new Set(useStudio.getState().denoised);
      if (e.status === 'done') have.add(e.mediaId);
      else have.delete(e.mediaId);
      const busy = new Set(useStudio.getState().denoising);
      if (e.status === 'running') busy.add(e.mediaId);
      else busy.delete(e.mediaId);
      useStudio.setState({ denoised: [...have], denoising: [...busy] });
      break;
    }
    case 'activity':
      useStudio.setState({ aiActivity: [...useStudio.getState().aiActivity, ...e.entries].slice(-AI_ACTIVITY_KEPT) });
      break;
    case 'clients':
      useStudio.setState({ aiApps: e.clients });
      break;
    case 'scenes':
      useStudio.setState(sceneVersionsUpdate(e.sceneVersions));
      break;
    case 'progress':
      useStudio.setState({ progress: e.progress, progressAt: e.at });
      evaluateStage();
      break;
    case 'chat':
      // every event of a reply comes before its `done`: running until then
      if (e.event.type === 'done') finishedReply = e.event.replyId;
      useStudio.setState({ chatRunning: e.event.type !== 'done' });
      followReply(e.event);
      evaluateStage();
      break;
    case 'export': {
      const { type: _t, ...job } = e;
      useStudio.setState({ jobs: { ...useStudio.getState().jobs, [job.id]: job } });
      break;
    }
  }
}

export function startSync() {
  void refreshKey();
  const stop = connectEvents(onEvent, (connected) => useStudio.setState({ connected }));
  const ticker = setInterval(() => evaluateStage(), 1000);
  return () => {
    clearInterval(ticker);
    resetJourney();
    stop();
  };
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

/**
 * A value derived from the playhead, for parts that show "now". Paused, it follows every seek and scrub;
 * while playing, it is read at most `hz` times per second. The component renders only when the value
 * changes, so derive something small (an index, an id), or the time itself.
 */
export function usePlayheadValue<T extends string | number | boolean | null | undefined>(derive: (t: number) => T, hz: number): T {
  const playing = useStudio((s) => s.playing);
  const subscribe = useCallback((cb: () => void) => playhead.subscribe(cb, { hz: playing ? hz : undefined }), [playing, hz]);
  return useSyncExternalStore(subscribe, () => derive(playhead.get()));
}

const identity = (t: number) => t;

let envelopeCache: { project: Project; transcripts: Record<string, Transcript>; analysis: Record<string, Analysis>; envelopes: Map<string, Envelope> } | null = null;

/**
 * The clips' audio envelopes for the preview. Recomputed only when the project, transcripts or analysis
 * object changes identity (speech regions are not cheap), so a playhead tick or a selection costs nothing.
 */
export function previewEnvelopes(project: Project): Map<string, Envelope> {
  const { transcripts, analysis } = useStudio.getState();
  const c = envelopeCache;
  if (c && c.project === project && c.transcripts === transcripts && c.analysis === analysis) return c.envelopes;
  const envelopes = audioEnvelopes(project, { transcripts, analysis });
  envelopeCache = { project, transcripts, analysis, envelopes };
  return envelopes;
}

/** The playhead time: exact when paused, at most `hz` updates per second while playing. */
export function usePlayheadTime(hz: number): number {
  return usePlayheadValue(identity, hz);
}

/**
 * Test hook: the e2e tests drive the clock and read the playhead through `window.__lynk`. Only a server
 * started for tests (LYNK_STUDIO_TEST=1) offers it, in its hello, and only a page opened with ?lynk-test
 * takes it, so the studio she uses never puts its store on the page. As the desktop app's
 * LYNK_DESKTOP_TEST, it is read at run time: the e2e tests drive the same build that ships.
 */
/** Set by the viewer: the gain the preview plays a clip at. Read only through `window.__lynk.previewGain`. */
let previewGainHook: ((clipId: string) => number | undefined) | null = null;
export function setPreviewGainHook(fn: ((clipId: string) => number | undefined) | null) { previewGainHook = fn; }

function exposeTestHooks() {
  if (typeof location === 'undefined' || !new URLSearchParams(location.search).has('lynk-test')) return;
  Object.assign(window, { __lynk: { useStudio, playhead, previewGain: (clipId: string) => previewGainHook?.(clipId) } });
}
