/**
 * Framing controls: one-click layouts for landscape footage (`layout.apply`), reset and align
 * (`clip.align`), the background behind a fitted clip and the clip's viewport. Every button
 * emits the same ops an agent would send.
 */
import { clipEnd, type Project, type VisualClip } from '@lynkmotion/core';
import { playhead } from '../lib/playhead.ts';
import { snapToFrame, useStudio } from '../lib/store.ts';
import { useStrings } from '../strings/index.ts';
import { ColorField, NumberField, Row, Section, Select, Toggle } from './fields.tsx';

type Layout = 'fill' | 'fit-blur' | 'fit-color' | 'stacked';
const LAYOUTS: Layout[] = ['fill', 'fit-blur', 'fit-color', 'stacked'];

/** A 9:16 thumbnail of what the layout does to a 16:9 shot. */
function LayoutSketch({ layout }: { layout: Layout }) {
  const shot = (y: number, h: number, x = 1, w = 16) => <rect className="shot" x={x} y={y} width={w} height={h} rx={0.6} />;
  return (
    <svg viewBox="0 0 18 32" className="layout-sketch" aria-hidden>
      <rect className="frame-bg" x={1} y={1} width={16} height={30} rx={1} />
      {layout === 'fill' && shot(1, 30)}
      {layout === 'fit-blur' && <><rect className="blurred" x={1} y={1} width={16} height={30} rx={1} />{shot(11.5, 9)}</>}
      {layout === 'fit-color' && shot(11.5, 9)}
      {layout === 'stacked' && <>{shot(1, 14.6)}{shot(16.4, 14.6)}</>}
    </svg>
  );
}

/** Layout buttons for clips, or for every video clip on a track. */
export function LayoutButtons({ target }: { target: { ids: string[] } | { track: string } }) {
  const s = useStrings(); const S = s.inspector;
  const apply = useStudio((s) => s.apply);
  return (
    <div className="layout-grid wide">
      {LAYOUTS.map((l) => (
        <button key={l} className="layout-btn" data-testid={`layout-${l}`} title={S.layoutHints[l]}
          onClick={() => void apply([{ op: 'layout.apply', layout: l, ...target }])}>
          <LayoutSketch layout={l} />
          <span>{S.layouts[l]}</span>
        </button>
      ))}
    </div>
  );
}

/** The track whose video is under the playhead (the lowest such track), for layout without a selection. */
export function trackUnderPlayhead(project: Project, time: number) {
  return project.tracks.find((t) => t.kind === 'visual' && t.clips.some((c) => (c.type === 'video' || c.type === 'image') && time >= c.start - 1e-6 && time < clipEnd(c) - 1e-6));
}

const EDGES = ['left', 'hcenter', 'right', 'top', 'vcenter', 'bottom'] as const;
const TRANSFORM_KEYS = ['x', 'y', 'scale', 'scaleX', 'scaleY', 'rotation'] as const;

/** Reset and align buttons for any clip with a transform. They act at the playhead at the moment of the click. */
export function FramingButtons({ clip }: { clip: VisualClip }) {
  const s = useStrings(); const S = s.inspector;
  const apply = useStudio((s) => s.apply);
  const keyed = (k: string) => !!clip.keyframes?.[k as keyof typeof clip.keyframes]?.length;
  const reset = () => void apply([
    ...TRANSFORM_KEYS.filter(keyed).map((property) => ({ op: 'keyframe.remove', clipId: clip.id, property })),
    { op: 'clip.update', id: clip.id, set: { transform: { x: null, y: null, scale: 1, scaleX: 1, scaleY: 1, rotation: 0 } } },
  ]);
  const align = (edge: (typeof EDGES)[number]) => {
    const axis = edge === 'left' || edge === 'hcenter' || edge === 'right' ? 'x' : 'y';
    // An animated axis gets a keyframe at the playhead (clip-local time) instead of moving every keyframe.
    const time = playhead.get();
    const inside = time >= clip.start - 1e-6 && time < clipEnd(clip) - 1e-6;
    const at = keyed(axis) && inside ? snapToFrame(time - clip.start) : undefined;
    void apply([{ op: 'clip.align', id: clip.id, to: 'frame', edge, ...(at !== undefined ? { at } : {}) }]);
  };
  return (
    <>
      <div className="align-grid wide" role="group" aria-label={S.alignToFrame}>
        {EDGES.map((e) => (
          <button key={e} className="btn ghost small" data-testid={`align-${e}`} title={`${S.alignToFrame}: ${S.edges[e]}`} onClick={() => align(e)}>{S.edges[e]}</button>
        ))}
      </div>
      <div className="wide">
        <button className="btn ghost small" data-testid="reset-transform" onClick={reset}>{S.resetTransform}</button>
      </div>
    </>
  );
}

/** Layout, background and viewport for a video or image clip. */
export function LayoutSection({ clip, ids }: { clip: Extract<VisualClip, { type: 'video' | 'image' }>; ids: string[] }) {
  const s = useStrings(); const S = s.inspector;
  const project = useStudio((s) => s.project)!;
  const apply = useStudio((s) => s.apply);
  const update = (set: Record<string, unknown>) => apply([{ op: 'clip.update', id: clip.id, set }]);
  const { width: W, height: H } = project.settings;
  const bg = clip.background;
  const vp = clip.viewport;
  const setVp = (k: 'x' | 'y' | 'width' | 'height', v: number) => void update({ viewport: { ...vp!, [k]: v } });
  return (
    <Section title={S.layout}>
      <LayoutButtons target={{ ids }} />
      <Row label={S.backgroundFill}>
        <Select value={bg?.type ?? 'none'} options={['none', 'blur', 'color'] as const} testId="background-type"
          onChange={(v) => void apply([
            // clip.update deep-merges, so clear the old background first: blur fields must not stick to a colour.
            { op: 'clip.update', id: clip.id, set: { background: null } },
            ...(v === 'none' ? [] : [{ op: 'clip.update', id: clip.id, set: { background: v === 'blur' ? { type: 'blur' } : { type: 'color', color: '#000000' } } }]),
          ])} />
      </Row>
      {bg?.type === 'blur' && (
        <>
          <Row label={S.blur}><NumberField value={bg.amount} min={0} step={2} precision={0} suffix="px" onCommit={(v) => void update({ background: { type: 'blur', amount: v, dim: bg.dim } })} /></Row>
          <Row label={S.dim}><NumberField value={bg.dim} min={0} max={1} step={0.05} precision={2} onCommit={(v) => void update({ background: { type: 'blur', amount: bg.amount, dim: v } })} /></Row>
        </>
      )}
      {bg?.type === 'color' && <Row label={S.color} wide><ColorField value={bg.color} onChange={(v) => void update({ background: { type: 'color', color: v } })} /></Row>}
      <Row label={S.viewport}>
        <Toggle value={!!vp} onChange={(v) => void update({ viewport: v ? { x: 0, y: 0, width: W, height: H } : null })} />
      </Row>
      {vp && (
        <>
          <Row label={S.x}><NumberField value={vp.x} step={1} precision={0} onCommit={(v) => setVp('x', v)} /></Row>
          <Row label={S.y}><NumberField value={vp.y} step={1} precision={0} onCommit={(v) => setVp('y', v)} /></Row>
          <Row label={S.width}><NumberField value={vp.width} min={1} step={1} precision={0} onCommit={(v) => setVp('width', v)} /></Row>
          <Row label={S.height}><NumberField value={vp.height} min={1} step={1} precision={0} onCommit={(v) => setVp('height', v)} /></Row>
        </>
      )}
    </Section>
  );
}
