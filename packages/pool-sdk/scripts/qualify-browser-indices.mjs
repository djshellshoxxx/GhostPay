// Isolated native-browser qualification. Synthetic keys stay in each context, except an encrypted test backup.
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import { chromium, firefox, webkit } from '@playwright/test';
import { build } from 'vite';

const built = await build({
  configFile: false,
  logLevel: 'error',
  build: {
    write: false,
    target: 'es2022',
    lib: { entry: fileURLToPath(new URL('./browser-index-page.mjs', import.meta.url)), formats: ['es'] },
  },
});
const chunks = (Array.isArray(built) ? built : [built]).flatMap((item) => item.output);
const entry = chunks.find((chunk) => chunk.isEntry);
assert.ok(entry);
const routes = new Map(chunks.map((c) => ['/' + c.fileName, c.code]));
const server = createServer((req, res) => {
  if (req.url === '/') {
    res.writeHead(200, {
      'content-type': 'text/html',
      'content-security-policy': "default-src 'none'; script-src 'self'; connect-src 'none'; base-uri 'none'",
    });
    res.end(`<script type="module" src="/${entry.fileName}"></script>`);
  } else if (routes.has(req.url)) {
    res.writeHead(200, { 'content-type': 'text/javascript' });
    res.end(routes.get(req.url));
  } else {
    res.writeHead(404);
    res.end();
  }
});
server.listen(0, '127.0.0.1');
await once(server, 'listening');
const origin = `http://127.0.0.1:${server.address().port}`;
let browser;
try {
  const engine = process.env.POOL_BROWSER_ENGINE ?? 'chromium';
  assert(Object.hasOwn({ chromium, firefox, webkit }, engine), 'unknown engine');
  browser = await { chromium, firefox, webkit }[engine].launch(
    process.env.POOL_BROWSER_EXECUTABLE ? { executablePath: process.env.POOL_BROWSER_EXECUTABLE } : {},
  );
  const context = await browser.newContext({ serviceWorkers: 'block' });
  const pages = await Promise.all(Array.from({ length: 4 }, () => context.newPage()));
  await Promise.all(pages.map((p) => p.goto(origin)));
  assert.equal(await pages[0].evaluate(() => window.create()), 0);
  await Promise.all(pages.slice(1).map((p) => p.evaluate(() => window.resume())));
  const indices = (
    await Promise.all(
      pages.map((p) =>
        p.evaluate(() => Promise.all(Array.from({ length: 12 }, (_, i) => window.allocate(i % 3 === 0)))),
      ),
    )
  )
    .flat()
    .sort((a, b) => a - b);
  assert.deepEqual(
    indices,
    Array.from({ length: 48 }, (_, i) => i + 1),
  );
  await pages[0].reload();
  assert.equal(await pages[0].evaluate(() => window.resume()), 49);
  assert.equal(await pages[0].evaluate(() => window.allocate(true)), 49);
  assert.equal(await pages[1].evaluate(() => window.resume('after-recovery')), 50);
  await assert.rejects(
    pages[0].evaluate(() => window.allocate(false)),
    /recovery session changed/,
  );
  await pages[1].evaluate(() => window.cancel());
  await assert.rejects(
    pages[1].evaluate(() => window.allocate(false)),
    /abort/i,
  );
  // Keep the actual origin lock in another tab; reload a queued caller before its plan is delivered.
  await pages[2].reload();
  assert.equal(await pages[2].evaluate(() => window.resume()), 50);
  const holder = pages[3];
  const locked = await holder.evaluate(async () => {
    const db = await new Promise((resolve, reject) => {
      const req = indexedDB.open('ghostpay-pool-index-v1', 1);
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
    let key;
    try {
      key = await new Promise((resolve, reject) => {
        const req = db.transaction('reservations').objectStore('reservations').getAllKeys();
        req.onsuccess = () => resolve(req.result[0]);
        req.onerror = () => reject(req.error);
      });
    } finally {
      db.close();
    }
    return new Promise((resolve) => {
      void navigator.locks.request(
        key,
        () =>
          new Promise((release) => {
            window.releaseJournal = release;
            resolve(key);
          }),
      );
    });
  });
  await pages[2].evaluate(() => {
    void window.allocate(false).catch(() => undefined);
  });
  await holder.waitForFunction(
    async (key) => (await navigator.locks.query()).pending.some((l) => l.name === key),
    locked,
  );
  await pages[2].reload();
  await holder.evaluate(() => window.releaseJournal());
  // Encrypted seed restoration in a fresh profile cannot recreate reservations from public chain state.
  const archive = await pages[0].evaluate(() => localStorage.getItem('synthetic-backup'));
  const fresh = await browser.newContext({ serviceWorkers: 'block' });
  const recovery = await fresh.newPage();
  await recovery.goto(origin);
  await assert.rejects(
    recovery.evaluate((backup) => window.resume('after-recovery', backup), archive),
    /journal is unavailable/,
  );
  // A reload with a refused action still sees all prior reservations.
  await pages[2].reload();
  assert.equal(await pages[2].evaluate(() => window.resume()), 50);
  assert.equal(await pages[2].evaluate(() => window.allocate(false)), 50);
  console.log(
    `${engine} ${browser.version()}: four tabs, 51 unique durable deposit/change indices, reload, stale epoch, abort, seed-only restore passed`,
  );
} finally {
  try {
    await browser?.close();
  } finally {
    server.close();
  }
}
