import { existsSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import { defineConfig } from '@playwright/test';

/* Started by ./run.sh, which prepares the chain state and serves the site. See its header. */

const work = process.env['RECOVERY_MATRIX_WORK'];
const run = process.env['RECOVERY_MATRIX_RUN'];
const port = Number(process.env['RECOVERY_MATRIX_WEB_PORT'] ?? '4176');
if (work === undefined || run === undefined || !isAbsolute(work) || !isAbsolute(run)) throw new Error('Run bash apps/web/e2e/recovery-matrix/run.sh.');
if (!Number.isSafeInteger(port) || port < 1024 || port > 65535) throw new Error('Invalid RECOVERY_MATRIX_WEB_PORT.');
const workers = Number(process.env['RECOVERY_MATRIX_WORKERS'] ?? '3');
if (!Number.isSafeInteger(workers) || workers < 1 || workers > 16) throw new Error('Invalid RECOVERY_MATRIX_WORKERS.');

// Chromium is pre-installed in this environment; never run `playwright install`.
const executablePath = [process.env['GHOSTPAY_CHROMIUM'], '/opt/pw-browsers/chromium-1194/chrome-linux/chrome', '/opt/pw-browsers/chromium']
  .filter((p): p is string => typeof p === 'string').find((p) => existsSync(p));

export default defineConfig({
  testDir: '.',
  testMatch: /\.matrix\.ts$/,
  outputDir: join(run, 'artifacts'),
  timeout: 240_000,
  expect: { timeout: 15_000 },
  // Every case owns its anvil process and browser profiles, so cases share nothing but read-only files.
  fullyParallel: true,
  workers,
  retries: 0,
  forbidOnly: true,
  reporter: [['list'], ['json', { outputFile: join(run, 'results.json') }]],
  use: {
    baseURL: `http://localhost:${String(port)}/GhostPay/`,
    ...(executablePath === undefined ? {} : { launchOptions: { executablePath, args: ['--no-sandbox'] } }),
    serviceWorkers: 'block',
    actionTimeout: 30_000,
  },
});
