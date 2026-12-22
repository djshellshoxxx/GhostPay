import { readFileSync } from 'node:fs';
import { expect, test, type Page } from '@playwright/test';
import { generateKeys } from './helpers';

const KEYSTORE_PASS = 'c09-reconcile-multi-tab-passphrase';

async function navigate(page: Page, view: 'create' | 'scan'): Promise<void> {
  const button = page.locator(`nav button[data-view="${view}"]`);
  await button.click();
  await expect(button).toHaveAttribute('aria-current', 'page');
  if (view === 'scan') {
    await page.locator('section[aria-labelledby="scan-h"] select').first().selectOption('84532');
  }
}

async function exportKeystoreBackup(page: Page, passphrase: string): Promise<string> {
  await page.getByRole('navigation', { name: 'Main' }).getByRole('button', { name: 'Seller keys' }).click();
  const keysView = page.locator('section[aria-labelledby="keys-h"]');
  await expect(keysView).toBeVisible();
  await keysView.getByLabel('Passphrase (at least 14 characters)', { exact: true }).fill(passphrase);
  await keysView.getByLabel('Repeat passphrase', { exact: true }).fill(passphrase);
  const stepUp = keysView.locator('input[name="ghostpay-step-up-export"]');
  if (await stepUp.isVisible()) await stepUp.fill(passphrase);
  const downloadPromise = page.waitForEvent('download', { timeout: 60_000 });
  await keysView.getByRole('button', { name: 'Download encrypted keystore' }).click();
  const downloaded = await downloadPromise;
  const filePath = await downloaded.path();
  await expect(keysView.getByText(/^Encrypted keystore downloaded\./)).toBeVisible({ timeout: 60_000 });
  return readFileSync(filePath, 'utf8');
}

async function importKeystoreBackup(page: Page, backupJson: string, passphrase: string): Promise<void> {
  await page.getByRole('navigation', { name: 'Main' }).getByRole('button', { name: 'Seller keys' }).click();
  const keysView = page.locator('section[aria-labelledby="keys-h"]');
  const fileInput = keysView.getByLabel('Keystore file', { exact: true });
  if (!(await fileInput.isVisible())) {
    await keysView.getByText('Import an encrypted keystore', { exact: true }).click();
  }
  await fileInput.setInputFiles({
    name: 'ghostpay-keystore.json',
    mimeType: 'application/json',
    buffer: Buffer.from(backupJson, 'utf8'),
  });
  await keysView.getByLabel('Passphrase', { exact: true }).fill(passphrase);
  await keysView.getByRole('button', { name: 'Decrypt and load' }).click();
  await expect(keysView.locator('code', { hasText: /^st:eth:0x/ })).toBeVisible({ timeout: 60_000 });
}

test('encrypted reconciliation keeps ciphertext-only IDB, refuses tampered/wrong-scope backups, and clears previews on lock/reload', async ({ page }) => {
  await page.goto('/');
  await generateKeys(page);

  await navigate(page, 'create');
  await page.getByLabel('Chain', { exact: true }).selectOption({ label: 'Base Sepolia' });
  await page.getByLabel('Token amount', { exact: true }).fill('0.5');
  await page.getByLabel('Item 1 description').fill('C09 invoice confidentiality fixture');
  await page.getByLabel('Item 1 unit price').fill('50.00');
  await page.getByRole('checkbox', { name: 'Register this invoice in my encrypted reconciliation vault for automatic local matching', exact: true }).check();
  await page.getByRole('button', { name: 'Create invoice link' }).click();
  await expect(page.getByText('Invoice registered in your encrypted reconciliation vault for local matching.', { exact: true })).toBeVisible();

  await navigate(page, 'scan');
  const ledger = page.locator('.reconciliation-ledger');
  await ledger.getByRole('button', { name: 'Unlock encrypted reconciliation vault', exact: true }).click();
  const invoiceCard = ledger.locator('li.card').filter({ has: page.getByRole('button', { name: 'Remove registration', exact: true }) });
  await expect(invoiceCard).toHaveCount(1);
  const digest = await invoiceCard.locator('code').innerText();
  expect(digest).toMatch(/^0x[0-9a-f]{64}$/);

  const storageAudit = await page.evaluate(async () => {
    const idbEntries = await new Promise<{ key: string; value: unknown }[]>((resolve, reject) => {
      const req = indexedDB.open('ghostpay-reconciliation-encrypted', 1);
      req.onerror = () => reject(new Error('idb-open-failed'));
      req.onsuccess = () => {
        const db = req.result;
        const tx = db.transaction('vaults', 'readonly');
        const store = tx.objectStore('vaults');
        const out: { key: string; value: unknown }[] = [];
        const cursorReq = store.openCursor();
        cursorReq.onsuccess = () => {
          const cursor = cursorReq.result;
          if (cursor) {
            const keyText = typeof cursor.key === 'string' ? cursor.key : JSON.stringify(cursor.key);
            out.push({ key: keyText, value: cursor.value });
            cursor.continue();
          }
        };
        tx.oncomplete = () => {
          db.close();
          resolve(out);
        };
        tx.onerror = () => reject(new Error('idb-tx-failed'));
      };
    });
    return {
      idbEntries,
      localStorageKeys: Object.keys(localStorage),
      localStorageDump: JSON.stringify(localStorage),
      sessionStorageDump: JSON.stringify(sessionStorage),
    };
  });

  // The private scan journal shares this database; its slots (checkpoint ciphertext or a content-free tombstone) are
  // audited for plaintext below. Exactly one reconciliation vault must remain.
  const scanSlots = storageAudit.idbEntries.filter((entry) => entry.key.startsWith('ghostpay.scan.checkpoint.v5.'));
  const vaultEntries = storageAudit.idbEntries.filter((entry) => !entry.key.startsWith('ghostpay.scan.checkpoint.v5.'));
  for (const slot of scanSlots) {
    expect(typeof slot.value).toBe('string');
    expect(slot.value as string).not.toContain(digest.slice(2));
    expect(slot.value as string).not.toContain('C09 invoice confidentiality fixture');
  }
  expect(vaultEntries).toHaveLength(1);
  const rawStored = vaultEntries[0]!.value;
  expect(typeof rawStored).toBe('string');
  const storedString = rawStored as string;
  const parsedEnvelope = JSON.parse(storedString) as { format: string; version: number; chainId: number; ciphertext: string };
  expect(parsedEnvelope.format).toBe('ghostpay-reconciliation');
  expect(parsedEnvelope.version).toBe(1);
  expect(parsedEnvelope.chainId).toBe(84532);
  expect(storedString).not.toContain(digest.slice(2));
  expect(storedString).not.toContain('C09 invoice confidentiality fixture');
  expect(storedString).not.toContain('"invoices"');
  expect(storageAudit.localStorageKeys).not.toContain('ghostpay.reconciliation.records.v1');
  expect(storageAudit.localStorageKeys).not.toContain('ghostpay.reconciliation.enabled.v1');
  expect(storageAudit.localStorageDump).not.toContain(digest.slice(2));
  expect(storageAudit.sessionStorageDump).not.toContain(digest.slice(2));

  const downloadPromise = page.waitForEvent('download');
  await ledger.getByRole('button', { name: 'Export encrypted reconciliation backup', exact: true }).click();
  const validBackup = readFileSync(await (await downloadPromise).path(), 'utf8');
  const envelopeObj = JSON.parse(validBackup) as { ciphertext: string; chainId: number };

  const flippedCipher = `${envelopeObj.ciphertext.startsWith('0') ? '1' : '0'}${envelopeObj.ciphertext.slice(1)}`;
  const invalidInputs = [
    JSON.stringify({ ...envelopeObj, ciphertext: flippedCipher }),
    JSON.stringify({ ...envelopeObj, chainId: 11155111 }),
    '{"privateDiagnostic":"DO-NOT-LEAK"}',
  ];
  const backupInput = ledger.getByLabel('Encrypted reconciliation backup', { exact: true });
  const previewBtn = ledger.getByRole('button', { name: 'Preview encrypted backup', exact: true });
  const activateBtn = ledger.getByRole('button', { name: 'Activate previewed historical records', exact: true });

  for (const badBackup of invalidInputs) {
    await backupInput.fill(badBackup);
    await previewBtn.click();
    await expect(ledger.getByRole('alert')).toBeVisible();
    await expect(ledger.getByRole('alert')).not.toContainText('DO-NOT-LEAK');
    await expect(activateBtn).toHaveCount(0);
  }

  await backupInput.fill(validBackup);
  await previewBtn.click();
  await expect(activateBtn).toBeVisible();
  await ledger.getByRole('button', { name: 'Lock reconciliation vault', exact: true }).click();
  await expect(activateBtn).toHaveCount(0);
  await expect(ledger).not.toContainText(digest);

  await ledger.getByRole('button', { name: 'Unlock encrypted reconciliation vault', exact: true }).click();
  page.once('dialog', (dialog) => {
    void dialog.accept();
  });
  await invoiceCard.getByRole('button', { name: 'Remove registration', exact: true }).click();
  await expect(invoiceCard).toHaveCount(0);

  await backupInput.fill(validBackup);
  await previewBtn.click();
  await expect(activateBtn).toBeVisible();
  await activateBtn.click();
  await expect(invoiceCard).toHaveCount(1);
  await expect(invoiceCard.locator('code')).toHaveText(digest);

  await ledger.getByRole('button', { name: 'Lock reconciliation vault', exact: true }).click();
  await ledger.getByRole('button', { name: 'Unlock encrypted reconciliation vault', exact: true }).click();
  await expect(invoiceCard.locator('code')).toHaveText(digest);

  await page.reload();
  const scanBtn = page.locator('nav button[data-view="scan"]');
  await scanBtn.click();
  await expect(page.locator('.reconciliation-ledger')).toHaveCount(0);
});

test('multi-tab BroadcastChannel synchronizes encrypted reconciliation mutations and clears visible history on lock', async ({ browser }) => {
  test.setTimeout(180_000);
  const context = await browser.newContext({ acceptDownloads: true });
  const page1 = await context.newPage();
  const page2 = await context.newPage();

  try {
    await page1.goto('/');
    await generateKeys(page1);
    const keystore = await exportKeystoreBackup(page1, KEYSTORE_PASS);

    await navigate(page1, 'create');
    await page1.getByLabel('Chain', { exact: true }).selectOption({ label: 'Base Sepolia' });
    await page1.getByLabel('Token amount', { exact: true }).fill('0.5');
    await page1.getByLabel('Item 1 description').fill('C09 cross-tab fixture');
    await page1.getByLabel('Item 1 unit price').fill('50.00');
    await page1.getByRole('checkbox', { name: 'Register this invoice in my encrypted reconciliation vault for automatic local matching', exact: true }).check();
    await page1.getByRole('button', { name: 'Create invoice link' }).click();
    await expect(page1.getByText('Invoice registered in your encrypted reconciliation vault for local matching.', { exact: true })).toBeVisible();

    await navigate(page1, 'scan');
    const ledger1 = page1.locator('.reconciliation-ledger');
    await ledger1.getByRole('button', { name: 'Unlock encrypted reconciliation vault', exact: true }).click();
    const cards1 = ledger1.locator('li.card').filter({ has: page1.getByRole('button', { name: 'Remove registration', exact: true }) });
    await expect(cards1).toHaveCount(1);
    const digest = await cards1.locator('code').innerText();

    await page2.goto('/');
    await importKeystoreBackup(page2, keystore, KEYSTORE_PASS);
    await navigate(page2, 'scan');
    const ledger2 = page2.locator('.reconciliation-ledger');
    await ledger2.getByRole('button', { name: 'Unlock encrypted reconciliation vault', exact: true }).click();
    const cards2 = ledger2.locator('li.card').filter({ has: page2.getByRole('button', { name: 'Remove registration', exact: true }) });
    await expect(cards2).toHaveCount(1);
    await expect(cards2.locator('code')).toHaveText(digest);

    page1.once('dialog', (dialog) => {
      void dialog.accept();
    });
    await cards1.getByRole('button', { name: 'Remove registration', exact: true }).click();
    await expect(cards1).toHaveCount(0);
    await expect(cards2).toHaveCount(0);

    await ledger2.getByRole('button', { name: 'Lock reconciliation vault', exact: true }).click();
    await expect(ledger2).not.toContainText(digest);
  } finally {
    await context.close();
  }
});
