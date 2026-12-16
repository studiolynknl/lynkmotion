// The electron-builder config package.mjs builds with, and how the macOS app is signed, decided by
// the secrets the release workflow passes in.
//
// With an Apple Developer ID certificate (CSC_LINK + CSC_KEY_PASSWORD) the app is signed with
// hardened runtime, and notarized when the Apple ID details are there too. Only such an app can
// install its own updates: Squirrel.Mac checks that an update is signed by the same developer.
// Without a certificate the app is signed ad hoc. It runs once the user allows it in System
// Settings, and it announces new versions instead of installing them.

import { existsSync } from 'node:fs';
import { join } from 'node:path';

const ENTITLEMENTS = '../build-resources/entitlements.mac.plist';

/** True when a Developer ID certificate is available for signing. */
export function macSigned(env) {
  return !!(env.CSC_LINK && env.CSC_KEY_PASSWORD);
}

/** electron-builder `mac` options for signing and notarization. */
export function macSigning(env) {
  if (!macSigned(env)) return { identity: '-', hardenedRuntime: false, notarize: false };
  const notarize = !!((env.APPLE_ID && env.APPLE_APP_SPECIFIC_PASSWORD && env.APPLE_TEAM_ID) || (env.APPLE_API_KEY && env.APPLE_API_KEY_ID && env.APPLE_API_ISSUER));
  return { hardenedRuntime: true, notarize, entitlements: ENTITLEMENTS, entitlementsInherit: ENTITLEMENTS };
}

/** Whether a macOS build can download and install updates itself. */
export function macAutoUpdates(env) {
  return macSigned(env);
}

/** Variables electron-builder reads for signing and notarization. */
const SIGNING_ENV = ['CSC_LINK', 'CSC_KEY_PASSWORD', 'CSC_NAME', 'APPLE_ID', 'APPLE_APP_SPECIFIC_PASSWORD', 'APPLE_TEAM_ID', 'APPLE_API_KEY', 'APPLE_API_KEY_ID', 'APPLE_API_ISSUER'];

/**
 * Remove signing variables that are set but empty. GitHub Actions passes a secret that does not
 * exist as an empty string, and electron-builder then takes CSC_LINK="" for a certificate path.
 */
export function dropEmptySigningEnv(env) {
  for (const key of SIGNING_ENV) if (env[key] === '') delete env[key];
}

/** The architectures of the universal Mac app; each has its own tool slice, tools/darwin-<arch>. */
export const MAC_ARCHS = ['x64', 'arm64'];

/** The tools every slice holds (TOOLS in src/paths.ts, which the app reads them by). */
export const MAC_TOOLS = ['ffmpeg/ffmpeg', 'ffmpeg/ffprobe', 'chromium/chrome-headless-shell', 'whisper/whisper-cli'];

/** The first tool missing from a slice in `toolsRoot` (vendor/tools), or null when both slices are whole. */
export function missingMacTool(toolsRoot) {
  for (const arch of MAC_ARCHS) {
    for (const rel of MAC_TOOLS) {
      const file = join(toolsRoot, `darwin-${arch}`, ...rel.split('/'));
      if (!existsSync(file)) return file;
    }
  }
  return null;
}

/**
 * The electron-builder config package.mjs builds with: electron-builder.json, the Electron version,
 * and for a Mac build the signing options. The targets stay those of the config: a universal dmg and zip.
 */
export function builderConfig(base, kind, env, electronVersion) {
  const config = { ...base, electronVersion };
  if (kind === 'mac') config.mac = { ...base.mac, ...macSigning(env) };
  return config;
}
