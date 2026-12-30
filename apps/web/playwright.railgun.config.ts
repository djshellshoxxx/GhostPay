import { existsSync } from 'node:fs';
import { defineConfig, devices } from '@playwright/test';
import { OUT } from './e2e/railgun/setup';

/*
 * The RAILGUN view in the built app, with the real RAILGUN runtime and a local anvil chain (31337, test tokens only):
 *
 *   npm run test:e2e:railgun -w @ghostpay/web
 *
 * The global setup checks what the run needs, makes the builds in their own folders and scans them. Nothing is skipped
 * when something is missing: the run fails and says what. e2e/railgun/README.md has the details.
 */

// Chromium is pre-installed in this environment; never run `playwright install`.
const CANDIDATES = [
  process.env['GHOSTPAY_CHROMIUM'],
  process.env['RG_CHROMIUM'],
  '/opt/pw-browsers/chromium-1194/chrome-linux/chrome',
  '/opt/pw-browsers/chromium',
].filter((p): p is string => typeof p === 'string');
const executablePath = CANDIDATES.find((p) => existsSync(p));

// Recovery words and passphrases are typed and shown in these runs. So there is no trace, no video and no screenshot,
// and Playwright writes no copy of the page next to an error. e2e/railgun/app.ts takes them out of error texts.
process.env['PLAYWRIGHT_NO_COPY_PROMPT'] = '1';

/**
 * A page of a run can reach 127.0.0.1 and localhost only. Another name does not resolve, and the specs also report it. With
 * a proxy the proxy would resolve the name, so Chromium must not use the one of the environment.
 */
const LOOPBACK_ONLY = ['--host-resolver-rules=MAP * ~NOTFOUND , EXCLUDE 127.0.0.1 , EXCLUDE localhost', '--no-proxy-server'];

const LAYOUT = /railgun-layout\.spec\.ts$/;
// Chromium-engine emulation of viewport, touch and user agent only, as in playwright.config.ts. Not WebKit, not a real device.
const device = (name: string, descriptor: string, locale = 'en-US') => {
  const found = devices[descriptor];
  if (found === undefined) throw new Error(`Missing device descriptor: ${descriptor}`);
  return { name, testMatch: LAYOUT, use: { ...found, defaultBrowserType: 'chromium' as const, locale } };
};

export default defineConfig({
  testDir: './e2e',
  testMatch: /railgun[^/]*\.spec\.ts$/,
  outputDir: `${OUT}/output`,
  globalSetup: './e2e/railgun/setup.ts',
  timeout: 300_000,
  expect: { timeout: 20_000 },
  fullyParallel: false,
  workers: 1,
  retries: 0,
  forbidOnly: true,
  reporter: [['list'], ['json', { outputFile: `${OUT}/report.json` }], ...(process.env['GITHUB_ACTIONS'] === 'true' ? [['github'] as const] : [])],
  use: {
    browserName: 'chromium',
    launchOptions: { args: ['--no-sandbox', ...LOOPBACK_ONLY], ...(executablePath === undefined ? {} : { executablePath }) },
    locale: 'en-US',
    serviceWorkers: 'block',
    actionTimeout: 30_000,
    trace: 'off',
    video: 'off',
    screenshot: 'off',
  },
  projects: [
    { name: 'railgun-desktop', use: { viewport: { width: 1280, height: 900 } } },
    device('railgun-pixel-7', 'Pixel 7'),
    device('railgun-iphone-se', 'iPhone SE'),
    device('railgun-ipad-mini', 'iPad Mini'),
    device('railgun-pixel-7-arabic', 'Pixel 7', 'ar'),
  ],
});
