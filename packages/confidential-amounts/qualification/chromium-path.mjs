// Chromium executable selection for local qualification runs. Same candidates and "first existing wins" rule as
// browser/run.mjs (GHOSTPAY_CHROMIUM, then the preinstalled /opt/pw-browsers/chromium); P13_CHROMIUM is kept as the
// older, higher-precedence override of this script. With nothing usable, Playwright's own default browser is used.
import { existsSync } from 'node:fs';

/**
 * @param {Record<string, string | undefined>} env
 * @param {(path: string) => boolean} [exists]
 * @returns {{ executablePath?: string }} Options for `chromium.launch`.
 */
export function chromiumLaunchOptions(env, exists = existsSync) {
  const candidates = [env.P13_CHROMIUM, env.GHOSTPAY_CHROMIUM, '/opt/pw-browsers/chromium'];
  const executablePath = candidates.find((p) => typeof p === 'string' && p !== '' && exists(p));
  return executablePath ? { executablePath } : {};
}
