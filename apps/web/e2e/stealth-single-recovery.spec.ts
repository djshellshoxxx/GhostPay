import { expect, test, type Locator, type Page } from '@playwright/test';
import { createStealthExportApi } from '@ghostpay/ux-vault/portable';
import { ORIGIN } from './helpers';
import { VECTORS, countDownloads, leaksOf, nav, recordLeaks } from './stealthExportFixtures';

// Spec 18 flow 4 and acceptance item 2, closing the gaps in docs/engineering/RECOVERY_QUALIFICATION_20261203.md:
// a scope "single" encrypted keypair opens in a brand-new browser context with empty storage and no network beyond the
// app origin, and every committed invalid vector plus malformed files are refused there without showing a key.

test.setTimeout(300_000);
const codec = createStealthExportApi();
type Invalid = { readonly id: string; readonly note: string; readonly format: string; readonly passphrase?: string; readonly text: string };
const INVALID = (VECTORS as unknown as { invalid: readonly Invalid[] }).invalid;
const SINGLE = VECTORS.files.single.text;

async function openExportFile(page: Page, text: string, passphrase: string): Promise<Locator> {
  await nav(page).getByRole('button', { name: 'Seller keys', exact: true }).click();
  const open = page.getByTestId('stealth-export-open');
  await expect(open.getByRole('heading', { name: 'Open a stealth key export' })).toBeVisible();
  await open.getByLabel('Stealth key export file').setInputFiles({ name: 'export.json', mimeType: 'application/json', buffer: Buffer.from(text, 'utf8') });
  await open.getByLabel('Export file passphrase').fill(passphrase);
  await open.getByTestId('stealth-export-open-submit').click();
  return open;
}
async function expectRefused(open: Locator): Promise<void> {
  await expect(open.getByRole('alert')).toBeVisible({ timeout: 60_000 });
  await expect(open.getByTestId('stealth-export-open-keypair')).toHaveCount(0);
  await expect(open.getByTestId('stealth-export-open-master')).toHaveCount(0);
}

test('a fresh browser opens a single-payment keypair and refuses every invalid or malformed export without showing a key', async ({ browser }) => {
  const fresh = await browser.newContext();
  try {
    await fresh.route('**/*', (route) => (new URL(route.request().url()).origin === ORIGIN ? route.continue() : route.abort()));
    const page = await fresh.newPage();
    const recorder = await recordLeaks(fresh, page);
    await page.goto('/');
    expect(await page.evaluate(async () => ({ local: localStorage.length, session: sessionStorage.length, dbs: (await indexedDB.databases()).length })))
      .toEqual({ local: 0, session: 0, dbs: 0 });
    const downloads = countDownloads(page);

    // Every committed invalid vector (wrong passphrase, wrong key, out-of-range or non-canonical body, cross-domain AAD).
    expect(INVALID.length).toBeGreaterThanOrEqual(10);
    for (const bad of INVALID) await expectRefused(await openExportFile(page, bad.text, bad.passphrase ?? VECTORS.passphrase));

    // Malformed files: not JSON, truncated JSON, an unknown format, and a single file whose scheme id was changed.
    const header = JSON.parse(SINGLE) as Record<string, unknown>;
    for (const text of ['not json', SINGLE.slice(0, SINGLE.length / 2), JSON.stringify({ ...header, format: 'ghostpay-stealth-unknown-v9' }),
      JSON.stringify({ ...header, version: 2 })])
      await expectRefused(await openExportFile(page, text, VECTORS.passphrase));

    // The authentic single-payment file opens with its count, scope and checked address.
    const address = codec.inspectPaymentKeys(SINGLE).payments[0]!.stealthAddress;
    const open = await openExportFile(page, SINGLE, VECTORS.passphrase);
    const result = open.getByTestId('stealth-export-open-keypair');
    await expect(result).toBeVisible({ timeout: 60_000 });
    await expect(result).toContainText('1 payment key');
    await expect(result).toContainText('chain ID 11155111');
    await expect(result.locator('code', { hasText: address })).toBeVisible();
    await open.getByRole('button', { name: 'Close the export and wipe its keys' }).click();
    await expect(result).toHaveCount(0);

    // Nothing downloaded without a gesture, and no key or passphrase reached requests, storage, console or the page.
    expect(downloads.names).toEqual([]);
    const observed = [...recorder.seen, ...(await recorder.snapshot()), await page.content()];
    const keys = (VECTORS as unknown as { announcements: readonly { expected: { privateKey: string } }[] }).announcements
      .map((a) => a.expected.privateKey.toLowerCase());
    expect(keys.length).toBeGreaterThan(0);
    expect(leaksOf(observed, [...keys, VECTORS.seller.spendingPrivateKey, VECTORS.seller.viewingPrivateKey, VECTORS.passphrase]).length).toBe(0);
  } finally {
    await fresh.close();
  }
});
