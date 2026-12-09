import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, test, type BrowserContext, type Page } from '@playwright/test';

/**
 * Real-browser durability of the encrypted seller receipt archive: the shipped IndexedDB adapter and archive engine run
 * in the browser under test (no mocked storage). Synthetic keys only; the harness is bundled here, not shipped.
 * Covers persistent-profile restart (Chromium), full ciphertext-at-rest field checks, IndexedDB quota error mapping,
 * concurrent tabs, and ephemeral-context isolation/recovery. Not covered: background storage eviction, Firefox/WebKit.
 */
const HARNESS_PATH = '/__receipt-archive-harness/';
let bundle = '';

test.beforeAll(async () => {
  const { build } = await import('vite');
  const entry = fileURLToPath(new URL('./fixtures/receiptArchiveHarness.ts', import.meta.url));
  const source = (path: string): string => fileURLToPath(new URL(`../../../packages/${path}`, import.meta.url));
  const result = await build({
    configFile: false, logLevel: 'silent',
    // The same source aliases as the site build (vite.config.ts), so the shipped engine is tested, not a stale dist.
    resolve: { alias: {
      '@ghostpay/ux-vault/portable': source('ux-vault/src/portable.ts'),
      '@ghostpay/invoice-schema': source('invoice-schema/src/index.ts'),
    } },
    build: { write: false, minify: false, target: 'es2022', lib: { entry, formats: ['es'], fileName: 'harness' } },
  });
  const outputs = (Array.isArray(result) ? result : [result]) as { output: { type: string; code?: string }[] }[];
  bundle = outputs.flatMap((r) => r.output).find((o) => o.type === 'chunk')?.code ?? '';
  expect(bundle.length).toBeGreaterThan(0);
});

async function serveHarness(context: BrowserContext): Promise<void> {
  await context.route(`**${HARNESS_PATH}**`, (route) => {
    const url = new URL(route.request().url());
    if (url.pathname.endsWith('harness.js')) return route.fulfill({ contentType: 'text/javascript', body: bundle });
    return route.fulfill({ contentType: 'text/html', body: '<!doctype html><html><body><script type="module" src="harness.js"></script></body></html>' });
  });
}

async function open(context: BrowserContext, baseURL: string): Promise<Page> {
  const page = await context.newPage();
  await page.goto(new URL(HARNESS_PATH, baseURL).toString());
  await expect(page.locator('body')).toHaveAttribute('data-ready', 'true');
  return page;
}

type Method = 'archive' | 'archiveWithQuotaFailure' | 'signatures' | 'issuedAt' | 'exportEncrypted' | 'importEncrypted' | 'expectedSignature' | 'paymentFields' | 'rawStored';
function h<T>(page: Page, method: Method, ...args: unknown[]): Promise<T> {
  return page.evaluate(
    ([name, values]) => (window as unknown as { receiptHarness: Record<string, (...a: unknown[]) => unknown> }).receiptHarness[name]!(...values),
    [method, args] as const,
  ) as Promise<T>;
}
const CONTENTION = /another tab|changedInAnotherTab/i;

test('archived receipts survive reload and full browser restart, and stay ciphertext in IndexedDB', async ({ playwright, baseURL, browserName }, info) => {
  test.skip(browserName !== 'chromium', 'Persistent-profile restart is wired for the Chromium lane only.');
  const profile = mkdtempSync(join(tmpdir(), 'ghostpay-receipt-profile-'));
  const launch = info.project.use.launchOptions ?? {};
  try {
    let context = await playwright.chromium.launchPersistentContext(profile, { ...launch, serviceWorkers: 'block' });
    await serveHarness(context);
    let page = await open(context, baseURL!);
    for (let payment = 1; payment <= 20; payment++) expect(await h(page, 'archive', payment)).toBe('ok');
    const committed = await h<string[]>(page, 'signatures');
    expect(committed).toHaveLength(20);
    const raw = await h<string>(page, 'rawStored');
    expect(raw).toContain('ghostpay-reconciliation');
    for (let payment = 1; payment <= 20; payment++) {
      for (const field of await h<string[]>(page, 'paymentFields', payment)) expect(raw).not.toContain(field);
    }

    await page.reload();
    await expect(page.locator('body')).toHaveAttribute('data-ready', 'true');
    expect(await h(page, 'signatures')).toEqual(committed);

    // Full browser process restart on the same profile.
    await context.close();
    context = await playwright.chromium.launchPersistentContext(profile, { ...launch, serviceWorkers: 'block' });
    await serveHarness(context);
    page = await open(context, baseURL!);
    expect(await h(page, 'signatures')).toEqual(committed);
    await context.close();
  } finally {
    rmSync(profile, { recursive: true, force: true });
  }
});

test('concurrent tabs commit every distinct receipt once and never two receipts for one payment', async ({ browser, baseURL }) => {
  const context = await browser.newContext({ serviceWorkers: 'block' });
  await serveHarness(context);
  const a = await open(context, baseURL!);
  const b = await open(context, baseURL!);
  const payments = Array.from({ length: 20 }, (_, i) => i + 1);
  const results = await Promise.all(payments.map((n) => h<string>(n % 2 === 0 ? a : b, 'archive', n)));
  // Bounded optimistic retries may refuse a write under contention; the refusal is reported, and a retry commits.
  for (const [i, result] of results.entries()) {
    if (result === 'ok') continue;
    expect(result).toMatch(CONTENTION);
    expect(await h(a, 'archive', payments[i])).toBe('ok');
  }
  // Exact duplicates from both tabs are idempotent.
  expect(await Promise.all([h(a, 'archive', 1), h(b, 'archive', 1)])).toEqual(['ok', 'ok']);
  const expected = await Promise.all(payments.map((n) => h<string>(a, 'expectedSignature', n)));
  expect([...(await h<string[]>(b, 'signatures'))].sort()).toEqual([...expected].sort());

  // Conflicting receipts for one payment from two tabs: at most one is ever stored.
  const times = [1_700_000_000, 1_700_000_060];
  const conflict = await Promise.all([h<string>(a, 'archive', 30, times[0]), h<string>(b, 'archive', 30, times[1])]);
  expect(conflict.filter((r) => r === 'ok').length).toBeLessThanOrEqual(1);
  // Retry contention losers: the payment then has exactly one receipt and every other attempt is refused as a duplicate.
  for (const [i, result] of conflict.entries()) {
    if (result === 'ok') continue;
    if (!CONTENTION.test(result)) { expect(result).toMatch(/duplicateArchivedReceipt/); continue; }
    const retry = await h<string>(a, 'archive', 30, times[i]);
    if (retry !== 'ok') expect(retry).toMatch(/duplicateArchivedReceipt/);
  }
  const stored = await h<string[]>(a, 'signatures');
  const candidates = await Promise.all(times.map((t) => h<string>(a, 'expectedSignature', 30, t)));
  expect(stored.filter((s) => candidates.includes(s))).toHaveLength(1);
  await context.close();
});

test('encrypted backup restores into a fresh browser profile without duplicates on repeated import', async ({ browser, baseURL }) => {
  const source = await browser.newContext({ serviceWorkers: 'block' });
  await serveHarness(source);
  const from = await open(source, baseURL!);
  for (let payment = 1; payment <= 5; payment++) expect(await h(from, 'archive', payment)).toBe('ok');
  const backup = await h<string>(from, 'exportEncrypted');
  const committed = await h<string[]>(from, 'signatures');
  await source.close();

  const fresh = await browser.newContext({ serviceWorkers: 'block' });
  await serveHarness(fresh);
  const to = await open(fresh, baseURL!);
  expect(await h(to, 'signatures')).toEqual([]);
  expect(await h(to, 'importEncrypted', backup)).toBe('ok');
  expect(await h(to, 'importEncrypted', backup)).toBe('ok');
  expect(await h(to, 'signatures')).toEqual(committed);
  const tampered = backup.replace(/"ciphertext":"([0-9a-f])/, (_m, c: string) => `"ciphertext":"${c === '0' ? '1' : '0'}`);
  expect(tampered).not.toBe(backup);
  expect(await h(to, 'importEncrypted', tampered)).not.toBe('ok');
  expect(await h(to, 'signatures')).toEqual(committed);
  await fresh.close();
});

test('IndexedDB QuotaExceededError aborts without losing prior receipts and recovers on retry', async ({ browser, baseURL }) => {
  const context = await browser.newContext({ serviceWorkers: 'block' });
  await serveHarness(context);
  const page = await open(context, baseURL!);
  for (let payment = 1; payment <= 5; payment++) expect(await h(page, 'archive', payment)).toBe('ok');
  const before = await h<string[]>(page, 'signatures');

  const error = await h<string>(page, 'archiveWithQuotaFailure', 6);
  expect(error).toMatch(/storage is full|encryptedReconciliationStorageIsFull/i);
  expect(await h<string[]>(page, 'signatures')).toEqual(before);

  await page.reload();
  await expect(page.locator('body')).toHaveAttribute('data-ready', 'true');
  expect(await h<string[]>(page, 'signatures')).toEqual(before);
  expect(await h<string>(page, 'archive', 6)).toBe('ok');
  expect(await h<string[]>(page, 'signatures')).toHaveLength(6);
  await context.close();
});

test('ephemeral profile retains receipts across reload until close and recovers via encrypted backup', async ({ browser, baseURL }) => {
  const ephemeral = await browser.newContext({ serviceWorkers: 'block' });
  await serveHarness(ephemeral);
  const tab1 = await open(ephemeral, baseURL!);
  const tab2 = await open(ephemeral, baseURL!);
  expect(await h(tab1, 'archive', 1)).toBe('ok');
  expect(await h(tab2, 'archive', 2)).toBe('ok');
  await tab1.reload();
  await expect(tab1.locator('body')).toHaveAttribute('data-ready', 'true');
  const committed = await h<string[]>(tab1, 'signatures');
  expect(committed).toHaveLength(2);
  const backup = await h<string>(tab1, 'exportEncrypted');
  await ephemeral.close();

  const next = await browser.newContext({ serviceWorkers: 'block' });
  await serveHarness(next);
  const restored = await open(next, baseURL!);
  expect(await h<string[]>(restored, 'signatures')).toEqual([]);
  expect(await h<string>(restored, 'importEncrypted', backup)).toBe('ok');
  expect(await h<string[]>(restored, 'signatures')).toEqual(committed);
  await next.close();
});
