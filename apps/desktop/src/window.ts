/**
 * Options for the main window. The studio's top bar is the window chrome, so the native title bar is
 * hidden: Windows and Linux keep their own window controls as an overlay on the right, macOS keeps its
 * traffic lights on the left. Kept free of Electron imports so it can be tested without starting Electron.
 */
import type { BrowserWindowConstructorOptions } from 'electron';

export function windowOptions(platform: NodeJS.Platform, preload = '', additionalArguments: string[] = []): BrowserWindowConstructorOptions {
  const base: BrowserWindowConstructorOptions = {
    width: 1600,
    height: 1000,
    minWidth: 1100,
    minHeight: 700,
    title: 'Lynk Motion',
    backgroundColor: '#0d0e10',
    show: false,
    webPreferences: { preload, contextIsolation: true, sandbox: true, nodeIntegration: false, ...(additionalArguments.length ? { additionalArguments } : {}) },
  };
  if (platform === 'darwin') return { ...base, titleBarStyle: 'hidden', trafficLightPosition: { x: 16, y: 18 } };
  return { ...base, titleBarStyle: 'hidden', titleBarOverlay: { color: '#00000000', symbolColor: '#b4b9c0', height: 52 } };
}
