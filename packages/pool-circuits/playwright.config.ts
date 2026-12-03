import { defineConfig } from '@playwright/test';

/**
 * Isolated shielded-pool browser e2e (worker transport/refusal and encrypted note recovery).
 * Each spec bundles its own fixture with Vite into a temporary directory and serves it locally; there is no
 * application webServer, so the shipped app and Pages build never depend on dormant pool code.
 * Run from pool-browser-qualification.yml, not per pull request.
 */
export default defineConfig({
  testDir: './e2e',
  testMatch: /pool-.*\.spec\.ts$/,
  workers: 1,
  forbidOnly: true,
  reporter: [['list']],
  use: { serviceWorkers: 'block', trace: 'off' },
});
