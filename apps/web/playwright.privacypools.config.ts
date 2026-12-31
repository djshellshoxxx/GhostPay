/**
 * Browser qualification of the local-only Privacy Pools V1 build (`dist-privacypools/`), never the dev server. Separate
 * from the normal end-to-end suite: it needs that build, anvil and the upstream contracts.
 *   npm run build:privacy-pools -w @ghostpay/web
 *   PP_CONTRACTS_OUT=<forge out> ANVIL_BIN=<anvil> npm run test:e2e:privacy-pools -w @ghostpay/web -- --trace off
 */
import { existsSync } from 'node:fs';
import { defineConfig, devices } from '@playwright/test';

// Locally only Chromium is pre-installed; CI installs the Playwright builds and finds none of these.
const executablePath = [process.env['GHOSTPAY_CHROMIUM'], '/opt/pw-browsers/chromium-1194/chrome-linux/chrome', '/opt/pw-browsers/chromium']
  .find((p): p is string => p !== undefined && existsSync(p));

function project(name: string, device: string, browserName: 'chromium' | 'firefox' | 'webkit') {
  const descriptor = devices[device];
  if (descriptor === undefined) throw new Error(`Missing device descriptor: ${device}`);
  const launchOptions = browserName === 'chromium' && executablePath !== undefined ? { executablePath, args: ['--no-sandbox'] } : {};
  return { name, use: { ...descriptor, browserName, defaultBrowserType: browserName, launchOptions } };
}

export default defineConfig({
  testDir: './e2e-privacypools',
  outputDir: './test-results/privacy-pools',
  // Each test starts its own chain, and the proofs are slow on small machines.
  timeout: 600_000,
  expect: { timeout: 30_000 },
  fullyParallel: false,
  workers: 1,
  forbidOnly: process.env['CI'] !== undefined,
  reporter: process.env['GITHUB_ACTIONS'] === 'true' ? [['list'], ['github']] : [['list']],
  // The phone projects are viewport, touch and user-agent emulation on a desktop engine, not real devices.
  projects: [
    project('desktop-chromium', 'Desktop Chrome', 'chromium'),
    project('pixel-7-chromium', 'Pixel 7', 'chromium'),
    project('iphone-chromium', 'iPhone 14', 'chromium'),
    project('desktop-firefox', 'Desktop Firefox', 'firefox'),
    project('desktop-webkit', 'Desktop Safari', 'webkit'),
    project('iphone-webkit', 'iPhone 14', 'webkit'),
  ],
  // Recordings and traces would hold the test vault and calldata; none are made.
  use: { serviceWorkers: 'block', trace: 'off', video: 'off', screenshot: 'off' },
});
