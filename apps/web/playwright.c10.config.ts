import { defineConfig, devices } from '@playwright/test';
import base from './playwright.config';

// Reuse the real app build, ephemeral manifest and existing positive receipt journey.
// Each desktop project names its actual engine. Mobile is Chromium viewport emulation only.
const chromiumPath = process.env['GHOSTPAY_CHROMIUM'];
const chromiumLaunch = chromiumPath === undefined ? {} : { launchOptions: { executablePath: chromiumPath, args: ['--no-sandbox'] } };

export default defineConfig({
  ...base,
  testMatch: [/receipt-c10\.spec\.ts$/, /receipt-lean\.spec\.ts$/, /flows\.spec\.ts$/],
  grep: /C10:|receipt creation |scans in a real Web Worker under the CSP/,
  use: { baseURL: 'http://localhost:4173', serviceWorkers: 'block' },
  projects: [
    { name: 'c10-chromium', use: { browserName: 'chromium', ...chromiumLaunch } },
    { name: 'c10-firefox', use: { browserName: 'firefox' } },
    { name: 'c10-webkit', use: { browserName: 'webkit' } },
    { name: 'c10-mobile-chromium', use: { ...devices['Pixel 7'], browserName: 'chromium', ...chromiumLaunch } },
  ],
});
