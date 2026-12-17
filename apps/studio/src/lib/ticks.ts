/**
 * The ticks (seconds) worth drawing at this zoom: none when any two would sit closer than `minPx`,
 * so a dense run of scene cuts or beats fades out instead of turning into a smear.
 */
export function visibleTicks(times: number[], pxPerSecond: number, minPx = 4): number[] {
  const sorted = [...times].sort((a, b) => a - b);
  for (let i = 1; i < sorted.length; i++) if ((sorted[i] - sorted[i - 1]) * pxPerSecond < minPx) return [];
  return sorted;
}

/**
 * Where ticks (timeline seconds, computed from the clip as it was before a drag) sit inside the clip, in px.
 * A move drag carries the clip and its content along, so they stay at the same place in it; a left trim
 * moves the clip's edge over content that stays put. Ticks outside the visible clip are dropped.
 */
export function tickLefts(times: number[], o: { clipStart: number; start: number; width: number; zoom: number; moving: boolean }): number[] {
  const from = o.moving ? o.clipStart : o.start;
  return times.map((t) => (t - from) * o.zoom).filter((x) => x >= 0 && x <= o.width);
}
