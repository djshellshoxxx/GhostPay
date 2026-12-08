// Multi-browser executable resolution for P13 TFHE qualification.
// Strictly preserves engine boundaries: never substitutes Chromium when Firefox, WebKit, or Tor Browser is requested.
import { accessSync, constants, existsSync, readdirSync, statSync } from 'node:fs';
import { basename, join } from 'node:path';

export const SUPPORTED_BROWSERS = Object.freeze(['chromium', 'firefox', 'webkit', 'tor-browser']);

function defaultIsExecutableFile(p) {
  try {
    const st = statSync(p);
    if (!st.isFile()) return false;
    accessSync(p, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

const DISALLOWED_TOR_SUBSTITUTE_RE = /(?:^|[-_.])(chrom(?:e|ium)|msedge|brave)(?:$|[-_.])/i;

function defaultListDirs(base) {
  try {
    return readdirSync(base, { withFileTypes: true })
      .filter((d) => d.isDirectory())
      .map((d) => d.name)
      .sort()
      .reverse();
  } catch {
    return [];
  }
}

function discoverMsPlaywright(prefix, relBinary, { exists, listDirs }) {
  const roots = ['/opt/ms-playwright', '/opt/pw-browsers'];
  const matches = [];
  for (const root of roots) {
    for (const dir of listDirs(root)) {
      if (dir.startsWith(prefix)) {
        const candidate = join(root, dir, relBinary);
        if (exists(candidate)) matches.push(candidate);
      }
    }
  }
  return matches;
}

export function resolveBrowserLaunch(kind, env = process.env, fsHelpers = {}) {
  if (!SUPPORTED_BROWSERS.includes(kind)) {
    throw new Error(`unsupported browser kind: ${String(kind)}`);
  }
  const hasCustomExists = typeof fsHelpers.exists === 'function';
  const exists = fsHelpers.isExecutableFile ?? (hasCustomExists ? fsHelpers.exists : defaultIsExecutableFile);
  const listDirs = fsHelpers.listDirs ?? defaultListDirs;

  if (kind === 'tor-browser') {
    const torBin = env.P13_TOR_BROWSER;
    if (
      typeof torBin === 'string' &&
      torBin.trim() !== '' &&
      !DISALLOWED_TOR_SUBSTITUTE_RE.test(basename(torBin)) &&
      exists(torBin)
    ) {
      return {
        kind: 'tor-browser',
        playwrightEngine: 'firefox',
        available: true,
        executablePath: torBin,
        launchArgs: [],
        reason: null,
      };
    }
    return {
      kind: 'tor-browser',
      playwrightEngine: null,
      available: false,
      executablePath: null,
      launchArgs: [],
      reason: 'Tor Browser binary not configured or missing (P13_TOR_BROWSER); Chromium is never substituted.',
    };
  }

  if (kind === 'chromium') {
    const candidates = [
      env.P13_CHROMIUM,
      env.GHOSTPAY_CHROMIUM,
      ...discoverMsPlaywright('chromium-', 'chrome-linux64/chrome', { exists, listDirs }),
      ...discoverMsPlaywright('chromium-', 'chrome-linux/chrome', { exists, listDirs }),
      '/opt/pw-browsers/chromium',
      '/usr/bin/google-chrome',
      '/usr/bin/chromium',
      '/usr/bin/chromium-browser',
    ];
    const executablePath = candidates.find((p) => typeof p === 'string' && p !== '' && exists(p)) ?? null;
    const launchArgs = process.platform === 'linux' ? ['--no-sandbox'] : [];
    return {
      kind: 'chromium',
      playwrightEngine: 'chromium',
      available: executablePath !== null,
      executablePath,
      launchArgs,
      reason: executablePath ? null : 'no explicit Chromium binary found; will try Playwright default if installed',
    };
  }

  if (kind === 'firefox') {
    const candidates = [
      env.P13_FIREFOX,
      ...discoverMsPlaywright('firefox-', 'firefox/firefox', { exists, listDirs }),
      '/usr/bin/firefox',
    ];
    const executablePath = candidates.find((p) => typeof p === 'string' && p !== '' && exists(p)) ?? null;
    return {
      kind: 'firefox',
      playwrightEngine: 'firefox',
      available: executablePath !== null,
      executablePath,
      launchArgs: [],
      reason: executablePath ? null : 'no explicit Firefox binary found; will try Playwright default if installed',
    };
  }

  // webkit
  const candidates = [
    env.P13_WEBKIT,
    ...discoverMsPlaywright('webkit-', 'pw_run.sh', { exists, listDirs }),
  ];
  const executablePath = candidates.find((p) => typeof p === 'string' && p !== '' && exists(p)) ?? null;
  return {
    kind: 'webkit',
    playwrightEngine: 'webkit',
    available: executablePath !== null,
    executablePath,
    launchArgs: [],
    reason: executablePath ? null : 'no explicit WebKit binary found; will try Playwright default if installed',
  };
}
