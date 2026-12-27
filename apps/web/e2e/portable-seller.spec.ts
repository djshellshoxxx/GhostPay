import { readFile } from 'node:fs/promises';
import { expect, test } from '@playwright/test';
import keys from '../../../test-vectors/seller-keystore-v1.json' with { type: 'json' };

test('a fresh offline tab can check and load only the seller keys from a portable bundle', async ({ page, browser }) => {
  test.setTimeout(150_000);
  const secret = 'cobalt harbor maple velvet grove';
  await page.goto('/');
  await page.getByRole('navigation', { name: 'Main' }).getByRole('button', { name: 'Seller keys' }).click();
  await page.getByText('Portable seller recovery', { exact: true }).click();
  await page.getByRole('button', { name: 'Create bundle', exact: true }).click();
  await page.getByLabel(/Add original downloads/).setInputFiles({
    name: 'ghostpay-keystore.json', mimeType: 'application/json', buffer: Buffer.from(keys.files.valid.text),
  });
  await page.locator('details[open]').getByLabel('Inventory passphrase', { exact: true }).fill(secret);
  await page.locator('details[open]').getByLabel('Repeat inventory passphrase', { exact: true }).fill(secret);
  const pending = page.waitForEvent('download', { timeout: 60_000 });
  await page.getByRole('button', { name: 'Download recovery bundle' }).click();
  const download = await pending;
  expect(download.suggestedFilename()).toBe('ghostpay-recovery-bundle.json');
  const bytes = await readFile(await download.path());
  expect(bytes.toString()).not.toContain(secret);
  expect(bytes.toString()).not.toContain(keys.seller.spendingPrivateKey);

  const context = await browser.newContext({ viewport: { width: 360, height: 780 }, serviceWorkers: 'block' });
  try {
    const fresh = await context.newPage();
    await fresh.goto(page.url().split('#')[0]!);
    await fresh.getByRole('navigation', { name: 'Main' }).getByRole('button', { name: 'Seller keys' }).click();
    await fresh.getByText('Portable seller recovery', { exact: true }).click();
    await context.setOffline(true);
    await fresh.getByLabel('Recovery bundle file').setInputFiles({
      name: 'backup.json', mimeType: 'application/json', buffer: bytes,
    });
    await fresh.locator('details[open]').getByLabel('Inventory passphrase', { exact: true }).fill(secret);
    await fresh.getByRole('button', { name: 'Verify inventory and preview' }).click();
    await expect(fresh.getByText(/Files match the authenticated inventory/)).toBeVisible({ timeout: 60_000 });
    await expect(fresh.getByText(/No wallet attempts file/)).toBeVisible();
    await expect(fresh.getByText(/No saved history for chain/)).toBeVisible();
    await expect(fresh.getByRole('button', { name: 'Generate new keys' })).toBeVisible();
    expect(await fresh.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    await fresh.getByLabel('Original keystore passphrase').fill(keys.passphrase);
    await fresh.getByRole('button', { name: 'Load seller keys into this tab' }).click();
    await expect(fresh.locator('code', { hasText: keys.seller.metaAddress })).toBeVisible({ timeout: 60_000 });
    await expect(fresh.locator('code', { hasText: keys.seller.signer })).toBeVisible();
    await expect(fresh.getByLabel('Original keystore passphrase')).toHaveCount(0);
  } finally { await context.close(); }
});
