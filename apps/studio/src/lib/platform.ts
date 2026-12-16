/** The desktop app tells the page which system it runs on; a plain browser has no `lynkDesktop`. */
export type DesktopPlatform = 'win32' | 'darwin' | 'linux' | null;

export function desktopPlatform(): DesktopPlatform {
  const p = (window as unknown as { lynkDesktop?: { platform?: unknown } }).lynkDesktop?.platform;
  return p === 'win32' || p === 'darwin' || p === 'linux' ? p : null;
}

/** A Mac, in the desktop app or a browser: shortcuts are shown with ⌘ there, with Ctrl elsewhere. */
export function onMac(): boolean {
  return desktopPlatform() === 'darwin' || (typeof navigator !== 'undefined' && /Mac/.test(navigator.platform));
}

/** The modifier key of the editor's shortcuts, as a tooltip shows it. */
export function modKey(): string {
  return onMac() ? '⌘' : 'Ctrl';
}
