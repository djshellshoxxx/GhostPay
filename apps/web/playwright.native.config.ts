import { defineConfig, devices } from '@playwright/test';
import base from './playwright.config';

// Supplemental native-engine qualification. Keep the original Chromium configuration and assertions intact.
// Camera fixtures use Chromium fake-capture switches; clipboard fixtures require Chromium permission grants.
// Archived F09 GhostPOS specs (pos-terminal) are excluded per docs/ai/STOP_WORK_20261125.md. Device layout (devices*.spec)
// stays on the existing mobile lane; WebKit device projects here run only the accessibility spec.
// The one CPU-throttling recovery case uses CDP. These remain exercised by the original Chromium gate.
const desktop = base.projects?.find((project) => project.name === 'desktop');
if (desktop === undefined) throw new Error('The original desktop browser project is required.');
const originalIgnore = desktop.testIgnore === undefined ? [] : Array.isArray(desktop.testIgnore) ? desktop.testIgnore : [desktop.testIgnore];
const originalGrepInvert = base.grepInvert === undefined ? [] : Array.isArray(base.grepInvert) ? base.grepInvert : [base.grepInvert];

export default defineConfig({
  ...base,
  outputDir: './test-results/native',
  reporter: [['list'], ['json', { outputFile: 'test-results/native-results.json' }]],
  grepInvert: [
    ...originalGrepInvert,
    /wiping the keys while the master backup KDF runs discards the result: no download/,
  ],
  projects: [
    // WebKit only. Firefox is intentionally absent: its pages crash in CI ("Page crashed", RenderCompositorSWGL and
    // juggler SimpleChannel errors, issue #613). Re-add `firefox` here only after a stable Playwright release is
    // shown to fix that crash (a full Firefox run green on an exact head).
    {
      ...desktop,
      name: 'webkit',
      testIgnore: [...originalIgnore, /pos-terminal\.spec\.ts$/, /qr-camera(?:-multipart)?\.spec\.ts$/, /clipboard-privacy\.spec\.ts$/],
      // Explicitly replace inherited launchOptions so a local Chromium path is never used for another engine.
      use: { browserName: 'webkit' as const, launchOptions: {} },
    },
    {
      name: 'webkit-iphone-se',
      testMatch: [/accessibility\.spec\.ts$/],
      use: { ...devices['iPhone SE'], browserName: 'webkit', launchOptions: {} },
    },
    {
      name: 'webkit-ipad-mini',
      testMatch: [/accessibility\.spec\.ts$/],
      use: { ...devices['iPad Mini'], browserName: 'webkit', launchOptions: {} },
    },
  ],
});
