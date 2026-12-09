import { existsSync } from 'node:fs';
import { defineConfig, devices } from '@playwright/test';
import { prepareManifestFixture } from './e2e/prepare-manifest.mjs';

// GP-C10 browser QA matrix: Chromium / Firefox / WebKit x full|lean (GHOSTPAY_LOCAL_BUILD_PROFILE).
// Uses the pre-installed browsers under PLAYWRIGHT_BROWSERS_PATH; never runs `playwright install`.
const fixture = prepareManifestFixture();
const profile = process.env['GHOSTPAY_LOCAL_BUILD_PROFILE'] ?? 'full';
if (profile !== 'full' && profile !== 'lean') throw new Error('Unknown Playwright build profile.');
const PW = process.env['PLAYWRIGHT_BROWSERS_PATH'] ?? '/opt/ms-playwright';
// The pre-installed browser revisions can differ from the pinned Playwright's default; point at them explicitly.
const exe = (env: string, rel: string): { executablePath: string } | Record<string, never> => {
  const p = process.env[env] ?? `${PW}/${rel}`;
  return existsSync(p) ? { executablePath: p } : {};
};
const port = Number(process.env['C10_QA_PORT'] ?? 4173);

export default defineConfig({
  testDir: './e2e',
  testMatch: [/receipt-qa-matrix\.spec\.ts$/, /receipt-lean\.spec\.ts$/],
  timeout: 120_000,
  expect: { timeout: 15_000 },
  fullyParallel: false,
  workers: 1,
  reporter: [['list']],
  projects: [
    { name: 'chromium', use: { ...devices['Desktop Chrome'], launchOptions: { ...exe('C10_CHROMIUM', 'chromium-1255/chrome-linux64/chrome'), args: ['--no-sandbox'] } } },
    { name: 'firefox', use: { ...devices['Desktop Firefox'], launchOptions: { ...exe('C10_FIREFOX', 'firefox-1572/firefox/firefox') } } },
    { name: 'webkit', use: { ...devices['Desktop Safari'], launchOptions: { ...exe('C10_WEBKIT', 'webkit-2388/pw_run.sh') } } },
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
