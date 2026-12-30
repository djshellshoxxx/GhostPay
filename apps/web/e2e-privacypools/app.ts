/** UI steps shared by the specs. */
import { readFile } from 'node:fs/promises';
import { expect, type Locator, type Page } from '@playwright/test';
import { KEYSTORE_V1, KEYSTORE_V1_PASSPHRASE } from '../../../packages/ux-vault/src/keystore-portable.vectors.testutil';
import { POOL_PASSWORD } from './pool-fixture';

const nav = (page: Page): Locator => page.getByRole('navigation', { name: 'Main' });
const file = (name: string, text: string) => ({ name, mimeType: 'application/json', buffer: Buffer.from(text, 'utf8') });

/** Loads the TEST-ONLY vector seller's keys through the app's own keystore import. */
export async function loadSellerKeys(page: Page): Promise<void> {
  await nav(page).getByRole('button', { name: 'Seller keys' }).click();
  const keys = page.locator('section[aria-labelledby="keys-h"]');
  const panel = keys.locator('details', { has: page.locator('summary', { hasText: 'Import an encrypted keystore' }) });
  await panel.locator('summary').click();
  await panel.getByLabel('Keystore file', { exact: true }).setInputFiles(file('ghostpay-keystore.json', KEYSTORE_V1));
  await panel.getByLabel('Passphrase', { exact: true }).fill(KEYSTORE_V1_PASSPHRASE);
  await panel.getByRole('button', { name: 'Decrypt and load' }).click();
  await expect(keys.locator('code', { hasText: /^st:eth:0x/ })).toBeVisible({ timeout: 60_000 });
}

export async function openPools(page: Page): Promise<void> {
  await nav(page).getByRole('button', { name: 'Privacy Pools' }).click();
  await expect(page.getByRole('heading', { name: 'Privacy Pools (experimental, testnet)' })).toBeVisible();
}

export async function createPoolVault(page: Page): Promise<void> {
  await page.getByLabel('Pool vault password').fill(POOL_PASSWORD);
  await page.getByLabel('Repeat the password').fill(POOL_PASSWORD);
  await page.getByRole('button', { name: 'Create pool vault' }).click();
  await expect(page.getByRole('heading', { name: 'Pool notes' })).toBeVisible();
}

export async function restorePoolBackup(page: Page, backup: string, password: string = POOL_PASSWORD): Promise<void> {
  await page.getByLabel('Backup file', { exact: true }).setInputFiles(file('ghostpay-pool-backup.json', backup));
  await page.getByLabel('Backup password').fill(password);
  await page.getByRole('button', { name: 'Restore', exact: true }).click();
}

/** Downloads the encrypted pool backup and returns the file's text. */
export async function savePoolBackup(page: Page): Promise<string> {
  await page.getByLabel('Backup password').fill(POOL_PASSWORD);
  const download = page.waitForEvent('download');
  await page.getByRole('button', { name: 'Save encrypted backup' }).click();
  const saved = await download;
  expect(saved.suggestedFilename()).toBe('ghostpay-pool-backup.json');
  return readFile(await saved.path(), 'utf8');
}

/** D5: hands a saved file back to the app; deposits stay off until it has been read and compared. */
export async function checkSavedBackup(page: Page, backup: string): Promise<void> {
  await page.getByLabel('Saved backup file').setInputFiles(file('b.json', backup));
  await page.getByRole('button', { name: 'Check saved backup' }).click();
  await expect(page.getByText(/A saved backup was checked/)).toBeVisible();
}

/** The list item of the note deposited from `depositor`. */
export const note = (page: Page, depositor: string): Locator => page.getByRole('listitem').filter({ hasText: depositor });

export const review = (page: Page): Locator => page.getByRole('region', { name: 'These exact transactions will be signed' });
