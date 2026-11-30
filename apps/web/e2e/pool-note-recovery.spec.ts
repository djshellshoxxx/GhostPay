import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { extname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, test, type BrowserContext } from '@playwright/test';
import { build } from 'vite';
import type {} from './fixtures/pool-note-recovery/main';

const fixture = fileURLToPath(new URL('./fixtures/pool-note-recovery', import.meta.url));

test('recovers encrypted shielded notes in a fresh browser profile without Node globals', async ({ browser }) => {
  test.setTimeout(180_000);
  const out = mkdtempSync(join(tmpdir(), 'ghostpay-pool-recovery-'));
  let server: Server | undefined;
  let first: BrowserContext | undefined;
  let second: BrowserContext | undefined;
  const violations: string[] = [];
  try {
    await build({ configFile: false, root: fixture, publicDir: false, base: './', logLevel: 'warn',
      build: { outDir: out, emptyOutDir: true, target: 'es2022', sourcemap: false, assetsInlineLimit: 0 } });
    const assets = new Map<string, Uint8Array>();
    function collect(dir: string, prefix = ''): void {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const path = `${prefix}/${entry.name}`;
        if (entry.isDirectory()) collect(join(dir, entry.name), path);
        else if (entry.isFile()) assets.set(path, readFileSync(join(dir, entry.name)));
        else throw new Error('Unexpected fixture asset');
      }
    }
    collect(out);
    expect(assets.has('/index.html')).toBe(true);
    const active = createServer((req, res) => {
      const path = req.url === '/' ? '/index.html' : req.url ?? '';
      const asset = assets.get(path);
      if (req.method !== 'GET' || asset === undefined) {
        violations.push('unexpected request');
        res.writeHead(404); res.end(); return;
      }
      res.writeHead(200, { 'content-type': extname(path) === '.html' ? 'text/html' : 'text/javascript',
        'cache-control': 'no-store', 'referrer-policy': 'no-referrer',
        'content-security-policy': "default-src 'none'; script-src 'self'; connect-src 'none'; base-uri 'none'; object-src 'none'" });
      res.end(asset);
    });
    server = active;
    await new Promise<void>((resolve, reject) => { active.once('error', reject); active.listen(0, '127.0.0.1', resolve); });
    const address = active.address();
    if (address === null || typeof address === 'string') throw new Error('Missing fixture port');
    const origin = `http://127.0.0.1:${String(address.port)}`;
    async function newPage(context: BrowserContext) {
      await context.route('**/*', async (route) => {
        if (new URL(route.request().url()).origin !== origin) {
          violations.push('external request'); await route.abort();
        } else await route.continue();
      });
      const page = await context.newPage();
      page.on('pageerror', () => { violations.push('page error'); });
      page.on('console', (message) => {
        if (message.type() === 'error' && /content security policy/i.test(message.text())) violations.push('CSP violation');
      });
      await page.goto(origin);
      await page.waitForFunction(() => typeof window.__poolNoteRecovery?.exportArchive === 'function');
      return page;
    }
    first = await browser.newContext({ serviceWorkers: 'block' });
    const source = await newPage(first);
    expect(await source.evaluate(() => typeof globalThis.Buffer)).toBe('undefined');
    const archive = await source.evaluate(() => window.__poolNoteRecovery.exportArchive());
    expect(await source.evaluate(() => localStorage.getItem('recovery-profile-canary'))).toBe('first-context');
    await first.close();
    first = undefined;
    second = await browser.newContext({ serviceWorkers: 'block' });
    const target = await newPage(second);
    const result = await target.evaluate((encrypted) => window.__poolNoteRecovery.recoverArchive(encrypted), archive);
    expect(result).toEqual({ fresh: true, bufferAbsent: true, wrongPassphrase: true, badSeedArchive: true,
      wrongSeed: true, badNoteArchive: true, recordMatches: true, commitmentMatches: true });
    expect(violations).toEqual([]);
  } finally {
    try { await first?.close(); }
    finally {
      try { await second?.close(); }
      finally {
        try { if (server?.listening) { const active = server; active.closeAllConnections(); await new Promise<void>((resolve, reject) => active.close((error) => error === undefined ? resolve() : reject(error))); } }
        finally { rmSync(out, { recursive: true, force: true }); }
      }
    }
  }
});
