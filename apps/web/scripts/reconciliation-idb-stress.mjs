// Run after npm ci and npm run build:libs. Arguments: browser name, then schedule count.
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium, firefox, webkit } from 'playwright';
import { build } from 'vite';

const [name = 'chromium', count = '50'] = process.argv.slice(2);
const browser = { chromium, firefox, webkit }[name];
const schedules = Number(count);
assert.ok(browser && Number.isSafeInteger(schedules) && schedules >= 1 && schedules <= 1000);

const root = fileURLToPath(new URL('../', import.meta.url));
const entry = join(root, 'virtual-c09-idb-stress.js');
const bundle = await build({
  root, configFile: false, logLevel: 'error',
  plugins: [{
    name: 'c09-storage-fixture',
    resolveId(id) { if (id === entry) return '\0' + entry; },
    load(id) {
      if (id === '\0' + entry) return `export { IdbReconciliationVaultStore as Store } from ${JSON.stringify(join(root, 'src/lib/reconciliationVault.ts'))}`;
    },
  }],
  build: { write: false, lib: { entry, formats: ['es'] }, rollupOptions: { output: { inlineDynamicImports: true } } },
});
const chunk = bundle[0].output.find(item => item.type === 'chunk' && item.isEntry);
assert.ok(chunk);
const server = createServer((req, res) => {
  if (req.url === '/store.js') {
    res.writeHead(200, { 'content-type': 'text/javascript' });
    res.end(chunk.code);
  } else res.end('<!doctype html><title>Local storage fixture</title>');
});
const profile = await mkdtemp(join(tmpdir(), 'c09-idb-'));
let context;
try {
  await new Promise((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve));
  const origin = 'http://127.0.0.1:' + server.address().port;
  let previous = null;
  for (let i = 0; i <= schedules; i++) {
    context = await browser.launchPersistentContext(profile, {
      executablePath: name === 'chromium' ? process.env.GHOSTPAY_CHROMIUM : undefined,
    });
    const pages = [context.pages()[0] ?? await context.newPage(), await context.newPage()];
    await Promise.all(pages.map(async page => {
      await page.goto(origin);
      await page.evaluate(async () => { window.store = new (await import('/store.js')).Store(); });
      assert.equal(await page.evaluate(() => window.store.read('fixture')), previous);
    }));
    if (i < schedules) {
      const candidates = ['left-' + i, 'right-' + i];
      const winners = await Promise.all(pages.map((page, n) =>
        page.evaluate(([before, after]) => window.store.compareAndSwap('fixture', before, after, () => {}), [previous, candidates[n]])));
      assert.equal(winners.filter(Boolean).length, 1);
      previous = candidates[winners.indexOf(true)];
      const aborted = await pages[0].evaluate(async expected => {
        let calls = 0;
        try {
          await window.store.compareAndSwap('fixture', expected, 'uncommitted', () => {
            if (++calls === 3) throw Error('cancel-before-commit');
          });
          return false;
        } catch (error) { return calls === 3 && error.message === 'cancel-before-commit'; }
      }, previous);
      assert.equal(aborted, true);
    }
    await context.close();
    context = undefined;
  }
  console.log(JSON.stringify({ browser: name, schedules, nativeRaces: schedules, abortedWrites: schedules, processRestarts: schedules }));
} finally {
  await context?.close();
  server.close();
  await rm(profile, { recursive: true, force: true });
}
