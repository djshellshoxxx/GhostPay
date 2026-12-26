import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { defineConfig } from '@playwright/test';

/*
 * Browser experience qualification of the shipped lean site: every engine and viewport drives the same bytes and the
 * same local chain, both started once by ./fixture.sh. Files here end in `.exp.ts`, so the existing suites (which match
 * `*.spec.ts`) never collect them. Viewports are emulation, not real devices.
 *
 *   bash e2e/experience/fixture.sh up
 *   npx playwright test -c e2e/experience/playwright.config.ts [--project=webkit-phone]
 *   bash e2e/experience/fixture.sh down
 */
const work = process.env['EXPERIENCE_DIR'] ?? join(tmpdir(), 'ghostpay-experience');
const statePath = join(work, 'devnet.json');
if (!existsSync(statePath)) throw new Error('Run e2e/experience/fixture.sh up first.');
const state = JSON.parse(readFileSync(statePath, 'utf8')) as { chainId: number };
if (state.chainId !== 84532) throw new Error('Unexpected devnet state file.');
process.env['GHOSTPAY_DEVNET_STATE'] = statePath;

const chromiumPath = [process.env['GHOSTPAY_CHROMIUM'], '/opt/pw-browsers/chromium'].find((p) => p !== undefined && existsSync(p));
const VIEWPORTS = {
  'reflow-320': { width: 320, height: 640 },
  phone: { width: 390, height: 844 },
  tablet: { width: 768, height: 1024 },
  desktop: { width: 1280, height: 800 },
} as const;

export default defineConfig({
  testDir: '.',
  testMatch: /\.exp\.ts$/,
  outputDir: join(work, 'results'),
  timeout: 180_000,
  expect: { timeout: 15_000 },
  // Every test has its own profile and accounts; blocks only ever get added to the shared chain.
  fullyParallel: true,
  workers: Number(process.env['EXPERIENCE_WORKERS'] ?? '3'),
  retries: 0,
  forbidOnly: true,
  // Set EXPERIENCE_REPORT to keep a machine-readable result per run.
  reporter: [['list'], ...(process.env['EXPERIENCE_REPORT'] === undefined ? [] : [['json', { outputFile: process.env['EXPERIENCE_REPORT'] }] as ['json', { outputFile: string }]])],
  projects: (['chromium', 'firefox', 'webkit'] as const).flatMap((browserName) =>
    (Object.keys(VIEWPORTS) as (keyof typeof VIEWPORTS)[]).map((size) => ({
      name: `${browserName}-${size}`,
      use: {
        browserName,
        viewport: VIEWPORTS[size],
        hasTouch: size !== 'desktop',
        // Firefox has no mobile emulation; the other engines use the mobile viewport rules on the two small sizes.
        ...(browserName !== 'firefox' && (size === 'phone' || size === 'reflow-320') ? { isMobile: true } : {}),
        ...(browserName === 'chromium' && chromiumPath !== undefined ? { launchOptions: { executablePath: chromiumPath, args: ['--no-sandbox'] } } : {}),
      },
    }))),
  use: {
    baseURL: `http://localhost:${process.env['EXPERIENCE_WEB_PORT'] ?? '4185'}/GhostPay/`,
    serviceWorkers: 'block',
    actionTimeout: 20_000,
    screenshot: 'only-on-failure',
  },
});
