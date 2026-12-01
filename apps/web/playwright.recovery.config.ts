import { defineConfig } from '@playwright/test';
import baseConfig from './playwright.config';

const profile = process.env['GHOSTPAY_LOCAL_BUILD_PROFILE'];
if (profile !== undefined && profile !== 'lean') {
  throw new Error('Recovery qualification requires GHOSTPAY_LOCAL_BUILD_PROFILE=lean.');
}

const { webServer } = baseConfig;
if (!webServer || Array.isArray(webServer)) {
  throw new Error('Recovery qualification requires the local Playwright preview server.');
}
const { launchOptions = {}, ...sharedUse } = baseConfig.use ?? {};

export default defineConfig({
  ...baseConfig,
  testMatch: [
    /(?:^|[/\\])independent-keystore-recovery\.spec\.ts$/,
    /(?:^|[/\\])stealth-archive-recovery\.spec\.ts$/,
  ],
  outputDir: '../../.integration-fixtures/recovery-test-results',
  workers: 1,
  retries: 0,
  forbidOnly: true,
  use: {
    ...sharedUse,
    screenshot: 'off',
    trace: 'off',
    video: 'off',
  },
  projects: [
    { name: 'desktop-chromium', use: { browserName: 'chromium', launchOptions } },
    { name: 'desktop-firefox', use: { browserName: 'firefox' } },
    { name: 'desktop-webkit', use: { browserName: 'webkit' } },
  ],
  webServer: {
    ...webServer,
    env: { ...webServer.env, GHOSTPAY_LOCAL_BUILD_PROFILE: 'lean' },
  },
});
