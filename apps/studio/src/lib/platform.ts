/** The desktop app tells the page which system it runs on; a plain browser has no `lynkDesktop`. */
export type DesktopPlatform = 'win32' | 'darwin' | 'linux' | null;

export function desktopPlatform(): DesktopPlatform {
  const p = (window as unknown as { lynkDesktop?: { platform?: unknown } }).lynkDesktop?.platform;
  return p === 'win32' || p === 'darwin' || p === 'linux' ? p : null;
}
