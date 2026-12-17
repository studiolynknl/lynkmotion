/** Round a time in seconds to the nearest frame boundary (never negative). */
export function snapTime(t: number, fps: number): number {
  const v = Math.round(t * fps) / fps;
  return v <= 0 ? 0 : v;
}

/** Frame index for a time (floor, with a tiny epsilon against float noise). */
export function frameAt(t: number, fps: number): number {
  return Math.floor(t * fps + 1e-6);
}

/** Format seconds as broadcast timecode HH:MM:SS:FF. */
export function toTimecode(t: number, fps: number): string {
  const fpsInt = Math.round(fps);
  const totalFrames = Math.round(Math.max(0, t) * fps);
  const ff = totalFrames % fpsInt;
  const totalSeconds = Math.floor(totalFrames / fpsInt);
  const ss = totalSeconds % 60;
  const mm = Math.floor(totalSeconds / 60) % 60;
  const hh = Math.floor(totalSeconds / 3600);
  const p = (n: number) => String(n).padStart(2, '0');
  return `${p(hh)}:${p(mm)}:${p(ss)}:${p(ff)}`;
}

/**
 * Short human time `m:ss.cc` (context, transcript, tooltips). Rounded to hundredths first, so 59.999
 * gives `1:00.00`, not `0:60.00`.
 */
export function toShortTime(t: number): string {
  const cs = Math.round(Math.max(0, t) * 100);
  const m = Math.floor(cs / 6000);
  const s = (cs % 6000) / 100;
  return `${m}:${s.toFixed(2).padStart(5, '0')}`;
}

/** A clock in whole seconds, `m:ss` (durations, ruler ticks, notes): 38 → `0:38`, 61.6 → `1:02`. */
export function toClock(t: number): string {
  const s = Math.max(0, Math.round(t));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
}

/**
 * Parse a time given as seconds (number or "1.5" / "1.5s"), timecode
 * ("HH:MM:SS:FF") or minutes ("1:02.5").
 */
export function parseTime(value: string | number, fps: number): number {
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw new Error(`Invalid time: ${value}`);
    return value;
  }
  const s = value.trim();
  let m = /^(-?\d+(?:\.\d+)?)s?$/.exec(s);
  if (m) return Number(m[1]);
  m = /^(\d+):(\d{2}):(\d{2})[:;](\d{2})$/.exec(s);
  if (m) return ((Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3])) * Math.round(fps) + Number(m[4])) / fps;
  m = /^(\d+):(\d{1,2}(?:\.\d+)?)$/.exec(s);
  if (m) return Number(m[1]) * 60 + Number(m[2]);
  m = /^(\d+):(\d{2}):(\d{2}(?:\.\d+)?)$/.exec(s);
  if (m) return Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3]);
  throw new Error(`Invalid time "${value}". Use seconds (1.5), timecode (00:00:01:15) or m:ss (1:02.5).`);
}
