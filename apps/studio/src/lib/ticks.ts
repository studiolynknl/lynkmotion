/**
 * The ticks (seconds) worth drawing at this zoom: none when any two would sit closer than `minPx`,
 * so a dense run of scene cuts or beats fades out instead of turning into a smear.
 */
export function visibleTicks(times: number[], pxPerSecond: number, minPx = 4): number[] {
  const sorted = [...times].sort((a, b) => a - b);
  for (let i = 1; i < sorted.length; i++) if ((sorted[i] - sorted[i - 1]) * pxPerSecond < minPx) return [];
  return sorted;
}
