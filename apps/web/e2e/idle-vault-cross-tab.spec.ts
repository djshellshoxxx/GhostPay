import { expect, test, type Page } from '@playwright/test';
import { readFile } from 'node:fs/promises';
import { readSellerVault } from './devnet/pages';
import { generateKeys } from './helpers';

const vaultPass = 'violet cedar orbit meadow lantern';
const backupPass = 'different amber falcon quiet river';
const seller = (page: Page) => page.locator('section[aria-labelledby="keys-h"]');
const nav = (page: Page) => page.getByRole('navigation', { name: 'Main' });
const kdf = expect.configure({ timeout: 60_000 });

interface ReferenceReader {
  decryptSellerKeystore(text: string, passphrase: string): Promise<{
    header: { metaAddress: string; signer: string }; spendingKey: Uint8Array; viewingKey: Uint8Array;
  }>;
  wipe(...buffers: Uint8Array[]): void;
}

test('idle lock after another tab deletes the vault retains a protected, independently recoverable sole copy', async ({ context, page }) => {
  test.setTimeout(180_000);
  await context.addInitScript(() => {
    localStorage.setItem('ghostpay.settings.v1', JSON.stringify({ lockTimeoutMin: 1 }));
  });
  await page.clock.install({ time: new Date('2026-12-01T00:00:00Z') });
  await page.goto('/');
  const meta = await generateKeys(page);
  const keys = seller(page);
  const signer = await keys.locator('code', { hasText: /^0[23][0-9a-f]{64}$/ }).innerText();
  const invoice = nav(page).getByRole('button', { name: 'Create invoice', exact: true });
  await keys.getByLabel('New vault passphrase (14+ characters)').fill(vaultPass);
  await keys.getByLabel('Repeat vault passphrase').fill(vaultPass);
  await keys.getByRole('button', { name: 'Save encrypted vault in this browser' }).click();
  await kdf(keys.getByText('Encrypted seller vault saved in this browser. The passphrase was cleared.', { exact: true })).toBeVisible();
  await expect(invoice).toBeEnabled();
  expect(await readSellerVault(page) !== null).toBe(true);

  // Use the normal confirmation flow from a second tab without keys in memory.
  const other = await context.newPage();
  await other.goto('/');
  await nav(other).getByRole('button', { name: 'Seller keys', exact: true }).click();
  await seller(other).getByRole('button', { name: 'Delete encrypted vault' }).click();
  await seller(other).getByLabel(/This vault may be the only copy/).fill('Confirm delete encrypted vault');
  await seller(other).getByRole('button', { name: 'Confirm delete encrypted vault' }).click();
  await expect(seller(other).getByText('Encrypted vault deleted from this browser.', { exact: true })).toBeVisible();
  expect(await readSellerVault(page) === null).toBe(true);
  await other.close();
  await expect(invoice).toBeEnabled();

  await page.clock.setSystemTime(await page.evaluate(() => Date.now() + 61_000));
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  await expect(page.getByText('Session locked after inactivity')).toBeVisible();
  const expectSuspended = async (): Promise<void> => {
    await expect(invoice).toBeDisabled();
    await expect(keys.getByText(meta, { exact: true })).toHaveCount(0);
    await expect(keys.getByText(signer, { exact: true })).toHaveCount(0);
  };
  await expectSuspended();

  const downloads: string[] = [];
  page.on('download', (file) => { downloads.push(file.suggestedFilename()); });
  const prepare = async (proof: string): Promise<void> => {
    await keys.getByLabel('Passphrase (at least 14 characters)', { exact: true }).fill(backupPass);
    await keys.getByLabel('Repeat passphrase', { exact: true }).fill(backupPass);
    await keys.locator('input[name="ghostpay-step-up-export"]').fill(proof);
  };
  const save = keys.getByRole('button', { name: 'Download encrypted keystore' });
  await prepare('incorrect original vault passphrase');
  await save.click();
  await kdf(keys.getByText(/Wrong passphrase/)).toBeVisible();
  expect(downloads).toEqual([]);
  await expectSuspended();

  await prepare(vaultPass);
  const [file] = await Promise.all([page.waitForEvent('download', { timeout: 60_000 }), save.click()]);
  await kdf(keys.getByText(/^Encrypted keystore downloaded\./)).toBeVisible();
  await expectSuspended();
  expect(downloads).toEqual(['ghostpay-keystore.json']);
  expect(await readSellerVault(page) === null).toBe(true);
  const backup = await readFile(await file.path(), 'utf8');
  await page.close();

  // The reader verifies the public keys against the decrypted material independently of the app.
  const url = new URL('../../../scripts/recovery/stealth-export-recover.mjs', import.meta.url);
  const reader = await import(url.href) as ReferenceReader;
  const restored = await reader.decryptSellerKeystore(backup, backupPass);
  try {
    expect(restored.header.metaAddress).toBe(meta);
    expect(restored.header.signer).toBe(signer);
  } finally { reader.wipe(restored.spendingKey, restored.viewingKey); }
});
