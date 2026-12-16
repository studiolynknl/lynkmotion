/**
 * The footage blur of the Backdrop, drawn into its small canvas once per copy instead of by the compositor
 * on every frame (a CSS blur over the window costs over 100 ms a frame on software GL).
 */

/** Saturation of the blurred footage, as the CSS filter had it. */
export const FOOTAGE_SATURATE = 0.75;

interface Size { width: number; height: number }

/**
 * The blur radius in pixels of the copy. The token is in CSS px of the frame element before its transform,
 * where a CSS filter blurs, and the copy fills that box with `object-fit: cover`.
 */
export function copyBlur(tokenPx: number, box: Size, copy: Size): number {
  const scale = Math.max(box.width / copy.width, box.height / copy.height);
  return tokenPx / scale;
}

/**
 * Pixels of edge extension around the copy before it is blurred: past three radii the blur takes nothing
 * from beyond the pad, so the edges stay opaque instead of fading into the dark behind.
 */
export function edgePad(blurPx: number): number {
  return Math.ceil(3 * blurPx) + 1;
}

/** The canvas filter for a blur of `blurPx` copy pixels. */
export function footageFilter(blurPx: number): string {
  return `blur(${+blurPx.toFixed(3)}px) saturate(${FOOTAGE_SATURATE})`;
}

/** A non-negative length in px (a token such as `80px`), or null. */
export function parsePx(v: string): number | null {
  const m = /^(\d+(?:\.\d+)?)px$/.exec(v.trim());
  return m ? Number(m[1]) : null;
}
