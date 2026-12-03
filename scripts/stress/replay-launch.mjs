import { existsSync } from 'node:fs';

const CHROMIUM_FALLBACKS = [
  '/opt/pw-browsers/chromium-1194/chrome-linux/chrome',
  '/opt/pw-browsers/chromium',
];

/** The base desktop configuration selects Chromium. Other engines must resolve their own browser. */
export function replayLaunchOptions(browserName, baseOptions, executablePath) {
  if (browserName !== 'chromium') return executablePath ? { executablePath } : {};
  if (!executablePath) return baseOptions ?? {};
  return {
    ...baseOptions,
    executablePath,
    args: [...new Set([...(baseOptions?.args ?? []), '--no-sandbox', '--disable-gpu'])],
  };
}

/** Shared by the replay configuration and its diagnostic runner; neither inherits an executable from baseOptions. */
export function resolveReplayLaunch(browserName, {
  env = process.env,
  exists = existsSync,
  managedExecutablePath,
  baseOptions,
} = {}) {
  if (!['chromium', 'firefox', 'webkit'].includes(browserName)) throw new Error('Unsupported replay browser.');
  const configured = env[`GHOSTPAY_${browserName.toUpperCase()}`] || undefined;
  const fallback = !configured && browserName === 'chromium' ? CHROMIUM_FALLBACKS.find(exists) : undefined;
  const executablePath = configured ?? fallback ?? managedExecutablePath;
  if (typeof executablePath !== 'string' || !executablePath) throw new Error('Replay browser executable is unavailable.');
  const source = configured ? 'configured' : fallback ? 'desktop-fallback' : 'managed';
  const chromiumOptions = { ...baseOptions };
  delete chromiumOptions.executablePath;
  const launchOptions = configured
    ? replayLaunchOptions(browserName, chromiumOptions, executablePath)
    : browserName === 'chromium'
      ? {
        ...chromiumOptions,
        ...(fallback && !chromiumOptions.args ? { args: ['--no-sandbox'] } : {}),
        executablePath,
      }
      : { executablePath };
  return { executablePath, launchOptions, source };
}
