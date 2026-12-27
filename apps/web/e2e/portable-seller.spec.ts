import { readFile } from 'node:fs/promises';
import { createReconciliationApi, deriveSellerIdentityFromKeystore } from '@ghostpay/ux-vault/portable';
import { hexToBytes } from '@noble/hashes/utils.js';
import { expect, test, type Page } from '@playwright/test';
import attempts from '../../../test-vectors/attempt-journal-v1.json' with { type: 'json' };
import keys from '../../../test-vectors/seller-keystore-v1.json' with { type: 'json' };
import { decryptBackupInventory, verifyBackupInventory } from '../../../tools/offline-recovery/crypto-core';

const secret = 'cobalt harbor maple velvet grove';
const keystore = { name: 'ghostpay-keystore.json', mimeType: 'application/json', buffer: Buffer.from(keys.files.valid.text) };

async function openPanel(page: Page, url: string): Promise<void> {
  await page.goto(url);
  await page.getByRole('navigation', { name: 'Main' }).getByRole('button', { name: 'Seller keys' }).click();
  await page.getByText('Portable seller recovery', { exact: true }).click();
}

async function download(page: Page, label: string, filename: string): Promise<Buffer> {
  const button = page.getByRole('button', { name: label, exact: true });
  await expect(button).toBeVisible();
  const [file] = await Promise.all([page.waitForEvent('download', { timeout: 60_000 }), button.click()]);
  expect(file.suggestedFilename()).toBe(filename);
  return readFile(await file.path());
}

async function pack(page: Page, files: { name: string; mimeType: string; buffer: Buffer }[]): Promise<Buffer> {
  await openPanel(page, '/');
  await page.getByRole('button', { name: 'Create bundle', exact: true }).click();
  await page.getByLabel(/Add original downloads/).setInputFiles(files);
  await page.locator('details[open]').getByLabel('Inventory passphrase', { exact: true }).fill(secret);
  await page.locator('details[open]').getByLabel('Repeat inventory passphrase', { exact: true }).fill(secret);
  const bytes = await download(page, 'Download recovery bundle', 'ghostpay-recovery-bundle.json');
  expect(bytes.toString()).not.toContain(secret);
  expect(bytes.toString()).not.toContain(keys.seller.spendingPrivateKey.slice(2));
  expect(bytes.toString()).not.toContain(keys.seller.viewingPrivateKey.slice(2));
  expect(bytes.toString()).not.toContain(keys.seller.signingPrivateKey.slice(2));
  expect(bytes.toString()).not.toContain(new URL(page.url()).origin);
  return bytes;
}

async function preview(page: Page, bytes: Buffer): Promise<void> {
  await page.getByLabel('Recovery bundle file').setInputFiles({
    name: 'backup.json', mimeType: 'application/json', buffer: bytes,
  });
  await page.locator('details[open]').getByLabel('Inventory passphrase', { exact: true }).fill(secret);
  await page.getByRole('button', { name: 'Verify inventory and preview' }).click();
  await expect(page.getByText(/Files match the authenticated inventory/)).toBeVisible({ timeout: 60_000 });
}

test('a fresh offline tab can check and load only the seller keys from a portable bundle', async ({ page, browser }) => {
  test.setTimeout(150_000);
  const bytes = await pack(page, [keystore]);
  const context = await browser.newContext({ viewport: { width: 360, height: 780 }, serviceWorkers: 'block' });
  try {
    const fresh = await context.newPage();
    await openPanel(fresh, page.url().split('#')[0]!);
    await context.setOffline(true);
    await preview(fresh, bytes);
    await expect(fresh.getByText(/No wallet attempts file/)).toBeVisible();
    await expect(fresh.getByText('No saved history for chain 84532.', { exact: true })).toBeVisible();
    await expect(fresh.getByRole('button', { name: 'Generate new keys' })).toBeVisible();
    expect(await fresh.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    await fresh.getByLabel('Original keystore passphrase').fill(keys.passphrase);
    await fresh.getByRole('button', { name: 'Load seller keys into this tab' }).click();
    await expect(fresh.locator('code', { hasText: keys.seller.metaAddress })).toBeVisible({ timeout: 60_000 });
    await expect(fresh.locator('code', { hasText: keys.seller.signer })).toBeVisible();
    await expect(fresh.getByLabel('Original keystore passphrase')).toHaveCount(0);
  } finally { await context.close(); }
});

async function encryptedHistory(): Promise<Buffer> {
  const { sellerKeyId } = deriveSellerIdentityFromKeystore(keys.files.valid.text);
  const { ReconciliationVault } = createReconciliationApi();
  let saved: string | null = null;
  const vault = new ReconciliationVault({
    read: () => Promise.resolve(saved),
    compareAndSwap: (_key, prior, next, guard) => {
      guard();
      if (saved !== prior) return Promise.resolve(false);
      saved = next;
      return Promise.resolve(true);
    },
  }, { sellerKeyId, chainId: 84532 }, () => undefined);
  const transactionHash = `0x${'1'.repeat(64)}`;
  const blockHash = `0x${'2'.repeat(64)}`;
  const stealthAddress = `0x${'3'.repeat(40)}`;
  try {
    await vault.unlock(hexToBytes(keys.seller.viewingPrivateKey.slice(2)));
    await vault.save({
      version: 1, sellerKeyId, chainId: 84532, transactionHash, blockHash, stealthAddress, logIndex: 0,
      id: `${sellerKeyId}:84532:${transactionHash}:${stealthAddress}:${blockHash}:0`,
      blockNumber: '10', asset: 'native', amountMinorUnits: '123', viewTagMatched: true,
      recordedAt: 1_700_000_000_000, evidenceStatus: 'verified-at-scan', evidenceSource: 'verified-router-scan',
    });
    return Buffer.from(await vault.exportEncrypted());
  } finally { vault.lock(); }
}

test('extracts encrypted history and wallet evidence byte for byte for independent offline verification', async ({ page }) => {
  test.setTimeout(150_000);
  const history = { name: 'ghostpay-reconciliation-encrypted.json', mimeType: 'application/json', buffer: await encryptedHistory() };
  const journal = { name: 'ghostpay-wallet-attempts.txt', mimeType: 'text/plain', buffer: Buffer.from(attempts.valid[0]!.file) };
  const bytes = await pack(page, [keystore, history, journal]);
  await page.context().setOffline(true);
  await page.getByRole('button', { name: 'Open bundle', exact: true }).click();
  await preview(page, bytes);
  const saved = [];
  for (const [label, original] of [
    ['Save encrypted keystore', keystore],
    ['Save encrypted history for chain 84532', history],
    ['Save wallet attempts file 1', journal],
  ] as const) {
    const extracted = await download(page, label, original.name);
    expect(extracted.equals(original.buffer)).toBe(true);
    saved.push({ filename: original.name, bytes: extracted });
  }
  const inventory = await download(page, 'Download encrypted inventory', 'ghostpay-backup-inventory.json');
  const opened = await decryptBackupInventory(inventory, secret);
  expect(verifyBackupInventory(opened, saved).ok).toBe(true);
  expect(verifyBackupInventory(opened, saved.slice(0, 2)).ok).toBe(false);
  await expect(page.getByRole('button', { name: 'Generate new keys' })).toBeVisible();
});
