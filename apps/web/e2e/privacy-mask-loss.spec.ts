import { expect, test, type Page } from '@playwright/test';
import { expectMaskedDocument } from './assertMaskedDocument';

const privacyKey = 'ghostpay.privacy-mode.v1';
const privacyControl = (page: Page) => page.getByRole('banner').getByRole('switch', { name: 'Privacy mode', exact: true });

for (const operation of ['removeItem', 'clear'] as const) {
  test(`a masked Settings draft stays detached after peer ${operation} until explicit Off`, async ({ page, context }) => {
    const peer = await context.newPage();
    await peer.goto('/');
    await page.goto('/');
    await page.bringToFront();
    await page.locator('nav button[data-view="settings"]').click();
    const field = page.getByLabel('Base Sepolia second RPC URL (optional)', { exact: true });
    const draft = 'https://unsubmitted.example/demo-private-local-field';
    await field.fill(draft);
    await privacyControl(page).check();
    await expect(privacyControl(peer)).toBeChecked();
    await expect(field).toHaveCount(0);
    await expectMaskedDocument(page, [draft]);

    // Wait for the receiving tab to process this storage event and render before checking for leaks.
    const key = operation === 'clear' ? null : privacyKey;
    const loss = await page.evaluateHandle((expectedKey) => {
      const state = { processed: false };
      window.addEventListener('storage', (event) => {
        if (event.isTrusted && event.storageArea === localStorage && event.key === expectedKey && event.newValue === null) {
          requestAnimationFrame(() => { state.processed = true; });
        }
      });
      return state;
    }, key);
    await peer.evaluate((key) => {
      if (key === null) localStorage.clear();
      else localStorage.removeItem(key);
    }, key);
    await page.waitForFunction((state) => state.processed, loss);
    await expect(privacyControl(page)).toBeChecked();
    await expect(field).toHaveCount(0);
    await expectMaskedDocument(page, [draft]);

    await privacyControl(peer).uncheck();
    expect(await peer.evaluate((key) => localStorage.getItem(key), privacyKey)).toBe('0');
    await expect(privacyControl(page)).not.toBeChecked();
    await expect(field).toBeVisible();
    await expect(field).toHaveValue(draft);
  });
}
