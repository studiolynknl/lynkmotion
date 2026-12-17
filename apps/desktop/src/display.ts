/**
 * Compatibele weergave (Instellingen › Algemeen, Windows only). With some screens, DisplayLink docks and
 * USB screens among them, the screens go black for a moment when Chromium starts or stops presenting
 * through DirectComposition, which Electron does on Windows. With the setting on, the window is drawn
 * without DirectComposition; the GPU still draws it. Chromium reads the switch once, before the app is
 * ready, so a change applies after a restart.
 */
export function displaySwitches(platform: NodeJS.Platform, compatibleDisplay: boolean): string[] {
  return platform === 'win32' && compatibleDisplay ? ['disable-direct-composition'] : [];
}
