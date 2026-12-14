/**
 * Face analysis helpers: a per-scene summary for the context, and the path that
 * `clip.reframe { follow: "face" }` turns into keyframes. All coordinates are source display pixels.
 */
import type { Point } from './geometry.ts';
import type { Analysis, FaceBox } from './types.ts';

export interface FaceRect { x: number; y: number; w: number; h: number }
export interface FaceSegment { start: number; end: number; faces: FaceRect[] }
/** A point of a follow path (source seconds and pixels). `cutAt` is the scene change just before it, when `cut`. */
export interface PathPoint { t: number; x: number; y: number; cut: boolean; cutAt?: number }

const EPS = 1e-6;
const centreOf = (f: FaceRect): Point => ({ x: f.x + f.w / 2, y: f.y + f.h / 2 });
const dist2 = (a: Point, b: Point) => (a.x - b.x) ** 2 + (a.y - b.y) ** 2;
/** The same face in the next sample: its centre moved less than half its width. */
const sameFace = (prev: FaceRect, next: FaceRect) => Math.sqrt(dist2(centreOf(prev), centreOf(next))) < prev.w / 2;

function median(values: number[]): number {
  const s = [...values].sort((a, b) => a - b);
  const m = s.length >> 1;
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
}

function sortedFrames(analysis: Analysis) {
  return [...(analysis.faces?.frames ?? [])].sort((a, b) => a.t - b.t);
}

/** One entry per scene segment, with the median box of each face seen there (left to right). */
export function faceSegments(analysis: Analysis): FaceSegment[] {
  const frames = sortedFrames(analysis);
  const rate = analysis.faces?.sampleRate ?? 1;
  const end = analysis.probe.duration > 0 ? analysis.probe.duration : (frames.at(-1)?.t ?? 0) + 1 / rate;
  const cuts = [...new Set(analysis.scenes)].filter((s) => s > EPS && s < end - EPS).sort((a, b) => a - b);
  const bounds = [0, ...cuts, end];
  const out: FaceSegment[] = [];
  for (let i = 0; i < bounds.length - 1; i++) {
    const [start, stop] = [bounds[i], bounds[i + 1]];
    const inSeg = frames.filter((f) => f.t >= start - EPS && f.t < stop - EPS);
    const clusters: { last: FaceRect; boxes: FaceRect[] }[] = [];
    for (const frame of inSeg) {
      const used = new Set<number>();
      for (const face of frame.faces) {
        const k = clusters.findIndex((c, j) => !used.has(j) && sameFace(c.last, face));
        if (k >= 0) {
          used.add(k);
          clusters[k].last = face;
          clusters[k].boxes.push(face);
        } else {
          used.add(clusters.length);
          clusters.push({ last: face, boxes: [face] });
        }
      }
    }
    // A face seen in a single sample of a longer segment is more likely a false detection.
    const kept = clusters.filter((c) => c.boxes.length >= 2 || inSeg.length <= 1);
    const faces = kept
      .map((c) => ({ x: median(c.boxes.map((b) => b.x)), y: median(c.boxes.map((b) => b.y)), w: median(c.boxes.map((b) => b.w)), h: median(c.boxes.map((b) => b.h)) }))
      .sort((a, b) => a.x + a.w / 2 - (b.x + b.w / 2));
    out.push({ start, end: stop, faces });
  }
  return out;
}

/** The face whose centre is nearest `point`, or undefined in a frame without faces. */
export function nearestFace<F extends FaceRect>(frame: { faces: readonly F[] }, point: Point): F | undefined {
  let best: F | undefined;
  let bestD = Infinity;
  for (const f of frame.faces) {
    const d = dist2(centreOf(f), point);
    if (d < bestD) [best, bestD] = [f, d];
  }
  return best;
}

/**
 * Centre of one face over the source range [in, out], one point per detection frame (source time).
 * Starts on the face nearest `pick` (or `start`, the current framing), sticks to it while its centre
 * moves less than half its width per sample, and switches to the face nearest the last point after
 * a scene change or a gap of more than 1 s. Samples without that face hold the last point.
 * Smoothed with a centred moving average over `smooth` seconds that never crosses a cut.
 */
export function followPath(analysis: Analysis, range: { in: number; out: number }, start: Point, opts: { pick?: Point; smooth: number }): PathPoint[] {
  const frames = sortedFrames(analysis).filter((f) => f.t >= range.in - EPS && f.t <= range.out + EPS);
  const scenes = analysis.scenes ?? [];
  const raw: PathPoint[] = [];
  let cur: Point = opts.pick ?? start;
  let face: FaceBox | undefined;
  let lastSeen = -Infinity;
  let prevT: number | undefined;
  for (const f of frames) {
    const scene = prevT === undefined ? undefined : scenes.find((s) => s > prevT! + EPS && s <= f.t + EPS);
    const cut = scene !== undefined;
    if (face && !cut && f.t - lastSeen <= 1 + EPS) {
      const same = f.faces.filter((c) => sameFace(face!, c));
      const next = nearestFace({ faces: same }, centreOf(face));
      if (next) [face, lastSeen, cur] = [next, f.t, centreOf(next)];
    } else {
      const next = nearestFace(f, cur);
      if (next) [face, lastSeen, cur] = [next, f.t, centreOf(next)];
      else if (cut) face = undefined;
    }
    raw.push({ t: f.t, x: cur.x, y: cur.y, cut, ...(cut ? { cutAt: scene } : {}) });
    prevT = f.t;
  }
  if (opts.smooth <= 0) return raw;
  const half = opts.smooth / 2;
  const segment: number[] = [];
  let seg = 0;
  for (const p of raw) segment.push(p.cut ? ++seg : seg);
  return raw.map((p, i) => {
    let sx = 0;
    let sy = 0;
    let n = 0;
    for (let j = 0; j < raw.length; j++) {
      if (segment[j] !== segment[i] || Math.abs(raw[j].t - p.t) > half + EPS) continue;
      sx += raw[j].x;
      sy += raw[j].y;
      n++;
    }
    return { ...p, x: sx / n, y: sy / n };
  });
}

/**
 * Fewest points whose straight-line interpolation stays within `tolerance` (in value units) of
 * the input (Ramer–Douglas–Peucker on value error). Every `cut` point and the point before it are kept.
 */
export function reduceKeyframes<P extends { t: number; value: number; cut?: boolean }>(points: readonly P[], tolerance: number): P[] {
  if (points.length <= 2) return [...points];
  const runs: P[][] = [[]];
  for (const p of points) {
    if (p.cut && runs[runs.length - 1].length) runs.push([]);
    runs[runs.length - 1].push(p);
  }
  const keep = (run: P[]): P[] => {
    if (run.length <= 2) return run;
    const a = run[0];
    const b = run[run.length - 1];
    let worst = -1;
    let worstErr = tolerance;
    for (let i = 1; i < run.length - 1; i++) {
      const p = run[i];
      const lin = b.t === a.t ? a.value : a.value + ((b.value - a.value) * (p.t - a.t)) / (b.t - a.t);
      const err = Math.abs(p.value - lin);
      if (err > worstErr) [worst, worstErr] = [i, err];
    }
    if (worst < 0) return [a, b];
    return [...keep(run.slice(0, worst + 1)).slice(0, -1), ...keep(run.slice(worst))];
  };
  return runs.flatMap(keep);
}
