// Browser benchmark: bundle suite with rolldown (ships with vite 8; no esbuild installed), run in headless Chromium.
// Usage: node packages/selective-disclosure/bench/browser.mjs
import { createRequire } from 'node:module';
import { mkdirSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { rolldown } from 'rolldown';
import { toMarkdown } from './suite.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const require = createRequire(import.meta.url);
const { chromium } = require('playwright');
const out = join(here, '.out');
rmSync(out, { recursive: true, force: true });
mkdirSync(out, { recursive: true });
writeFileSync(
  join(here, '.out', 'entry.mjs'),
  `import { runSuite } from '../suite.mjs';
const heap = () => (performance.memory ? performance.memory.usedJSHeapSize : null);
window.__run = () => runSuite({ warmup: 20, n: 200, heap });\n`,
);
const bundle = await rolldown({ input: join(out, 'entry.mjs'), platform: 'browser' });
await bundle.write({ file: join(out, 'bundle.js'), format: 'iife', name: 'GP' });
await bundle.close();
writeFileSync(join(out, 'index.html'), '<!doctype html><meta charset="utf-8"><script src="bundle.js"></script>');

// Default playwright headless-shell build may be absent; CHROMIUM_PATH (or the first found full chrome) is used instead.
import { existsSync } from 'node:fs';
const candidates = [process.env.CHROMIUM_PATH, '/opt/pw-browsers/chromium-1243/chrome-linux64/chrome'].filter(Boolean);
const executablePath = candidates.find((c) => existsSync(c));
const browser = await chromium.launch({
  ...(executablePath ? { executablePath } : {}),
  args: ['--enable-precise-memory-info', '--no-sandbox'],
});
try {
  const page = await browser.newPage();
  page.on('pageerror', (e) => console.error('pageerror', e));
  await page.goto(`file://${join(out, 'index.html')}`);
  const res = await page.evaluate(() => window.__run());
  const meta = await page.evaluate(() => ({
    runtime: 'chromium',
    userAgent: navigator.userAgent,
    hardwareConcurrency: navigator.hardwareConcurrency,
  }));
  meta.chromiumVersion = browser.version();
  console.log(JSON.stringify({ meta, ...res }, null, 2));
  console.log(`\n${toMarkdown(res.rows)}`);
} finally {
  await browser.close();
}
