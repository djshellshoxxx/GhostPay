import base from '../../apps/web/playwright.config';
import { chromium, firefox, webkit } from '@playwright/test';
import { resolve } from 'node:path';
import { resolveReplayLaunch } from './replay-launch.mjs';
import { parseWorkerCount } from './replay-args.mjs';
import { fileURLToPath } from 'node:url';

const root = resolve(fileURLToPath(new URL('../..', import.meta.url)));
const web = resolve(root, 'apps/web');
// An empty variable is unset; resolving '' would use the current directory.
const resultsDir = resolve(process.env.GHOSTPAY_RESULTS_DIR || 'stress-results');
const reporter = fileURLToPath(new URL('./reporter.mjs', import.meta.url));
const browserNames = ['chromium', 'firefox', 'webkit'] as const;
const baseUse = base.use ?? {};
const desktop = base.projects?.find((project) => project.name === 'desktop');
const browsers = { chromium, firefox, webkit };

function engine(browserName: (typeof browserNames)[number]) {
  // Select the managed executable explicitly. An implicit headless Chromium launch can instead use headless-shell.
  const selection = resolveReplayLaunch(browserName, {
    managedExecutablePath: browsers[browserName].executablePath(),
    baseOptions: baseUse.launchOptions,
  });
  return {
    ...desktop,
    name: browserName,
    use: {
      ...baseUse,
      ...(desktop?.use ?? {}),
      browserName,
      launchOptions: selection.launchOptions,
    },
  };
}

const replayBuilt = process.env.GHOSTPAY_REPLAY_BUILT === '1';

export default {
  ...base,
  testDir: resolve(web, 'e2e'),
  outputDir: resolve(resultsDir, 'details'),
  reporter: [['list'], [reporter, { resultsDir }]],
  retries: 0,
  // Throws on NaN, zero, negative, fractional or huge values instead of passing them to the worker pool.
  workers: parseWorkerCount(process.env.GHOSTPAY_STRESS_WORKERS),
  projects: browserNames.map(engine),
  webServer: {
    ...base.webServer,
    cwd: web,
    ...(replayBuilt
      ? { command: 'npm run preview -- --configLoader runner --port 4173 --strictPort --host localhost' }
      : {}),
    env: {
      ...(base.webServer?.env ?? {}),
      GHOSTPAY_LOCAL_BUILD_PROFILE: 'lean',
      GHOSTPAY_PAGES_DEV: '1',
    },
  },
};
