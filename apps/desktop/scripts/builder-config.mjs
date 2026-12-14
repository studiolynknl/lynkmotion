// How the macOS app is signed, decided by the secrets the release workflow passes in.
//
// With an Apple Developer ID certificate (CSC_LINK + CSC_KEY_PASSWORD) the app is signed with
// hardened runtime, and notarized when the Apple ID details are there too. Only such an app can
// install its own updates: Squirrel.Mac checks that an update is signed by the same developer.
// Without a certificate the app is signed ad hoc. It runs once the user allows it in System
// Settings, and it announces new versions instead of installing them.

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
