// P12 final dormancy guard, bundle half (review R4-03c). The selective-disclosure package is dormant: no statement id may be
// reachable from the shipped web bundle. The node --test check (scripts/tests/p12-dormancy.test.mjs) skips when apps/web/dist
// is absent, which is the case in the CI rest-0 job. This spec runs in the e2e job, where the Playwright webServer has just
// built apps/web/dist, so a missing or empty dist FAILS here instead of skipping. Node-side only: no page is opened.
//
// Project selection: playwright.config.ts gives the `desktop` project every spec (minus devices/devnet/pages-devnet) and the
// three device projects only DEVICE_SPECS (accessibility + devices*), so this file already runs exactly once, under
// `desktop`. The test.skip below is a guard in case the config later widens a device project's testMatch: the dist
// contents do not depend on the viewport, so repeating the walk per device project would be wasted work.
import { expect, test } from '@playwright/test';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const DIST = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'dist');
const NEEDLE = 'ghostpay.sd.';

function walk(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    const full = path.join(dir, name);
    if (statSync(full).isDirectory()) walk(full, out);
    else out.push(full);
  }
  return out;
}

test.describe('selective-disclosure dormancy (built web bundle)', () => {
  // Playwright requires a destructuring pattern for the first argument; no built-in fixture is needed.
  // eslint-disable-next-line no-empty-pattern
  test('no file in apps/web/dist contains a ghostpay.sd. statement id', ({}, testInfo) => {
    test.skip(testInfo.project.name !== 'desktop', 'bundle contents are viewport independent; check once under the desktop project');
    expect(existsSync(DIST), `${DIST} must exist: the Playwright webServer builds it before tests run`).toBe(true);
    const files = walk(DIST);
    const scripts = files.filter((f) => f.endsWith('.js'));
    expect(scripts.length, 'dist holds built .js files (the scan is not vacuous)').toBeGreaterThan(0);
    const hits = files.filter((f) => readFileSync(f).includes(NEEDLE)).map((f) => path.relative(DIST, f));
    expect(hits, `files containing "${NEEDLE}"`).toEqual([]);
    testInfo.annotations.push({ type: 'dist-scan', description: `${files.length} files, ${scripts.length} .js` });
  });
});
