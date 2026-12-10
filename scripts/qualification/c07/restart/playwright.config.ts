import { fileURLToPath } from 'node:url';
import { defineConfig } from '@playwright/test';
import base from '../../../../apps/web/playwright.config';

// From the repository root, after npm ci and npm run build:libs:
// GHOSTPAY_LOCAL_BUILD_PROFILE=lean npx playwright test --config scripts/qualification/c07/restart/playwright.config.ts
// An existing build of the same signed test fixture can be served via GHOSTPAY_C07_BUILT_FIXTURE.
const webDirectory = fileURLToPath(new URL('../../../../apps/web/', import.meta.url));
const builtFixture = process.env['GHOSTPAY_C07_BUILT_FIXTURE'];
const server = base.webServer;
if (server === undefined || Array.isArray(server)) throw new Error('Expected the Pages browser fixture.');

export default defineConfig({
  testDir: '.',
  testMatch: 'payer-restart.spec.ts',
  workers: 1,
  retries: 0,
  timeout: 90_000,
  expect: { timeout: 10_000 },
  preserveOutput: 'never',
  use: { ...base.use, trace: 'off', screenshot: 'off', video: 'off' },
  webServer: builtFixture === undefined
    ? { ...server, cwd: webDirectory }
    : {
        command: 'python3 -m http.server 4173 --bind 127.0.0.1',
        cwd: builtFixture,
        url: 'http://localhost:4173',
        reuseExistingServer: false,
      },
});
