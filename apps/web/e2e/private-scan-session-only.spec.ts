import { expect, test, type Page } from '@playwright/test';
import { configureRpc, mockNetwork, stageVerifiedErc20Payment, type MockNetworkState } from './flowMocks';

// Browsers that refuse site storage in private windows (older Firefox and Tor Browser releases, hardened profiles)
// refuse IndexedDB.open, either synchronously or with an error event. Scan must then run for the page only and save
// nothing, instead of blocking. Synthetic keys only.
const scalar = (value: number): string => value.toString(16).padStart(64, '0');

async function refuseIndexedDb(page: Page, style: 'throws' | 'error-event'): Promise<void> {
  await page.addInitScript((mode) => {
    Object.defineProperty(IDBFactory.prototype, 'open', {
      configurable: true,
      value(): IDBOpenDBRequest {
        if (mode === 'throws') throw new DOMException('A mutation operation was attempted on a database that did not allow mutations.', 'InvalidStateError');
        const request = new EventTarget() as EventTarget & { onerror: ((event: Event) => void) | null; error: DOMException; readyState: string };
        request.onerror = null;
        request.error = new DOMException('private window', 'InvalidStateError');
        request.readyState = 'done';
        Object.defineProperty(request, 'result', { get: () => { throw new DOMException('no result', 'InvalidStateError'); } });
        setTimeout(() => { const event = new Event('error'); request.onerror?.(event); request.dispatchEvent(event); }, 0);
        return request as unknown as IDBOpenDBRequest;
      },
    });
  }, style);
}

for (const style of ['throws', 'error-event'] as const) {
  test(`scans for this page only when IndexedDB is refused (${style})`, async ({ page, context }) => {
    await refuseIndexedDb(page, style);
    const state: MockNetworkState = {};
    await mockNetwork(context, state);
    await configureRpc(page);
    await page.goto('/');
    await page.getByRole('navigation', { name: 'Main' }).getByRole('button', { name: 'Seller keys', exact: true }).click();
    await page.getByText('Import existing keys (hex)', { exact: true }).click();
    await page.getByLabel('Spending private key (64 hex characters)').fill(scalar(31));
    await page.getByLabel('Viewing private key (64 hex characters)').fill(scalar(32));
    await page.getByLabel('Invoice-signing private key (optional)', { exact: true }).fill(scalar(33));
    await page.getByRole('button', { name: 'Load keys', exact: true }).click();
    const meta = await page.locator('code', { hasText: /^st:eth:0x/ }).innerText();
    const { mine } = stageVerifiedErc20Payment(state, meta);
    const before = await page.evaluate(() => Object.keys(localStorage).sort());
    await page.getByRole('navigation', { name: 'Main' }).getByRole('button', { name: 'Scan and receive', exact: true }).click();
    await page.getByLabel('Chain', { exact: true }).selectOption('84532');
    await expect(page.getByText(/does not allow saved scan history/)).toBeVisible();
    await page.getByLabel('Start block', { exact: true }).fill('100');
    await page.getByRole('button', { name: 'Start scan', exact: true }).click();
    await expect(page.getByText(/Finished\./)).toBeVisible();
    await expect(page.getByText(mine.stealthAddress, { exact: true }).first()).toBeVisible();
    // Nothing about the scan reached browser storage.
    const after = await page.evaluate(() => Object.keys(localStorage).sort());
    expect(after.filter((key) => !before.includes(key) && /scan|checkpoint/i.test(key))).toEqual([]);
  });
}
