import { expect, test, type Browser, type Locator, type Page } from '@playwright/test';
import { readFileSync } from 'node:fs';
import { configureRpc, mockNetwork, stageVerifiedErc20Payment, TEST_USDC, type MockNetworkState } from './flowMocks';
import { generateKeys } from './helpers';

async function navigate(page: Page, view: 'create' | 'scan' | 'settings'): Promise<void> {
  const button = page.locator(`nav button[data-view="${view}"]`);
  await button.click();
  await expect(button).toHaveAttribute('aria-current', 'page');
  if (view === 'scan') await page.locator('section[aria-labelledby="scan-h"] select').first().selectOption('84532');
}

test('encrypted reconciliation keeps invoice identity through language changes and cancels import previews on lock', async ({ page }) => {
  await page.goto('/');
  await generateKeys(page);
  await navigate(page, 'create');
  await page.getByLabel('Chain', { exact: true }).selectOption({ label: 'Base Sepolia' });
  await page.getByLabel('Token amount', { exact: true }).fill('0.5');
  await page.getByLabel('Item 1 description').fill('Local matching fixture');
  await page.getByLabel('Item 1 unit price').fill('50.00');
  await page.getByRole('checkbox', { name: 'Register this invoice in my encrypted reconciliation vault for automatic local matching', exact: true }).check();
  await page.getByRole('button', { name: 'Create invoice link' }).click();
  await expect(page.getByText('Invoice registered in your encrypted reconciliation vault for local matching.', { exact: true })).toBeVisible();

  await navigate(page, 'scan');
  const ledger = page.locator('.reconciliation-ledger');
  await ledger.getByRole('button', { name: 'Unlock encrypted reconciliation vault', exact: true }).click();
  const invoice = ledger.locator('li.card').filter({ has: page.getByRole('button', { name: 'Remove registration', exact: true }) });
  await expect(invoice).toHaveCount(1);
  const digest = await invoice.locator('code').innerText();
  const meaning = await invoice.locator(':scope > p.hint').innerText();
  expect(digest).toMatch(/^0x[0-9a-f]{64}$/);
  expect(meaning).toContain('No linked observation.');

  const download = page.waitForEvent('download');
  await ledger.getByRole('button', { name: 'Export encrypted reconciliation backup', exact: true }).click();
  const backup = readFileSync(await (await download).path(), 'utf8');
  expect(backup).not.toContain(digest);
  const file = { name: 'reconciliation.json', mimeType: 'application/json', buffer: Buffer.from(backup) };
  const backupInput = ledger.getByLabel('Encrypted reconciliation backup', { exact: true });
  const backupFile = ledger.getByLabel('Encrypted reconciliation backup file', { exact: true });
  const activate = ledger.getByRole('button', { name: 'Activate previewed historical records', exact: true });
  await backupInput.fill('{"privateDiagnostic":"DO-NOT-RENDER"}');
  await ledger.getByRole('button', { name: 'Preview encrypted backup', exact: true }).click();
  await expect(ledger.getByRole('alert')).toBeVisible();
  await expect(ledger.getByRole('alert')).not.toContainText('DO-NOT-RENDER');
  await expect(activate).toHaveCount(0);

  await backupFile.setInputFiles(file);
  await expect(backupInput).toHaveValue(backup);
  await ledger.getByRole('button', { name: 'Preview encrypted backup', exact: true }).click();
  await expect(activate).toBeVisible();
  // Picking the identical file again must invalidate the old approval preview and allow a fresh preview.
  await backupFile.setInputFiles(file);
  await expect(activate).toHaveCount(0);
  await ledger.getByRole('button', { name: 'Preview encrypted backup', exact: true }).click();
  await expect(activate).toBeVisible();
  await ledger.getByRole('button', { name: 'Lock reconciliation vault', exact: true }).click();
  await expect(activate).toHaveCount(0);
  await ledger.getByRole('button', { name: 'Unlock encrypted reconciliation vault', exact: true }).click();
  await expect(backupInput).toHaveValue('');
  await expect(invoice.locator('code')).toHaveText(digest);

  await navigate(page, 'settings');
  await page.getByLabel('Language', { exact: true }).selectOption('es');
  await expect(page.locator('html')).toHaveAttribute('lang', 'es');
  await navigate(page, 'scan');
  await expect(ledger.getByRole('heading', { name: 'Conciliación local de pagos', exact: true })).toBeVisible();
  // Consent and payment status deliberately retain reviewed English in machine-drafted locales.
  await ledger.getByRole('button', { name: 'Unlock encrypted reconciliation vault', exact: true }).click();
  await expect(invoice.locator('code')).toHaveText(digest);
  await expect(invoice.locator(':scope > p.hint')).toHaveText(meaning);
  await expect(ledger.getByLabel('Buscar registros locales', { exact: true })).toBeVisible();

  await navigate(page, 'settings');
  await page.getByLabel('Idioma', { exact: true }).selectOption('ar');
  await expect(page.locator('html')).toHaveAttribute('dir', 'rtl');
  await navigate(page, 'scan');
  await ledger.getByRole('button', { name: 'Unlock encrypted reconciliation vault', exact: true }).click();
  await expect(invoice.locator('code')).toHaveText(digest);
  await expect(invoice.locator(':scope > p.hint')).toHaveText(meaning);
  await backupInput.fill(backup);
  await expect(backupInput).toHaveAttribute('dir', 'ltr');
  await ledger.getByRole('button', { name: 'Preview encrypted backup', exact: true }).click();
  await expect(activate).toBeVisible();
  await page.reload();
  await expect(page.locator('html')).toHaveAttribute('lang', 'ar');
  // These keys were memory-only: reloading must show the no-keys view, not an unlocked ledger.
  const scanRoute = page.locator('nav button[data-view="scan"]');
  await scanRoute.click();
  await expect(scanRoute).toHaveAttribute('aria-current', 'page');
  const scan = page.locator('section[aria-labelledby="scan-h"]');
  await expect(scan.getByRole('note')).toContainText('قم أولاً بتحميل مفاتيح البائع أو إنشائها.');
  await expect(scan.locator('select')).toHaveCount(0);
  await expect(ledger).toHaveCount(0);
  await expect(activate).toHaveCount(0);
});

const KEYSTORE_PASS = 'restored-link-synthetic-passphrase';
const RESTORED_LINK = 'A restored backup already links each candidate invoice to another payment that this vault has not verified. Scan the block of each linked payment again before matching.';

/** A browser profile of its own, with a mock chain that only this test controls. */
async function profile(browser: Browser, chain: MockNetworkState): Promise<Page> {
  const context = await browser.newContext({ acceptDownloads: true, serviceWorkers: 'block' });
  await mockNetwork(context, chain);
  const page = await context.newPage();
  await configureRpc(page);
  await page.goto('/');
  return page;
}

async function exportKeystore(page: Page): Promise<string> {
  await page.getByRole('navigation', { name: 'Main' }).getByRole('button', { name: 'Seller keys' }).click();
  const keys = page.locator('section[aria-labelledby="keys-h"]');
  await keys.getByLabel('Passphrase (at least 14 characters)', { exact: true }).fill(KEYSTORE_PASS);
  await keys.getByLabel('Repeat passphrase', { exact: true }).fill(KEYSTORE_PASS);
  const stepUp = keys.locator('input[name="ghostpay-step-up-export"]');
  if (await stepUp.isVisible()) await stepUp.fill(KEYSTORE_PASS);
  const download = page.waitForEvent('download', { timeout: 60_000 });
  await keys.getByRole('button', { name: 'Download encrypted keystore' }).click();
  return readFileSync(await (await download).path(), 'utf8');
}

async function importKeystore(page: Page, keystore: string): Promise<void> {
  await page.getByRole('navigation', { name: 'Main' }).getByRole('button', { name: 'Seller keys' }).click();
  const keys = page.locator('section[aria-labelledby="keys-h"]');
  const file = keys.getByLabel('Keystore file', { exact: true });
  if (!(await file.isVisible())) await keys.getByText('Import an encrypted keystore', { exact: true }).click();
  await file.setInputFiles({ name: 'ghostpay-keystore.json', mimeType: 'application/json', buffer: Buffer.from(keystore, 'utf8') });
  await keys.getByLabel('Passphrase', { exact: true }).fill(KEYSTORE_PASS);
  await keys.getByRole('button', { name: 'Decrypt and load' }).click();
  await expect(keys.locator('code', { hasText: /^st:eth:0x/ })).toBeVisible({ timeout: 60_000 });
}

async function scanFromStart(page: Page, payments: number): Promise<void> {
  // A later scan would otherwise resume past the block that has to be read again.
  const resume = page.getByLabel('Resume from checkpoint');
  if (await resume.isVisible()) await resume.uncheck();
  await page.getByLabel('Start block').fill('0');
  await page.getByRole('button', { name: 'Start scan' }).click();
  await expect(page.getByText(new RegExp(`Finished\\. \\d+ announcements checked, ${String(payments)} payments found\\.`))).toBeVisible();
}

async function activateBackup(ledger: Locator, backup: string): Promise<void> {
  await ledger.getByLabel('Encrypted reconciliation backup', { exact: true }).fill(backup);
  await ledger.getByRole('button', { name: 'Preview encrypted backup', exact: true }).click();
  const activate = ledger.getByRole('button', { name: 'Activate previewed historical records', exact: true });
  await activate.click();
  await expect(activate).toHaveCount(0);
  // The button leaves before the ledger has reloaded. The export control stays disabled until it has.
  await expect(ledger.getByRole('button', { name: 'Export encrypted reconciliation backup', exact: true })).toBeEnabled();
}

test('a backup restored into a fresh profile reserves its invoice until the original payment is scanned again', async ({ browser }) => {
  // Three keystore-backed pages (seller, restored profile and its second tab).
  test.setTimeout(240_000);
  const sellerChain: MockNetworkState = {};
  const restoreChain: MockNetworkState = {};
  const seller = await profile(browser, sellerChain);
  const fresh = await profile(browser, restoreChain);
  try {
    const meta = await generateKeys(seller);
    const keystore = await exportKeystore(seller);
    await navigate(seller, 'create');
    await seller.getByLabel('Chain', { exact: true }).selectOption({ label: 'Base Sepolia' });
    await seller.getByLabel('Token', { exact: true }).selectOption(TEST_USDC);
    await seller.getByLabel('Token amount', { exact: true }).fill('1');
    await seller.getByLabel('Who pays the 0.25 % checkout fee').selectOption('payer_pays');
    await seller.getByLabel('Item 1 description').fill('Restore fixture');
    await seller.getByLabel('Item 1 unit price').fill('1.00');
    await seller.getByRole('checkbox', { name: 'Register this invoice in my encrypted reconciliation vault for automatic local matching', exact: true }).check();
    await seller.getByRole('button', { name: 'Create invoice link' }).click();
    await expect(seller.getByText('Invoice registered in your encrypted reconciliation vault for local matching.', { exact: true })).toBeVisible();

    // The first payment is scanned, confirmed for the invoice and backed up.
    const now = Math.floor(Date.now() / 1000);
    sellerChain.blockTimestamp = now;
    restoreChain.blockTimestamp = now;
    stageVerifiedErc20Payment(sellerChain, meta, 120);
    await navigate(seller, 'scan');
    await scanFromStart(seller, 1);
    const sellerLedger = seller.locator('.reconciliation-ledger');
    await sellerLedger.getByRole('button', { name: 'Unlock encrypted reconciliation vault', exact: true }).click();
    await sellerLedger.getByRole('button', { name: 'Confirm proposed invoice match', exact: true }).click();
    await expect(sellerLedger.getByText(/Linked to a verified observation\./)).toBeVisible();
    const download = seller.waitForEvent('download');
    await sellerLedger.getByRole('button', { name: 'Export encrypted reconciliation backup', exact: true }).click();
    const backup = readFileSync(await (await download).path(), 'utf8');

    // A fresh profile restores it, then sees only a second payment of the same amount.
    await importKeystore(fresh, keystore);
    await navigate(fresh, 'scan');
    const ledger = fresh.locator('.reconciliation-ledger');
    await ledger.getByRole('button', { name: 'Unlock encrypted reconciliation vault', exact: true }).click();
    await activateBackup(ledger, backup);
    const historical = ledger.getByText('Imported historical observation', { exact: false });
    const oneRecord = ledger.getByText('1 stored record in the current seller and chain scope.', { exact: true });
    await expect(historical).toBeVisible();
    stageVerifiedErc20Payment(restoreChain, meta, 130);
    await scanFromStart(fresh, 1);
    await expect(ledger.getByText(RESTORED_LINK, { exact: false })).toBeVisible();
    await expect(ledger.getByRole('button', { name: 'Confirm proposed invoice match', exact: true })).toHaveCount(0);
    await expect(ledger.getByText(/Linked to a verified observation\./)).toHaveCount(0);

    // Activating the same backup again neither duplicates the restored record nor releases its hold.
    await activateBackup(ledger, backup);
    await expect(historical).toHaveCount(1);
    await expect(oneRecord).toBeVisible();
    await expect(ledger.getByText(RESTORED_LINK, { exact: false })).toBeVisible();
    await expect(ledger.getByRole('button', { name: 'Confirm proposed invoice match', exact: true })).toHaveCount(0);

    // A second tab of the restored profile sees the same stored hold on the second payment.
    const tab = await fresh.context().newPage();
    await configureRpc(tab);
    await tab.goto('/');
    await importKeystore(tab, keystore);
    await navigate(tab, 'scan');
    await scanFromStart(tab, 1);
    const tabLedger = tab.locator('.reconciliation-ledger');
    await tabLedger.getByRole('button', { name: 'Unlock encrypted reconciliation vault', exact: true }).click();
    await expect(tabLedger.getByText(RESTORED_LINK, { exact: false })).toBeVisible();
    await expect(tabLedger.getByRole('button', { name: 'Confirm proposed invoice match', exact: true })).toHaveCount(0);
    await expect(tabLedger.getByText(/Linked to a verified observation\./)).toHaveCount(0);

    // Scanning the original payment's block revalidates the restored link; the second payment stays unlinked.
    const original = sellerChain.evidence!;
    restoreChain.logs!.push(...sellerChain.logs!);
    for (const [hash, evidence] of original) restoreChain.evidence!.set(hash, evidence);
    await scanFromStart(fresh, 2);
    await expect(ledger.getByText(/Linked to a verified observation\./)).toBeVisible();
    await expect(ledger.getByText(RESTORED_LINK, { exact: false })).toHaveCount(0);
    await expect(ledger.getByRole('button', { name: 'Confirm proposed invoice match', exact: true })).toHaveCount(0);

    // The second tab follows the revalidation, and the same backup activated once more changes nothing.
    await expect(tabLedger.getByText(/Linked to a verified observation\./)).toBeVisible();
    await expect(tabLedger.getByText(RESTORED_LINK, { exact: false })).toHaveCount(0);
    await activateBackup(ledger, backup);
    await expect(oneRecord).toBeVisible();
    await expect(historical).toHaveCount(0);
    await expect(ledger.getByText(/Linked to a verified observation\./)).toBeVisible();
    await expect(ledger.getByText(RESTORED_LINK, { exact: false })).toHaveCount(0);
    await expect(ledger.getByRole('button', { name: 'Confirm proposed invoice match', exact: true })).toHaveCount(0);
  } finally {
    await seller.context().close();
    await fresh.context().close();
  }
});
