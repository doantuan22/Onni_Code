/**
 * The version the cockpit shows. Inside the desktop app that is the installed package's version,
 * which the shell puts on `window.__ONNI_DESKTOP__` (`INIT_SCRIPT` in packages/desktop); the engine
 * it runs can be a linked checkout with a number of its own. In a browser it is the engine's.
 */
export function appVersion(engineVersion: string | null | undefined): string | null {
  const shell = (globalThis as { __ONNI_DESKTOP__?: { version?: unknown } }).__ONNI_DESKTOP__
  // The package files need three numeric parts; the product version is `0.1`, not `0.1.0`.
  if (typeof shell?.version === 'string' && shell.version) return shell.version.replace(/^(\d+\.\d+)\.0$/, '$1')
  return engineVersion ?? null
}
