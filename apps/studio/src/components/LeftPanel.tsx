import { useRef, useState } from 'react';
import {
  BUILTIN_SCENES, CAPTION_STYLE_PRESETS, clipEnd, newId, TEMPLATES, TEXT_STYLE_PRESETS, toShortTime,
  type MediaAsset, type Project,
} from '@lynkmotion/core';
import { api } from '../lib/api.ts';
import { playhead } from '../lib/playhead.ts';
import { snapToFrame, useStudio, type RailTool } from '../lib/store.ts';
import { AUDIO_ACCEPT, draggingFiles, MEDIA_ACCEPT, useMediaUpload } from '../lib/upload.ts';
import { useStrings } from '../strings/index.ts';
import { Icon } from './Icon.tsx';
import { NotesPanel } from './Notes.tsx';

/** A visual track (above the main one) that is free in [start, start+dur]; creates one in the same batch if needed. */
export function freeOverlayTrack(project: Project, start: number, dur: number): { trackId: string; ops: unknown[] } {
  const visual = project.tracks.filter((t) => t.kind === 'visual' && !t.locked);
  for (const t of visual.slice(1)) {
    if (t.clips.every((c) => clipEnd(c) <= start + 1e-6 || c.start >= start + dur - 1e-6)) return { trackId: t.id, ops: [] };
  }
  const id = newId('t');
  return { trackId: id, ops: [{ op: 'track.add', kind: 'visual', id, name: 'Overlay' }] };
}

async function addAndSelect(ops: unknown[]) {
  const r = await useStudio.getState().apply(ops);
  const created = r.created?.filter((id) => id.startsWith('c_')) ?? [];
  if (r.ok && created.length) useStudio.getState().select([created[created.length - 1]]);
}

function MediaItem({ m }: { m: MediaAsset }) {
  const s = useStrings();
  const project = useStudio((s) => s.project)!;
  const analysis = useStudio((s) => s.analysis[m.id]);
  const analyzing = useStudio((s) => s.analyzing.includes(m.id));
  const transcript = useStudio((s) => s.transcripts[m.id]);
  const run = useStudio((s) => s.run);
  const addToTimeline = async () => {
    const t = snapToFrame(playhead.get());
    if (m.kind === 'audio') {
      const track = project.tracks.find((x) => x.kind === 'audio');
      const id = newId('t');
      await addAndSelect([...(track ? [] : [{ op: 'track.add', kind: 'audio', id, index: 0 }]), { op: 'clip.add', trackId: track?.id ?? id, clip: { type: 'audio', mediaId: m.id, start: t }, mode: 'overwrite' }]);
      return;
    }
    const main = project.tracks.find((x) => x.kind === 'visual')!;
    if (m.kind === 'video') {
      // Main track: append at the end so clips line up as a sequence.
      const end = main.clips.length ? Math.max(...main.clips.map(clipEnd)) : 0;
      await addAndSelect([{ op: 'clip.add', trackId: main.id, clip: { type: 'video', mediaId: m.id, start: end } }]);
    } else {
      const { trackId, ops } = freeOverlayTrack(project, t, 3);
      await addAndSelect([...ops, { op: 'clip.add', trackId, clip: { type: 'image', mediaId: m.id, start: t, duration: 3, animations: [{ preset: 'popIn' }] } }]);
    }
  };
  const thumb = m.kind === 'video' && analysis ? `/cache/filmstrips/${m.id}.jpg` : m.kind === 'image' ? `/project-files/${m.path.split('/').map(encodeURIComponent).join('/')}` : null;
  return (
    <li className="media-item" draggable data-testid={`media-${m.id}`}
      onDragStart={(e) => { e.dataTransfer.setData('application/x-lynk-media', m.id); e.dataTransfer.effectAllowed = 'copy'; }}>
      <div className={`thumb ${m.kind}`} style={thumb ? { backgroundImage: `url(${thumb})` } : undefined}>
        {!thumb && <Icon name={m.kind === 'audio' ? 'volume' : 'film'} size={18} />}
        {m.probe.duration > 0 && <span className="dur tabular">{toShortTime(m.probe.duration)}</span>}
      </div>
      <div className="media-meta">
        <div className="media-name" title={`${m.name} · ${m.id}`}>{m.name}</div>
        <div className="media-sub">
          {analyzing ? <span className="pending"><span className="spinner" />{s.media.analyzing}</span>
            : <>
              {m.probe.width ? <span>{m.probe.width}×{m.probe.height}</span> : null}
              {analysis?.silences.length ? <span>{s.media.silences(analysis.silences.length)}</span> : null}
              {transcript ? <span className="ok">{s.media.words(transcript.words.length)}</span> : null}
            </>}
        </div>
        <div className="media-actions">
          <button className="btn small" onClick={() => void addToTimeline()} data-testid={`add-${m.id}`}><Icon name="plus" size={12} /> {s.media.addToTimeline}</button>
          {m.kind !== 'image' && m.probe.hasAudio && (
            <button className="btn small ghost" onClick={() => { if (transcript && !window.confirm(s.media.retranscribeConfirm)) return; void run(s.media.transcribing(m.name), () => api.transcribe(m.id, { force: !!transcript })); }}>{transcript ? s.media.retranscribe : s.media.transcribe}</button>
          )}
          {m.kind !== 'audio' && (
            <button className="btn small ghost" title={s.media.cutoutHint} onClick={() => void run(s.media.cuttingOut(m.name), () => api.cutout(m.id))}>{s.media.cutout}</button>
          )}
        </div>
      </div>
    </li>
  );
}

/** Media, or only its audio (the Muziek tool). */
function MediaTab({ audioOnly = false }: { audioOnly?: boolean }) {
  const s = useStrings();
  const project = useStudio((s) => s.project)!;
  const input = useRef<HTMLInputElement>(null);
  const [over, setOver] = useState(false);
  const media = audioOnly ? project.media.filter((m) => m.kind === 'audio') : project.media;
  const upload = useMediaUpload();
  return (
    <div className={`media-tab ${over ? 'over' : ''}`}
      onDragOver={(e) => { if (draggingFiles(e)) { e.preventDefault(); setOver(true); } }}
      onDragLeave={() => setOver(false)}
      onDrop={(e) => { if (e.dataTransfer.files.length) { e.preventDefault(); setOver(false); void upload(e.dataTransfer.files); } }}>
      <button className="btn wide" onClick={() => input.current?.click()}><Icon name="upload" size={18} /> {s.media.import}</button>
      <input ref={input} type="file" multiple hidden accept={audioOnly ? AUDIO_ACCEPT : MEDIA_ACCEPT} data-testid="file-input" onChange={(e) => { if (e.target.files) void upload(e.target.files); e.target.value = ''; }} />
      <p className="hint center">{s.media.drop}</p>
      {media.length === 0 ? <p className="panel-empty">{audioOnly ? s.rail.musicEmpty : s.media.empty}</p> : (
        <ul className="media-list">{media.map((m) => <MediaItem key={m.id} m={m} />)}</ul>
      )}
    </div>
  );
}

function TextTab() {
  const s = useStrings();
  const project = useStudio((s) => s.project)!;
  const [anim, setAnim] = useState('popIn');
  const add = (preset: string, text: string) => {
    const t = snapToFrame(playhead.get());
    const { trackId, ops } = freeOverlayTrack(project, t, 3);
    const animations = anim === 'none' ? [] : ['typewriter', 'wordByWord', 'wordPop', 'wordRise'].includes(anim) ? [{ preset: anim }] : [{ preset: anim }, { preset: 'fadeOut' }];
    void addAndSelect([...ops, { op: 'clip.add', trackId, clip: { type: 'text', text, start: t, duration: 3, style: { preset }, animations } }]);
  };
  return (
    <div className="tab-pad">
      <label className="field">
        <span className="field-label">{s.text.animations}</span>
        <select value={anim} onChange={(e) => setAnim(e.target.value)}>
          {['popIn', 'slideIn', 'riseIn', 'zoomIn', 'blurIn', 'wipeIn', 'typewriter', 'wordByWord', 'wordPop', 'wordRise', 'none'].map((a) => <option key={a}>{a}</option>)}
        </select>
      </label>
      <div className="preset-grid">
        {Object.entries(TEXT_STYLE_PRESETS).map(([name, p]) => (
          <button key={name} className="preset-card" title={copyOf(s.presets.text, name, p.description).hint} onClick={() => add(name, name === 'subtitle' ? s.text.defaultSubtitle : s.text.placeholder)} data-testid={`text-${name}`}>
            <span className="preset-sample" style={{ fontFamily: String(p.style.fontFamily ?? 'Inter'), fontWeight: Number(p.style.fontWeight ?? 700), textTransform: p.style.uppercase ? 'uppercase' : undefined, color: String(p.style.color ?? '#fff') }}>Aa</span>
            <span className="preset-name">{copyOf(s.presets.text, name, p.description).name}</span>
          </button>
        ))}
      </div>
    </div>
  );
}

function CaptionsTab() {
  const s = useStrings();
  const project = useStudio((s) => s.project)!;
  const transcripts = useStudio((s) => s.transcripts);
  const apply = useStudio((s) => s.apply);
  const [preset, setPreset] = useState('bold-pop');
  const has = project.media.some((m) => transcripts[m.id]);
  const existing = project.tracks.flatMap((t) => t.clips).some((c) => c.type === 'captions');
  return (
    <div className="tab-pad">
      {!has && <p className="hint">{s.captions.needTranscript}</p>}
      <div className="preset-list">
        {Object.entries(CAPTION_STYLE_PRESETS).map(([name, p]) => (
          <button key={name} className={`preset-row ${preset === name ? 'on' : ''}`} onClick={() => setPreset(name)}>
            <span className="preset-name" title={name}>{copyOf(s.presets.captions, name, p.description).name}</span>
            <span className="hint">{copyOf(s.presets.captions, name, p.description).hint}</span>
          </button>
        ))}
      </div>
      <button className="btn wide" disabled={!has} data-testid="generate-captions"
        onClick={async () => { const r = await apply([{ op: 'captions.generate', preset }]); if (r.ok && r.created?.length) useStudio.getState().select([r.created.find((x) => x.startsWith('c_'))!]); }}>
        <Icon name="captions" size={18} /> {existing ? s.captions.regenerate : s.captions.generate}
      </button>
    </div>
  );
}

function TemplateForm({ name, onDone }: { name: string; onDone: () => void }) {
  const s = useStrings();
  const project = useStudio((s) => s.project)!;
  const info = TEMPLATES[name];
  const [params, setParams] = useState<Record<string, string>>({});
  return (
    <form className="template-form" onSubmit={async (e) => {
      e.preventDefault();
      const clean = Object.fromEntries(Object.entries(params).filter(([, v]) => v !== ''));
      await addAndSelect([{ op: 'template.apply', template: name, start: snapToFrame(playhead.get()), params: clean }]);
      onDone();
      void project;
    }}>
      {Object.entries(info.params).map(([k, desc]) => (
        <label key={k}><span title={k}>{paramCopy(s.presets.templates, name, k, desc).label}</span><input placeholder={paramCopy(s.presets.templates, name, k, desc).hint} value={params[k] ?? ''} onChange={(e) => setParams({ ...params, [k]: e.target.value })} onKeyDown={(e) => e.stopPropagation()} /></label>
      ))}
      <div className="row-btns"><button type="button" className="btn ghost small" onClick={onDone}>{s.common.cancel}</button><button className="btn small">{s.elements.add}</button></div>
    </form>
  );
}

function ElementsTab() {
  const s = useStrings();
  const project = useStudio((s) => s.project)!;
  const [open, setOpen] = useState<string | null>(null);
  const { width: W, height: H } = project.settings;
  const addClip = (clip: Record<string, unknown>) => {
    const t = snapToFrame(playhead.get());
    const dur = Number(clip.duration ?? 3);
    const { trackId, ops } = freeOverlayTrack(project, t, dur);
    void addAndSelect([...ops, { op: 'clip.add', trackId, clip: { start: t, duration: dur, ...clip } }]);
  };
  return (
    <div className="tab-pad">
      <h4>{s.elements.templates}</h4>
      <div className="preset-list">
        {Object.entries(TEMPLATES).map(([name, t]) => (
          <div key={name}>
            <button className={`preset-row ${open === name ? 'on' : ''}`} onClick={() => setOpen(open === name ? null : name)} data-testid={`template-${name}`}>
              <span className="preset-name" title={name}>{copyOf(s.presets.templates, name, t.description).name}</span><span className="hint">{copyOf(s.presets.templates, name, t.description).hint}</span>
            </button>
            {open === name && <TemplateForm name={name} onDone={() => setOpen(null)} />}
          </div>
        ))}
      </div>
      <h4>{s.elements.shapes}</h4>
      <div className="preset-grid">
        <button className="preset-card" onClick={() => addClip({ type: 'shape', shape: 'rect', width: W * 0.6, height: H * 0.12, radius: 24, fill: '#111111cc', animations: [{ preset: 'popIn' }] })}><span className="shape-ico rect" /><span className="preset-name">{s.shapes.box}</span></button>
        <button className="preset-card" onClick={() => addClip({ type: 'shape', shape: 'ellipse', width: 320, height: 320, fill: '#FFE600', animations: [{ preset: 'popIn' }, { preset: 'pulse' }] })}><span className="shape-ico ellipse" /><span className="preset-name">{s.shapes.circle}</span></button>
        <button className="preset-card" onClick={() => addClip({ type: 'shape', shape: 'line', width: W * 0.5, height: 8, fill: '#ffffff', animations: [{ preset: 'wipeIn' }] })}><span className="shape-ico line" /><span className="preset-name">{s.shapes.line}</span></button>
        <button className="preset-card" onClick={() => addClip({ type: 'shape', shape: 'progress', width: W, height: 12, fill: '#FFE600', transform: { y: H - 6 }, duration: Math.max(1, (() => { const d = Math.max(0, ...project.tracks.flatMap((t) => t.clips.map(clipEnd))); return d || 3; })()) })}><span className="shape-ico progress" /><span className="preset-name">{s.shapes.progress}</span></button>
      </div>
      <h4>{s.elements.scenes}</h4>
      <div className="preset-list">
        {Object.entries(BUILTIN_SCENES).map(([name, scene]) => (
          <button key={name} className="preset-row" onClick={() => addClip({ type: 'three', scene: name, params: name === 'builtin:extruded-text' ? { text: 'LYNK' } : {} })} data-testid={`scene-${name}`}>
            <span className="preset-name" title={name}>{copyOf(s.presets.scenes, name, scene.description).name}</span><span className="hint">{copyOf(s.presets.scenes, name, scene.description).hint}</span>
          </button>
        ))}
      </div>
    </div>
  );
}

interface PresetCopy { name: string; hint: string; params?: Record<string, { label: string; hint: string }> }

/** The name and hint of a style, template or scene in the current language; an id that has none yet falls back to core's text. */
function copyOf(group: object, id: string, description: string): PresetCopy {
  return (group as Record<string, PresetCopy | undefined>)[id] ?? { name: humanize(id.replace('builtin:', '')), hint: description };
}

/** The label and hint of a template field in the current language, falling back to its key and core's text. */
function paramCopy(group: object, template: string, key: string, description: string) {
  return copyOf(group, template, '').params?.[key] ?? { label: key, hint: description };
}

/** "lowerThird" / "bold-title" → "Lower third" / "Bold title". The id stays in the tooltip for talking to agents. */
export function humanize(id: string): string {
  const words = id.replace(/([a-z0-9])([A-Z])/g, '$1 $2').replace(/[-_]+/g, ' ').toLowerCase();
  return words.charAt(0).toUpperCase() + words.slice(1);
}

/** What a rail tool shows in its panel next to the rail. */
function ToolContent({ tool }: { tool: RailTool }) {
  const s = useStrings();
  switch (tool) {
    case 'media': return <MediaTab />;
    case 'text': return <TextTab />;
    case 'captions': return <CaptionsTab />;
    case 'music': return <MediaTab audioOnly />;
    case 'shapes': return <ElementsTab />;
    case 'notes': return <NotesPanel />;
  }
}

/**
 * The open rail tool's panel: a glass flyout next to the rail that floats over the edge of the stage
 * (it does not push the video). Escape closes it.
 */
export function ToolFlyout({ tool, onClose }: { tool: RailTool; onClose: () => void }) {
  const s = useStrings();
  return (
    <section className="flyout glass" aria-label={s.rail[tool]} data-testid="flyout" data-tool={tool}
      onKeyDown={(e) => { if (e.key === 'Escape') { e.stopPropagation(); onClose(); } }}>
      <header className="flyout-head"><h2 className="t-heading">{s.rail[tool]}</h2></header>
      <div className="panel-scroll">
        <ToolContent tool={tool} />
      </div>
    </section>
  );
}
