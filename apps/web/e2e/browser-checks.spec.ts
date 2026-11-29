import { expect, test, type Page } from '@playwright/test';
import { auditAccessibility } from './accessibility-audit';

// Synthetic browser faults, applied before app scripts run: an insecure-context flag, a wrong SHA-256 answer for the
// self-check's known-answer input only, and a refused write and a refused database open for the self-check's probe
// names only. The rest of the app keeps real WebCrypto, storage and IndexedDB, so no other feature is altered.
async function injectBrowserFaults(page: Page): Promise<void> {
  await page.addInitScript(() => {
    Object.defineProperty(window, 'isSecureContext', { configurable: true, get: () => false });
    const subtle = window.crypto.subtle;
    const digest = subtle.digest.bind(subtle);
    Object.defineProperty(subtle, 'digest', {
      configurable: true,
      value: (algorithm: AlgorithmIdentifier, data: BufferSource) => {
        const bytes = data instanceof ArrayBuffer ? new Uint8Array(data) : new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
        if (bytes.length === 3 && bytes[0] === 97 && bytes[1] === 98 && bytes[2] === 99) return Promise.resolve(new ArrayBuffer(32));
        return digest(algorithm, data);
      },
    });
    const setItem = Object.getOwnPropertyDescriptor(Storage.prototype, 'setItem')?.value as (this: Storage, key: string, value: string) => void;
    Storage.prototype.setItem = function (this: Storage, key: string, value: string) {
      if (key.startsWith('__ghostpay_capability_')) throw new DOMException('Synthetic refusal', 'SecurityError');
      setItem.call(this, key, value);
    };
    const open = Object.getOwnPropertyDescriptor(IDBFactory.prototype, 'open')?.value as (this: IDBFactory, name: string, version?: number) => IDBOpenDBRequest;
    IDBFactory.prototype.open = function (this: IDBFactory, name: string, version?: number) {
      if (name.startsWith('__ghostpay_capability_')) throw new DOMException('Synthetic refusal', 'SecurityError');
      return open.call(this, name, version);
    };
  });
}

function selfChecks(page: Page) {
  return page.getByRole('contentinfo').getByRole('region', { name: 'Browser self-checks' });
}

test('a stalled digest fails without blocking storage checks or accepting a late correct reply', async ({ page }) => {
  await page.addInitScript(() => {
    const subtle = window.crypto.subtle;
    const digest = subtle.digest.bind(subtle);
    let release: (() => void) | undefined;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const pending: Promise<ArrayBuffer>[] = [];
    Object.defineProperty(subtle, 'digest', {
      configurable: true,
      value: (algorithm: AlgorithmIdentifier, data: BufferSource) => {
        const bytes = data instanceof ArrayBuffer ? new Uint8Array(data) : new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
        // Delay only the diagnostic's known-answer input; all other WebCrypto operations remain real.
        if (bytes.length !== 3 || bytes[0] !== 97 || bytes[1] !== 98 || bytes[2] !== 99) return digest(algorithm, data);
        const result = gate.then(() => digest(algorithm, data));
        pending.push(result);
        return result;
      },
    });
    Object.defineProperty(window, '__ghostpayCompleteDiagnosticDigests', {
      value: async (): Promise<number> => {
        release?.();
        await Promise.all(pending);
        return pending.length;
      },
    });
  });
  await page.goto('/');
  const region = selfChecks(page);
  const summary = region.locator('summary');
  // The production deadline is five seconds; the existing ten-second assertion budget also allows the real IDB round trip.
  await expect(summary).toContainText('Check browser capabilities');
  await summary.click();
  const results = region.locator('.browser-checks-list li strong');
  await expect(results).toHaveText(['Passed', 'Failed', 'Passed', 'Passed']);
  expect(await page.evaluate(() => Object.keys(localStorage).filter((key) => key.startsWith('__ghostpay_capability_')))).toEqual([]);
  expect(await page.evaluate(async () => (await indexedDB.databases()).map((db) => db.name ?? '').filter((name) => name.startsWith('__ghostpay_capability_')))).toEqual([]);

  const completed = await page.evaluate(async () => {
    const fixture = window as typeof window & { __ghostpayCompleteDiagnosticDigests: () => Promise<number> };
    const count = await fixture.__ghostpayCompleteDiagnosticDigests();
    await new Promise<void>((resolve) => { requestAnimationFrame(() => { resolve(); }); });
    return count;
  });
  expect(completed).toBeGreaterThan(0);
  await expect(summary).toContainText('Check browser capabilities');
  await expect(results).toHaveText(['Passed', 'Failed', 'Passed', 'Passed']);
});

test('the self-check footer passes on a secure local preview and stays on every main view', async ({ page }) => {
  await page.goto('/');
  const region = selfChecks(page);
  await expect(region.locator('summary')).toContainText('All browser capability checks passed');
  const nav = page.getByRole('navigation', { name: 'Main' });
  for (const view of ['Create invoice', 'Pay', 'Settings', 'About and privacy']) {
    await nav.getByRole('button', { name: view, exact: true }).click();
    await expect(selfChecks(page).locator('summary')).toContainText('All browser capability checks passed');
  }
  await region.locator('summary').click();
  await expect(region.locator('.browser-checks-list li')).toHaveCount(4);
  await expect(region.locator('.browser-checks-list li').nth(3)).toContainText('Temporary browser database (IndexedDB) round trip');
  // Neither probe leaves anything behind in the browser profile.
  expect(await page.evaluate(() => Object.keys(localStorage).filter((key) => key.startsWith('__ghostpay_capability_')))).toEqual([]);
  expect(await page.evaluate(async () => (await indexedDB.databases()).map((db) => db.name ?? '').filter((name) => name.startsWith('__ghostpay_capability_')))).toEqual([]);
});

test('failed and unavailable capabilities are explained, accessible and reflow at 320 CSS pixels', async ({ page }) => {
  await injectBrowserFaults(page);
  await page.setViewportSize({ width: 320, height: 800 });
  await page.goto('/');
  const region = selfChecks(page);
  const summary = region.locator('summary');
  await expect(summary).toContainText('Check browser capabilities');
  await summary.click();
  const items = region.locator('.browser-checks-list li');
  await expect(items).toHaveCount(4);
  await expect(items.nth(0).locator('strong')).toHaveText('Failed');
  await expect(items.nth(0)).toContainText('not in a secure context');
  await expect(items.nth(1).locator('strong')).toHaveText('Failed');
  await expect(items.nth(1)).toContainText('returned a wrong result or an error');
  await expect(items.nth(2).locator('strong')).toHaveText('Unavailable');
  await expect(items.nth(2)).toContainText('refused site storage');
  await expect(items.nth(3).locator('strong')).toHaveText('Unavailable');
  await expect(items.nth(3)).toContainText('refused its site database (IndexedDB)');
  await expect(region.locator('.browser-checks-explain')).toHaveCount(4);
  for (const explanation of await region.locator('.browser-checks-explain').all()) await expect(explanation).toBeVisible();

  const overflow = await page.evaluate(() => {
    const root = document.scrollingElement ?? document.documentElement;
    const wide = [...document.querySelectorAll<HTMLElement>('.browser-checks, .browser-checks *')]
      .filter((element) => element.getBoundingClientRect().right > window.innerWidth + 1).length;
    return { page: root.scrollWidth - root.clientWidth, wide };
  });
  expect(overflow).toEqual({ page: 0, wide: 0 });
  await region.scrollIntoViewIfNeeded();
  await auditAccessibility(page, 'browser-self-checks-attention-320');
});
