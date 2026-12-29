import { defineConfig, devices } from '@playwright/test';
import base from './playwright.config';

// Supplemental native-engine qualification. Keep the original Chromium configuration and assertions intact.
// Camera fixtures use Chromium fake-capture switches; clipboard fixtures require Chromium permission grants.
// Archived F09 GhostPOS specs (pos-terminal) are excluded per docs/ai/STOP_WORK_20261125.md. Device layout (devices*.spec)
// stays on the existing mobile lane; WebKit device projects here run only the accessibility spec.
// The idle-freeze fixture requires Chromium's tab lifecycle protocol. Chromium still exercises every original case.
const desktop = base.projects?.find((project) => project.name === 'desktop');
if (desktop === undefined) throw new Error('The original desktop browser project is required.');
const originalIgnore = desktop.testIgnore === undefined ? [] : Array.isArray(desktop.testIgnore) ? desktop.testIgnore : [desktop.testIgnore];

// These cases can only run in Chromium: page.pdf() exists nowhere else, and the 200% zoom case launches its own
// Chromium with an extension whatever the project is. A project's grepInvert replaces the inherited one, so keep it.
const baseInvert = base.grepInvert === undefined ? [] : [base.grepInvert].flat();
const chromiumOnly = [/printing the second signed receipt shows only its transaction/, /a long selected bill can continue onto a second printed page/, /native 200% browser zoom reflows supported pages/];

const engine = (browserName: 'firefox' | 'webkit') => ({
  ...desktop,
  name: browserName,
  testIgnore: [...originalIgnore, /pos-terminal\.spec\.ts$/, /qr-camera(?:-multipart)?\.spec\.ts$/, /clipboard-privacy\.spec\.ts$/, /idle-freeze\.spec\.ts$/],
  grepInvert: [...baseInvert, ...chromiumOnly],
  // Explicitly replace inherited launchOptions so a local Chromium path is never used for another engine.
  use: { browserName, launchOptions: {} },
});

export default defineConfig({
  ...base,
  outputDir: './test-results/native',
  reporter: [['list'], ['json', { outputFile: 'test-results/native-results.json' }]],
  projects: [
    // Firefox was out because its pages crashed (#613). That was seen with Playwright 1.65.1; repeated full runs of the
    // lean profile on the pinned 1.64.1 (Firefox 157) had no crash. The full profile was not run. Run this project again,
    // whole, before any Playwright bump.
    engine('firefox'),
    engine('webkit'),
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
