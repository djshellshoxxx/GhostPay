import { readFile } from 'node:fs/promises';
import {
  buildInventoryEntry, createBackupInventory, createReconciliationApi, createRecoveryBundle,
  deriveSellerIdentityFromKeystore, sealBackupInventory,
} from '@ghostpay/ux-vault/portable';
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

test('loads a keystore with one leading byte-order mark while preserving the original inventory bytes', async ({ page }) => {
  test.setTimeout(150_000);
  const original = Buffer.concat([Buffer.from('\uFEFF'), keystore.buffer]);
  const bytes = await pack(page, [{ ...keystore, buffer: original }]);
  await page.context().setOffline(true);
  await page.getByRole('button', { name: 'Open bundle', exact: true }).click();
  await preview(page, bytes);
  const saved = await download(page, 'Save encrypted keystore', keystore.name);
  expect(saved.equals(original)).toBe(true);
  const inventory = await download(page, 'Download encrypted inventory', 'ghostpay-backup-inventory.json');
  const opened = await decryptBackupInventory(inventory, secret);
  expect(verifyBackupInventory(opened, [{ filename: keystore.name, bytes: saved }]).ok).toBe(true);
  expect(verifyBackupInventory(opened, [{ filename: keystore.name, bytes: keystore.buffer }]).ok).toBe(false);
  await page.getByLabel('Original keystore passphrase').fill(keys.passphrase);
  await page.getByRole('button', { name: 'Load seller keys into this tab' }).click();
  await expect(page.locator('code', { hasText: keys.seller.metaAddress })).toBeVisible({ timeout: 60_000 });
  await expect(page.locator('code', { hasText: keys.seller.signer })).toBeVisible();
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

test('maps library filenames privately while keeping the browser download names fixed', async ({ page }) => {
  test.setTimeout(150_000);
  const createdAt = new Date();
  const original = 'private-keystore-copy.exe';
  const history = await encryptedHistory();
  const journals = [attempts.valid[0]!.file, attempts.valid[2]!.file];
  const entries = [
    buildInventoryEntry({ id: '001', filename: original, kind: 'seller-keystore-v1', bytes: keystore.buffer, metaAddress: keys.seller.metaAddress }),
    buildInventoryEntry({ id: '002', filename: 'ghostpay-reconciliation-84532.json', kind: 'reconciliation-vault-v1', bytes: history, chainId: 84532 }),
    ...journals.map((payload, index) => buildInventoryEntry({
      id: String(index + 3).padStart(3, '0'), filename: `ghostpay-wallet-attempts-${index + 1}.txt`,
      kind: 'payment-journal-v1', bytes: Buffer.from(payload),
    })),
  ];
  const inventory = await sealBackupInventory(createBackupInventory({ createdAt, sessionProfile: 'standard', entries }), { passphrase: secret });
  const { json } = createRecoveryBundle({
    createdAt, recordedOrigin: 'offline',
    deployments: [{
      chainId: 84532, announcer: '0x55649e01b5df198d18d95b5cc5051630cfd45564',
      router: '0x1111111111111111111111111111111111111111', deploymentBlock: 0,
    }],
    keystore: { filename: original, payload: keystore.buffer.toString() },
    backupInventory: { payload: inventory },
    reconciliationLedgers: [{ chainId: 84532, payload: history.toString() }],
    payerAttemptJournals: journals.map(payload => ({ payload })),
  });
  await page.setViewportSize({ width: 360, height: 780 });
  await openPanel(page, '/');
  await page.context().setOffline(true);
  await preview(page, Buffer.from(json));
  const opened = await decryptBackupInventory(inventory, secret);
  const saved: { filename: string; bytes: Buffer }[] = [{ filename: original, bytes: keystore.buffer }];
  expect((await download(page, 'Save encrypted keystore', keystore.name)).equals(keystore.buffer)).toBe(true);
  for (const [label, filename] of [
    ['Save encrypted history for chain 84532', 'ghostpay-reconciliation-encrypted.json'],
    ['Save wallet attempts file 1', 'ghostpay-wallet-attempts.txt'],
    ['Save wallet attempts file 2', 'ghostpay-wallet-attempts.txt'],
  ] as const) saved.push({ filename, bytes: await download(page, label, filename) });
  expect(verifyBackupInventory(opened, saved).ok).toBe(false);
  const names = page.locator('details[open] code').filter({ hasText: /^ghostpay-/ });
  await expect(names).toHaveText(entries.slice(1).map(entry => entry.filename));
  for (const [index, filename] of (await names.allTextContents()).entries()) saved[index + 1]!.filename = filename;
  expect(verifyBackupInventory(opened, saved).ok).toBe(true);
  await expect(page.getByText(/This file had a custom name/)).toBeVisible();
  expect(await page.locator('body').innerText()).not.toContain(original);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  await page.getByRole('banner').getByRole('switch', { name: 'Privacy mode', exact: true }).check();
  await expect(names).toHaveCount(0);
});
