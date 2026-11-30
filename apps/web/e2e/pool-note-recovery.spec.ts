import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { extname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, test, type BrowserContext } from '@playwright/test';
import { build } from 'vite';
import type {} from './fixtures/pool-note-recovery/main';

const fixture = fileURLToPath(new URL('./fixtures/pool-note-recovery', import.meta.url));

// Fixed public synthetic v1 vectors independently generated with Node crypto using
// the historical format in store.ts at 0934ea094cb1db90293b74d2d1e9d9324e09a883:
// scrypt N=32768,r=8,p=1; HKDF-SHA256; AES-256-GCM with ghostpay/pool-notes/v1 AAD;
// Buffer standard base64; seed bytes 0..31, salt 0x07, seed IV 0x08, note IV 0x09.
// Never regenerate from the implementation under test.
const legacyArchive = {
  seed: '{"v":1,"logN":15,"salt":"BwcHBwcHBwcHBwcHBwcHBw==","iv":"CAgICAgICAgICAgI","ct":"/6WUph8TDCcoSkRuA7wC9BnDdLDFKOJNVBZyyOHP+GvuJoY1Z92KYGqZVTF7OoJV"}',
  notes: '{"v":1,"iv":"CQkJCQkJCQkJCQkJ","ct":"sR+AbHNnc0L5UhbrMhSJcqUb0Q00Rq/NopKD3rpSu9qG6GlXVf5OQSnd4PJQETOM+Ig1GMyns1WpN/shgM2aMUW4rniIflJqAKr4QeTjx+kyXMp7YhfOZ/Noaux7kIJEj3HYo6ozTiuPz2OsObuNRGMLZ5YCD1B++bkw9zksFgKoT9KlF5lgbpJMquNobgAnHnKR4trX3Kbefpt7rv8LnSvx3Lrdb9Oa"}',
};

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
    // Do not reuse either context from the live export/import case.
    await second.close();
    second = await browser.newContext({ serviceWorkers: 'block' });
    const legacyTarget = await newPage(second);
    const legacy = await legacyTarget.evaluate((encrypted) => window.__poolNoteRecovery.recoverLegacyArchive(encrypted), legacyArchive);
    expect(legacy).toEqual({ fresh: true, bufferAbsent: true, seedMatches: true, recordMatches: true,
      wrongPassphrase: true, badSeedArchive: true, badNoteArchive: true });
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
