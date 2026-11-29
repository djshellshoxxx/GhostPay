import { createHash } from 'node:crypto';
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { extname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, test, type Page } from '@playwright/test';
import { build } from 'vite';
import type { ProveRequest } from '@ghostpay/pool-prover';
import type { SmokeResult } from './fixtures/pool-prover-worker/main';

/**
 * A real Chromium module Worker using the built pool-prover package and its real snarkjs import.
 * Tiny synthetic artifact bytes intentionally cannot generate a proof. These tests qualify Worker
 * startup, artifact loading, cancellation and sanitized refusal; they do not qualify circuit proofs.
 * The fixture is built separately into a temporary directory and is never an application route.
 */
const FIXTURE = fileURLToPath(new URL('./fixtures/pool-prover-worker', import.meta.url));
const WASM = new Uint8Array([1, 2, 3]);
const ZKEY = new Uint8Array([4, 5, 6, 7]);
const WITNESS_CANARY = 'synthetic-note-secret-never-send-or-echo';
const digest = (bytes: Uint8Array): string => createHash('sha256').update(bytes).digest('hex');

interface ArtifactRequest {
  readonly path: string;
  readonly method: string | undefined;
  readonly cookie: string | undefined;
  readonly referer: string | undefined;
  readonly authorization: string | undefined;
}

function request(mode: 'hash' | 'held' | 'garbage'): ProveRequest {
  return {
    kind: 'commitment',
    chainId: 31337,
    inputs: { secret: WITNESS_CANARY },
    artifacts: {
      wasmUrl: `/artifacts/${mode}/wasm`,
      zkeyUrl: `/artifacts/${mode}/zkey`,
      sha256: { wasm: mode === 'hash' ? '0'.repeat(64) : digest(WASM), zkey: digest(ZKEY) },
      label: 'INSECURE-LOCAL',
    },
  };
}

function readAssets(directory: string, prefix = ''): Map<string, Uint8Array> {
  const files = new Map<string, Uint8Array>();
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const name = `${prefix}/${entry.name}`;
    if (entry.isDirectory()) {
      for (const [path, bytes] of readAssets(join(directory, entry.name), name)) files.set(path, bytes);
    } else if (entry.isFile()) files.set(name, readFileSync(join(directory, entry.name)));
  }
  return files;
}

test.describe('shielded prover browser Worker', () => {
  let outDir = '';
  let server: Server | undefined;
  let origin = '';
  const requests: ArtifactRequest[] = [];
  const pending = new Set<string>();

  test.beforeAll(async () => {
    test.setTimeout(180_000);
    outDir = mkdtempSync(join(tmpdir(), 'ghostpay-pool-prover-worker-'));
    await build({
      configFile: false,
      root: FIXTURE,
      publicDir: false,
      base: './',
      logLevel: 'warn',
      build: { outDir, emptyOutDir: true, target: 'es2022', minify: false, sourcemap: false, assetsInlineLimit: 0 },
      worker: { format: 'es' },
    });
    const assets = readAssets(outDir);
    expect(assets.has('/index.html')).toBe(true);
    server = createServer((req, res) => {
      const path = new URL(req.url ?? '/', 'http://fixture.invalid').pathname;
      res.setHeader('cache-control', 'no-store');
      if (path.startsWith('/artifacts/')) {
        requests.push({ path, method: req.method, cookie: req.headers.cookie, referer: req.headers.referer, authorization: req.headers.authorization });
        if (path.startsWith('/artifacts/held/')) {
          pending.add(path);
          res.on('close', () => { pending.delete(path); });
          return;
        }
        res.writeHead(200, { 'content-type': 'application/octet-stream' });
        res.end(path.endsWith('/wasm') ? WASM : ZKEY);
        return;
      }
      const assetPath = path === '/' ? '/index.html' : path;
      const bytes = assets.get(assetPath);
      if (bytes === undefined) { res.writeHead(404); res.end(); return; }
      res.writeHead(200, {
        'content-type': extname(assetPath) === '.html' ? 'text/html' : 'text/javascript',
        // A permissive referrer policy makes the loader's no-referrer setting observable.
        'referrer-policy': 'unsafe-url',
        'content-security-policy': "default-src 'none'; script-src 'self' 'wasm-unsafe-eval'; worker-src 'self'; connect-src 'self'; base-uri 'none'",
      });
      res.end(bytes);
    });
    const active = server;
    await new Promise<void>((resolve, reject) => {
      active.once('error', reject);
      active.listen(0, '127.0.0.1', () => { active.off('error', reject); resolve(); });
    });
    const address = active.address();
    if (address === null || typeof address === 'string') throw new Error('Missing fixture server port');
    origin = `http://127.0.0.1:${String(address.port)}`;
  });

  test.afterAll(async () => {
    if (server !== undefined) {
      const active = server;
      active.closeAllConnections();
      await new Promise<void>((resolve, reject) => active.close((error) => error === undefined ? resolve() : reject(error)));
    }
    if (outDir !== '') rmSync(outDir, { recursive: true, force: true });
  });

  async function openFixture(page: Page): Promise<{ created: number; closed: number; pageErrors: string[] }> {
    const events = { created: 0, closed: 0, pageErrors: [] as string[] };
    page.on('worker', (worker) => { events.created++; worker.on('close', () => { events.closed++; }); });
    page.on('pageerror', (error) => { events.pageErrors.push(error.message); });
    await page.context().addCookies([{ name: 'private-session', value: 'synthetic-cookie-canary', url: origin }]);
    await page.goto(`${origin}/?private-page-canary=not-for-artifact-requests`);
    await expect.poll(() => page.evaluate(() => typeof window.__poolProverSmoke?.start)).toBe('function');
    // Positive control: cookies exist on this origin, so their absence on artifact fetches is meaningful.
    expect(await page.evaluate(() => document.cookie)).toContain('private-session=synthetic-cookie-canary');
    return events;
  }

  async function refused(page: Page, code: string): Promise<SmokeResult> {
    await expect.poll(() => page.evaluate(() => window.__poolProverSmoke.result?.code)).toBe(code);
    const result = await page.evaluate(() => window.__poolProverSmoke.result);
    if (result === null) throw new Error('Missing fixture result');
    expect(result.ok).toBe(false);
    expect(JSON.stringify(result)).not.toContain(WITNESS_CANARY);
    return result;
  }

  function assertPrivateArtifactRequests(mode: string): void {
    const matching = requests.filter(({ path }) => path.startsWith(`/artifacts/${mode}/`));
    expect(matching.map(({ path }) => path).sort()).toEqual([`/artifacts/${mode}/wasm`, `/artifacts/${mode}/zkey`]);
    for (const entry of matching) {
      expect(entry.method).toBe('GET');
      expect(entry.cookie).toBeUndefined();
      expect(entry.referer).toBeUndefined();
      expect(entry.authorization).toBeUndefined();
    }
    expect(JSON.stringify(matching)).not.toContain(WITNESS_CANARY);
  }

  test('starts the real Worker and rejects artifact hashes without credential or referrer disclosure', async ({ page }) => {
    const events = await openFixture(page);
    await page.evaluate((req) => { window.__poolProverSmoke.start(req); }, request('hash'));
    await refused(page, 'ARTIFACT_HASH');
    await expect.poll(() => events.closed).toBe(1);
    expect(events.created).toBe(1);
    expect(events.pageErrors).toEqual([]);
    assertPrivateArtifactRequests('hash');
  });

  test('stays responsive and terminates the real Worker while circuit artifacts are pending', async ({ page }) => {
    const events = await openFixture(page);
    await page.evaluate((req) => { window.__poolProverSmoke.start(req); }, request('held'));
    await expect.poll(() => pending.size).toBe(2);
    const ticks = await page.evaluate(() => window.__poolProverSmoke.ticks);
    await page.getByRole('button', { name: 'Check responsiveness' }).click();
    expect(await page.evaluate(() => window.__poolProverSmoke.clicks)).toBe(1);
    await expect.poll(() => page.evaluate(() => window.__poolProverSmoke.ticks)).toBeGreaterThan(ticks);
    expect(await page.evaluate(() => window.__poolProverSmoke.result)).toBeNull();
    await page.evaluate(() => { window.__poolProverSmoke.cancel(); });
    await refused(page, 'ABORTED');
    await expect.poll(() => events.closed).toBe(1);
    await expect.poll(() => pending.size).toBe(0);
    expect(events.created).toBe(1);
    expect(events.pageErrors).toEqual([]);
    assertPrivateArtifactRequests('held');
  });

  test('sanitizes failure after artifact hash validation', async ({ page }) => {
    const events = await openFixture(page);
    await page.evaluate((req) => { window.__poolProverSmoke.start(req); }, request('garbage'));
    await refused(page, 'PROVE_FAILED');
    await expect.poll(() => events.closed).toBe(1);
    expect(events.created).toBe(1);
    expect(events.pageErrors).toEqual([]);
    assertPrivateArtifactRequests('garbage');
  });
});
