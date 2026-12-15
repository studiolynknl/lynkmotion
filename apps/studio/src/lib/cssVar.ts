/**
 * The value of a design token (a CSS custom property on :root), for code that draws on a canvas and
 * cannot use var(). Keeps tokens.css the single source of colours. Falls back when there is no document.
 */
export function cssVar(name: string, fallback = ''): string {
  if (typeof document === 'undefined') return fallback;
  const v = getComputedStyle(document.documentElement).getPropertyValue(name).trim();
  return v || fallback;
}
