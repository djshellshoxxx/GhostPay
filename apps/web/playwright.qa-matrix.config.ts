import { defineConfig, devices } from '@playwright/test';
import { prepareManifestFixture } from './e2e/prepare-manifest.mjs';

// GP-C10 browser QA matrix: Chromium / Firefox / WebKit x full|lean (GHOSTPAY_LOCAL_BUILD_PROFILE).
// Uses the pre-installed browsers under PLAYWRIGHT_BROWSERS_PATH; never runs `playwright install`.
const fixture = prepareManifestFixture();
const profile = process.env['GHOSTPAY_LOCAL_BUILD_PROFILE'] ?? 'full';
if (profile !== 'full' && profile !== 'lean') throw new Error('Unknown Playwright build profile.');
const port = Number(process.env['C10_QA_PORT'] ?? 4180);

export default defineConfig({
  testDir: './e2e',
  testMatch: [/receipt-qa-matrix\.spec\.ts$/, /receipt-lean\.spec\.ts$/],
  timeout: 120_000,
  expect: { timeout: 15_000 },
  fullyParallel: false,
  workers: 1,
  reporter: [['list']],
  projects: [
    { name: 'chromium', use: { ...devices['Desktop Chrome'], launchOptions: { args: ['--no-sandbox'] } } },
    { name: 'firefox', use: { ...devices['Desktop Firefox'], launchOptions: {} } },
    { name: 'webkit', use: { ...devices['Desktop Safari'], launchOptions: {} } },
  ],
  use: { baseURL: `http://localhost:${port}`, serviceWorkers: 'block' },
  webServer: {
    command: `npm run build && npm run preview -- --port ${port} --strictPort --host localhost`,
    url: `http://localhost:${port}/`,
    reuseExistingServer: false,
    timeout: 300_000,
    env: {
      GHOSTPAY_RELEASE_PUBKEYS: fixture.publicKey,
      GHOSTPAY_DEPLOYMENTS_DIR: fixture.directory,
      GHOSTPAY_LOCAL_BUILD_PROFILE: profile,
    },
  },
});
