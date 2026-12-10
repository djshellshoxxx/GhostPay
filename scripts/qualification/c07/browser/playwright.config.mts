import { fileURLToPath } from 'node:url';
import { defineConfig, type BrowserName } from '@playwright/test';
import base from '../../../../apps/web/playwright.config';
import { browsers, viewports } from './contract.mjs';

const webDir = fileURLToPath(new URL('../../../../apps/web/', import.meta.url));
const proxy = { server: 'http://127.0.0.1:9', bypass: 'localhost,127.0.0.1,::1' };

export default defineConfig({
  testDir: webDir + 'e2e',
  testMatch: 'c07-durable-attempts.spec.ts',
  workers: 1,
  retries: 0,
  forbidOnly: true,
  timeout: base.timeout,
  expect: base.expect,
  use: { baseURL: base.use?.baseURL, serviceWorkers: 'block', trace: 'off' },
  reporter: [['list'], [fileURLToPath(new URL('./reporter.mjs', import.meta.url))]],
  projects: browsers.flatMap((browserName: BrowserName) =>
    Object.entries(viewports).map(([size, viewport]) => ({
      name: `${browserName}-${size}`,
      use: {
        browserName,
        viewport,
        launchOptions: {
          executablePath: process.env[`GHOSTPAY_${browserName.toUpperCase()}`],
          proxy,
          ...(browserName === 'firefox' ? { firefoxUserPrefs: {
            'dom.ipc.processPrelaunch.enabled': false,
            'dom.ipc.processCount': 1,
            'dom.ipc.processCount.webIsolated': 1,
          } } : {}),
        },
      },
    }))),
  webServer: { ...base.webServer, cwd: webDir, reuseExistingServer: false },
});
