import { memo } from 'react';
import {
  ANIMATION_PRESETS, CAPTION_STYLE_PRESETS, clipEnd, findMedia, FONT_FAMILIES, interpolateKeyframes, TEXT_STYLE_PRESETS, TRANSITION_TYPES, toTimecode,
  type AnimatableProperty, type Clip,
} from '@lynkmotion/core';
import { resolveTextStyle } from '@lynkmotion/renderer';
import { playhead } from '../lib/playhead.ts';
import { selectedClip, usePlayheadTime, usePlayheadValue, useStudio } from '../lib/store.ts';
import { useStrings } from '../strings/index.ts';
import { ColorField, KeyframeButton, NumberField, Row, Section, Select, TextField, Toggle } from './fields.tsx';
import { Icon } from './Icon.tsx';
import { clipLabel } from './Timeline.tsx';
import { FramingButtons, LayoutButtons, LayoutSection, trackUnderPlayhead } from './LayoutSection.tsx';

const presetsOfKind = (kind: string) => Object.entries(ANIMATION_PRESETS).filter(([, p]) => p.kind === kind).map(([n]) => n);

/**
 * While playing, the values shown at the playhead (keyframed numbers, the caption word) update this many
 * times per second. Edits and clicks always use the playhead at the moment of the action.
 */
const PLAYING_HZ = 10;

/** Clip-local time at timeline time t, inside the clip. */
const localAt = (clip: Clip, t: number) => Math.min(Math.max(0, t - clip.start), clip.duration);

/** The properties of `clip` with a keyframe at timeline time t (within half a frame), as "x,opacity". */
function keyedAt(clip: Clip | null, t: number, fps: number): string {
  if (!clip || !('keyframes' in clip)) return '';
  const local = localAt(clip, t);
  return Object.entries(clip.keyframes ?? {}).filter(([, kfs]) => kfs?.some((k) => Math.abs(k.t - local) < 0.5 / fps)).map(([p]) => p).join(',');
}

export function Inspector() {
  const s = useStrings(); const S = s.inspector;
  const project = useStudio((s) => s.project)!;
  const selection = useStudio((s) => s.selection);
  const time = usePlayheadTime(PLAYING_HZ);
  const apply = useStudio((s) => s.apply);
  const denoising = useStudio((s) => s.denoising);
  const sel = selectedClip({ project, selection });
  // Which diamonds show "a keyframe here": checked on every playhead change, renders only when it changes,
  // so it stays exact while playing.
  const keyedHere = usePlayheadValue((t) => keyedAt(sel?.clip ?? null, t, project.settings.fps), 0);
  if (!sel) {
    // Layout still works without a single selection: on the selected media clips, or on the track under the playhead.
    const media = project.tracks.flatMap((t) => t.clips).filter((c) => selection.includes(c.id) && (c.type === 'video' || c.type === 'image')).map((c) => c.id);
    const track = selection.length ? undefined : trackUnderPlayhead(project, time);
    return (
      <div className="inspector">
        <div className="panel-empty">{selection.length > 1 ? S.clipsSelected(selection.length) : S.empty}</div>
        {media.length > 0 && <Section title={S.layout}><LayoutButtons target={{ ids: media }} /></Section>}
        {track && (
          <Section title={S.layout} right={<span className="hint">{S.layoutTrack(track.name)}</span>}>
            <LayoutButtons target={{ track: track.id }} />
          </Section>
        )}
      </div>
    );
  }
  const { clip } = sel;
  const fps = project.settings.fps;
  const { width: W, height: H } = project.settings;
  const update = (set: Record<string, unknown>) => apply([{ op: 'clip.update', id: clip.id, set }]);
  const local = localAt(clip, time);
  const insideAt = (t: number) => t >= clip.start - 1e-6 && t <= clipEnd(clip) + 1e-6;
  const inside = insideAt(time);
  const keyed = new Set(keyedHere ? keyedHere.split(',') : []);

  // Keyframed numeric property: value at the playhead, plus a diamond to toggle a key there.
  const kfProp = (prop: AnimatableProperty, base: number, opts: { step?: number; min?: number; max?: number; precision?: number; suffix?: string } = {}) => {
    const kfs = 'keyframes' in clip ? clip.keyframes?.[prop] ?? [] : [];
    const valueAt = (l: number) => (kfs.length ? interpolateKeyframes(kfs, l) ?? base : base);
    const v = valueAt(local);
    const commit = (nv: number) => {
      const l = localAt(clip, playhead.get());
      if (kfs.length) void apply([{ op: 'keyframe.set', clipId: clip.id, property: prop, t: +l.toFixed(4), value: nv }]);
      else if (prop === 'opacity') void update({ opacity: nv });
      else if (['brightness', 'contrast', 'saturate', 'blur'].includes(prop)) void update({ filters: { [prop]: nv } });
      else if (prop === 'width' || prop === 'height') void update({ [prop]: nv });
      else void update({ transform: { [prop]: nv } });
    };
    return (
      <span className="kf-field">
        <NumberField value={v} onCommit={commit} {...opts} testId={`insp-${prop}`} />
        {'keyframes' in clip && (
          <KeyframeButton active={keyed.has(prop)} has={kfs.length > 0} onClick={() => {
            const t = playhead.get();
            if (!insideAt(t)) return;
            const l = localAt(clip, t);
            const at = kfs.find((k) => Math.abs(k.t - l) < 0.5 / fps);
            void apply([at ? { op: 'keyframe.remove', clipId: clip.id, property: prop, t: at.t } : { op: 'keyframe.set', clipId: clip.id, property: prop, t: +l.toFixed(4), value: valueAt(l) }]);
          }} />
        )}
      </span>
    );
  };

  const anim = (kind: 'in' | 'out' | 'loop' | 'text') => {
    if (!('animations' in clip)) return null;
    const names = presetsOfKind(kind);
    const current = clip.animations.find((a) => names.includes(a.preset));
    return (
      <Row label={kind === 'in' ? S.in : kind === 'out' ? S.out : kind === 'loop' ? S.loop : S.textAnim}>
        <Select value={current?.preset ?? 'none'} options={['none', ...names]} testId={`anim-${kind}`}
          onChange={(v) => void apply([v === 'none'
            ? { op: 'animation.remove', clipId: clip.id, preset: current?.preset }
            : { op: 'animation.add', clipId: clip.id, animation: { preset: v } }])} />
      </Row>
    );
  };

  const textStyle = (c: Extract<Clip, { type: 'text' | 'captions' }>) => {
    const kind = c.type;
    const r = resolveTextStyle(c.style as Record<string, unknown>, project, kind);
    const presets = kind === 'captions' ? CAPTION_STYLE_PRESETS : TEXT_STYLE_PRESETS;
    const setStyle = (style: Record<string, unknown>) => void (kind === 'captions'
      ? apply([{ op: 'captions.setStyle', clipId: c.id, style }])
      : update({ style }));
    return (
      <Section title={S.style}>
        <Row label={S.preset} wide>
          <Select value={(c.style.preset as string) ?? ''} options={Object.keys(presets)} testId="style-preset"
            onChange={(v) => void (kind === 'captions' ? apply([{ op: 'captions.setStyle', clipId: c.id, preset: v }]) : update({ style: { preset: v } }))} />
        </Row>
        <Row label={S.font} wide><Select value={r.fontFamily as (typeof FONT_FAMILIES)[number]} options={[...new Set([...FONT_FAMILIES, r.fontFamily])]} onChange={(v) => setStyle({ fontFamily: v })} /></Row>
        <Row label={S.size}><NumberField value={r.fontSize} min={4} step={2} precision={0} onCommit={(v) => setStyle({ fontSize: v })} /></Row>
        <Row label={S.weight}><Select value={String(r.fontWeight)} options={['400', '500', '600', '700', '800', '900']} onChange={(v) => setStyle({ fontWeight: Number(v) })} /></Row>
        <Row label={S.color} wide><ColorField value={r.color} onChange={(v) => setStyle({ color: v })} /></Row>
        <Row label={S.align}><Select value={r.align} options={['left', 'center', 'right'] as const} onChange={(v) => setStyle({ align: v })} /></Row>
        <Row label={S.uppercase}><Toggle value={r.uppercase} onChange={(v) => setStyle({ uppercase: v })} /></Row>
        <Row label={S.stroke}><Toggle value={!!r.stroke && r.stroke.width > 0} onChange={(v) => setStyle({ stroke: v ? { color: '#000000', width: 6 } : null })} /></Row>
        {r.stroke && r.stroke.width > 0 && <Row label={S.outlineWidth}><NumberField value={r.stroke.width} min={0} step={1} precision={0} onCommit={(v) => setStyle({ stroke: { ...r.stroke, width: v } })} /></Row>}
        <Row label={S.background}><Toggle value={!!r.background} onChange={(v) => setStyle({ background: v ? { color: 'rgba(0,0,0,0.6)', padding: 16, radius: 12, mode: 'box' } : null })} /></Row>
        {r.background && <Row label={S.boxColour} wide><ColorField value={r.background.color} onChange={(v) => setStyle({ background: { ...r.background, color: v } })} /></Row>}
        {kind === 'captions' && (
          <>
            <Row label={S.captionMode}><Select value={r.mode} options={['subtitle', 'karaoke', 'wordPop', 'highlight', 'oneWord'] as const} onChange={(v) => setStyle({ mode: v })} /></Row>
            <Row label={S.activeColor} wide><ColorField value={r.activeColor} onChange={(v) => setStyle({ activeColor: v })} /></Row>
            <Row label={s.captions.words}><NumberField value={r.maxWordsPerPage} min={1} max={20} step={1} precision={0} onCommit={(v) => setStyle({ maxWordsPerPage: v })} /></Row>
          </>
        )}
      </Section>
    );
  };

  return (
    <div className="inspector" data-testid="inspector">
      <header className="insp-head">
        <div className="insp-name">{clipLabel(project, clip)}</div>
        <div className="insp-sub">
          <span>{S.selectedOnTimeline}</span>
          <span className="insp-id tabular" title={S.clipId}>{clip.id}</span>
        </div>
      </header>

      <Section title={S.timing}>
        <Row label={S.start}><NumberField value={clip.start} min={0} step={1 / fps} precision={3} suffix="s" testId="insp-start" onCommit={(v) => void apply([{ op: 'clip.move', id: clip.id, start: v }])} /></Row>
        <Row label={S.duration}><NumberField value={clip.duration} min={1 / fps} step={1 / fps} precision={3} suffix="s" testId="insp-duration" onCommit={(v) => void apply([{ op: 'clip.trim', id: clip.id, end: clip.start + v }])} /></Row>
        <Row label={S.end} wide><span className="tabular dim">{toTimecode(clip.start, fps)} → {toTimecode(clipEnd(clip), fps)}</span></Row>
      </Section>

      {(clip.type === 'video' || clip.type === 'image') && <LayoutSection clip={clip} ids={[clip.id]} />}

      {clip.type === 'text' && (
        <Section title={S.text}>
          <Row label={S.text} wide><TextField multiline value={clip.text} testId="insp-text" onCommit={(v) => void update({ text: v })} /></Row>
        </Section>
      )}
      {(clip.type === 'text' || clip.type === 'captions') && textStyle(clip)}
      {clip.type === 'captions' && <CaptionWords clipId={clip.id} />}

      {'transform' in clip && (
        <Section title={S.transform} right={!inside ? <span className="hint">{S.keyframeHint}</span> : undefined}>
          <Row label={S.x}>{kfProp('x', clip.transform.x ?? W / 2, { step: 1, precision: 0 })}</Row>
          <Row label={S.y}>{kfProp('y', clip.transform.y ?? H / 2, { step: 1, precision: 0 })}</Row>
          <Row label={S.scale}>{kfProp('scale', clip.transform.scale, { step: 0.01, min: 0, precision: 2 })}</Row>
          <Row label={S.rotation}>{kfProp('rotation', clip.transform.rotation, { step: 1, precision: 1, suffix: '°' })}</Row>
          <Row label={S.opacity}>{kfProp('opacity', clip.opacity, { step: 0.01, min: 0, max: 1, precision: 2 })}</Row>
          {clip.type !== 'captions' && <FramingButtons clip={clip} />}
        </Section>
      )}

      {'animations' in clip && (
        <Section title={S.animation}>
          {anim('in')}
          {anim('out')}
          {anim('loop')}
          {clip.type === 'text' && anim('text')}
        </Section>
      )}

      {clip.type === 'shape' && (
        <Section title={S.shape}>
          <Row label={S.shape}><Select value={clip.shape} options={['rect', 'ellipse', 'line', 'progress'] as const} onChange={(v) => void update({ shape: v })} /></Row>
          <Row label={S.width}>{kfProp('width', clip.width, { step: 1, min: 1, precision: 0 })}</Row>
          <Row label={S.height}>{kfProp('height', clip.height, { step: 1, min: 1, precision: 0 })}</Row>
          <Row label={S.fill} wide><ColorField value={clip.fill ?? '#ffffff'} onChange={(v) => void update({ fill: v })} /></Row>
          <Row label={S.radius}><NumberField value={clip.radius} min={0} step={1} precision={0} onCommit={(v) => void update({ radius: v })} /></Row>
        </Section>
      )}

      {clip.type === 'three' && (
        <Section title={S.scene}>
          <Row label={S.scene} wide><TextField value={clip.scene} onCommit={(v) => void update({ scene: v })} /></Row>
          <Row label={S.params} wide>
            <TextField multiline value={JSON.stringify(clip.params ?? {}, null, 1)} onCommit={(v) => { try { void update({ params: JSON.parse(v) }); } catch { useStudio.setState({ error: { message: S.paramsInvalid, at: Date.now() } }); } }} />
          </Row>
        </Section>
      )}

      {(clip.type === 'video' || clip.type === 'image') && (
        <Section title={S.fit}>
          <Row label={S.fit}><Select value={clip.fit} options={['cover', 'contain', 'fill', 'none'] as const} onChange={(v) => void update({ fit: v })} /></Row>
          <Row label={S.chroma}><Toggle value={!!clip.chromaKey} onChange={(v) => void update({ chromaKey: v ? { color: '#00ff00' } : null })} /></Row>
          {clip.chromaKey && <Row label={S.keyColour} wide><ColorField value={clip.chromaKey.color} onChange={(v) => void update({ chromaKey: { color: v } })} /></Row>}
        </Section>
      )}

      {(clip.type === 'video' || clip.type === 'audio') && (
        <Section title={S.audio}>
          <Row label={S.volume}><NumberField value={clip.volume} min={0} max={4} step={0.05} precision={2} testId="insp-volume" onCommit={(v) => void update({ volume: v })} /></Row>
          <Row label={S.mute}><Toggle value={clip.muted} onChange={(v) => void update({ muted: v })} /></Row>
          <Row label={S.fadeIn}><NumberField value={clip.fadeIn} min={0} step={0.05} precision={2} suffix="s" onCommit={(v) => void update({ fadeIn: v })} /></Row>
          <Row label={S.fadeOut}><NumberField value={clip.fadeOut} min={0} step={0.05} precision={2} suffix="s" onCommit={(v) => void update({ fadeOut: v })} /></Row>
          <Row label={S.speed}><NumberField value={clip.speed} min={0.1} max={10} step={0.05} precision={2} suffix="×" onCommit={(v) => void update({ speed: v })} /></Row>
          {/* Silent media has nothing to duck, level or clean: export and preview skip it too. */}
          {findMedia(project, clip.mediaId)?.probe.hasAudio !== false && (
            <>
              <Row label={S.duck}><Toggle value={clip.duckUnderSpeech != null} testId="insp-duck" onChange={(v) => void update({ duckUnderSpeech: v ? -12 : null })} /></Row>
              <span className="hint wide">{S.duckSub}</span>
              <Row label={S.normalize}><Toggle value={!!clip.normalize} testId="insp-normalize" onChange={(v) => void update({ normalize: v })} /></Row>
              <span className="hint wide">{S.normalizeSub}</span>
              <Row label={S.denoise}><Toggle value={!!clip.denoise} testId="insp-denoise" onChange={(v) => void update({ denoise: v })} /></Row>
              <span className="hint wide">{clip.denoise && denoising.includes(clip.mediaId) ? S.denoising : S.denoiseSub}</span>
            </>
          )}
        </Section>
      )}

      {'filters' in clip && clip.type !== 'captions' && (
        <Section title={S.filters}>
          <Row label={S.brightness}>{kfProp('brightness', clip.filters?.brightness ?? 1, { step: 0.02, min: 0, precision: 2 })}</Row>
          <Row label={S.contrast}>{kfProp('contrast', clip.filters?.contrast ?? 1, { step: 0.02, min: 0, precision: 2 })}</Row>
          <Row label={S.saturate}>{kfProp('saturate', clip.filters?.saturate ?? 1, { step: 0.02, min: 0, precision: 2 })}</Row>
          <Row label={S.blur}>{kfProp('blur', clip.filters?.blur ?? 0, { step: 0.5, min: 0, precision: 1, suffix: 'px' })}</Row>
        </Section>
      )}

      {'transitionIn' in clip && (
        <Section title={S.transition}>
          <Row label={S.transitionType}><Select value={clip.transitionIn?.type ?? 'none'} options={['none', ...TRANSITION_TYPES]} testId="transition"
            onChange={(v) => void apply([{ op: 'transition.set', clipId: clip.id, transition: v === 'none' ? null : { type: v, duration: clip.transitionIn?.duration ?? 0.5 } }])} /></Row>
          {clip.transitionIn && <Row label={S.duration}><NumberField value={clip.transitionIn.duration} min={0.05} max={3} step={0.05} precision={2} suffix="s" onCommit={(v) => void apply([{ op: 'transition.set', clipId: clip.id, transition: { ...clip.transitionIn!, duration: v } }])} /></Row>}
        </Section>
      )}

      <div className="insp-actions">
        <button type="button" className="btn ghost small" onClick={() => void apply([{ op: 'clip.duplicate', id: clip.id }])}><Icon name="copy" size={18} /> {S.duplicate}</button>
        <button type="button" className="btn ghost small dim-btn" onClick={() => void apply([{ op: 'clip.remove', id: clip.id, ripple: useStudio.getState().ripple }])}><Icon name="trash" size={18} /> {S.delete}</button>
      </div>
    </div>
  );
}

/**
 * Caption words, editable in place (for typos the transcription got wrong). Memoized, and so is each
 * word: the inspector following the playhead does not render them, and the highlight moving on renders
 * only the words it moves between.
 */
const CaptionWords = memo(function CaptionWords({ clipId }: { clipId: string }) {
  const s = useStrings(); const S = s.inspector;
  const project = useStudio((s) => s.project)!;
  const clip = project.tracks.flatMap((t) => t.clips).find((c) => c.id === clipId);
  const words = clip?.type === 'captions' ? clip.words : null;
  const start = clip?.start ?? 0;
  // Indices of the words under the playhead, as "3" or "3,4".
  const activeKey = usePlayheadValue((t) => {
    if (!words) return '';
    const local = t - start;
    let key = '';
    for (let i = 0; i < words.length; i++) if (local >= words[i].start && local < words[i].end) key += (key ? ',' : '') + i;
    return key;
  }, PLAYING_HZ);
  if (!clip || clip.type !== 'captions') return null;
  const active = new Set(activeKey ? activeKey.split(',').map(Number) : []);
  return (
    <Section title={S.captionWords}>
      <div className="caption-words wide" data-testid="caption-words">
        {clip.words.map((w, i) => (
          <CaptionWord key={`${i}-${w.start}`} clipId={clipId} index={i} text={w.text} at={clip.start + w.start} active={active.has(i)} />
        ))}
      </div>
    </Section>
  );
});

const CaptionWord = memo(function CaptionWord({ clipId, index, text, at, active }: { clipId: string; index: number; text: string; at: number; active: boolean }) {
  return (
    <span className={`cw ${active ? 'active' : ''}`} onClick={() => useStudio.getState().setTime(at)}>
      <TextField value={text} testId={`caption-word-${index}`} onCommit={(v) => void useStudio.getState().apply([{ op: 'captions.editWord', clipId, index, text: v }])} />
    </span>
  );
});
