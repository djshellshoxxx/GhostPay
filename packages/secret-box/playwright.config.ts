import { defineConfig } from '@playwright/test';

// Native-browser qualification for @ghostpay/secret-box: real Chromium, Firefox and WebKit engines.
// An engine that is not installed makes its project FAIL (never skip, never substitute another engine).
// Browsers: `npx playwright install chromium firefox webkit` (optionally with PLAYWRIGHT_BROWSERS_PATH).
const port = Number(process.env['SECRETBOX_BROWSER_PORT'] ?? 4791);

export default defineConfig({
  testDir: './browser',
  testMatch: /.*\.pw\.ts$/,
  outputDir: './node_modules/.secretbox-browser/results',
  timeout: 180_000,
  expect: { timeout: 10_000 },
  fullyParallel: false,
  workers: 1,
  retries: 0,
  forbidOnly: true,
  reporter: [['list']],
  projects: [
    { name: 'chromium', use: { browserName: 'chromium' } },
    { name: 'firefox', use: { browserName: 'firefox' } },
    { name: 'webkit', use: { browserName: 'webkit' } },
  ],
  use: { baseURL: `http://127.0.0.1:${port}` },
  webServer: {
    command: 'node browser/server.mjs',
    url: `http://127.0.0.1:${port}/`,
    reuseExistingServer: false,
    timeout: 30_000,
    env: { SECRETBOX_BROWSER_PORT: String(port) },
  },
});
