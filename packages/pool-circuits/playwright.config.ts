import { defineConfig } from '@playwright/test';

/**
 * Isolated shielded-pool browser e2e (worker transport/refusal and encrypted note recovery).
 * Each spec bundles its own fixture with Vite into a temporary directory and serves it locally; there is no
 * application webServer, so the shipped app and Pages build never depend on dormant pool code.
 * Run from pool-browser-qualification.yml, only when pool paths change.
 */
const engine = process.env['POOL_BROWSER_ENGINE'] ?? 'chromium';
// An explicit engine must never silently fall back to Chromium.
if (engine !== 'chromium' && engine !== 'firefox' && engine !== 'webkit') throw new Error('Unsupported POOL_BROWSER_ENGINE');

export default defineConfig({
  testDir: './e2e',
  testMatch: /pool-.*\.spec\.ts$/,
  workers: 1,
  forbidOnly: true,
  reporter: [['list']],
  use: { browserName: engine, serviceWorkers: 'block', trace: 'off' },
});
