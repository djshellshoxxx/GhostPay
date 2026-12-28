import { expect, type Page } from '@playwright/test';

export const ORIGIN = 'http://localhost:4173';

export async function acknowledgeBackupWaiver(page: Page): Promise<void> {
  const phrase = page.getByLabel(/To continue without a backup, type/);
  await expect(phrase).toBeVisible({ timeout: 60_000 });
  await phrase.fill('continue without backup');
  await page.getByRole('button', { name: 'Continue without a backup' }).click();
}

/**
 * Opens the app, generates seller keys in memory and returns the public meta-address. Fresh keys have no backup, so the
 * meta-address and Create invoice stay behind the backup gate (L1-01); these flows type its waiver.
 */
export async function generateKeys(page: Page): Promise<string> {
  await page.getByRole('navigation', { name: 'Main' }).getByRole('button', { name: 'Seller keys' }).click();
  await page.getByRole('button', { name: 'Generate new keys' }).click();
  await acknowledgeBackupWaiver(page);
  const meta = page.locator('code', { hasText: /^st:eth:0x/ });
  await expect(meta).toBeVisible();
  return (await meta.textContent()) ?? '';
}

export interface InvoiceOptions {
  readonly description?: string;
  readonly memo?: string;
  readonly tokenAddress?: string;
  /** Encrypts private fields with the key carried by the link (convenience only). */
  readonly encrypt?: boolean;
  /** Encrypts the entire invoice with an independently shared passphrase. */
  readonly passphrase?: string;
  /** Select a chain without a bundled E2E manifest when testing the disabled-deployment path. */
  readonly chainLabel?: string;
}

/** Fills the Create invoice form (fixed 0.5 token amount) and returns the invoice link. */
export async function createInvoice(page: Page, opts: InvoiceOptions = {}): Promise<string> {
  await page.getByRole('navigation', { name: 'Main' }).getByRole('button', { name: 'Create invoice' }).click();
  await page.getByLabel('Chain').selectOption({ label: opts.chainLabel ?? 'Base Sepolia' });
  if (opts.tokenAddress !== undefined) await page.getByLabel('Token', { exact: true }).selectOption(opts.tokenAddress);
  await page.getByLabel('Token amount').fill('0.5');
  await page.getByLabel('Item 1 description').fill(opts.description ?? 'Consulting');
  await page.getByLabel('Item 1 unit price').fill('50.00');
  if (opts.memo !== undefined) await page.getByLabel(/Memo/).fill(opts.memo);
  if (opts.encrypt === true) await page.getByLabel('Encrypt line items and memo with a key included in the link').check();
  if (opts.passphrase !== undefined) {
    await page.getByLabel('Protect the entire invoice with a passphrase').check();
    await page.getByLabel('Invoice passphrase (at least 14 characters)').fill(opts.passphrase);
    await page.getByLabel('Repeat invoice passphrase').fill(opts.passphrase);
  }
  await page.getByRole('button', { name: 'Create invoice link' }).click();
  const box = page.getByRole('textbox', { name: 'Link', exact: true });
  await expect(box).toBeVisible();
  const link = await box.inputValue();
  expect(link.startsWith(`${new URL(page.url()).origin}/#gpi=v1.`)).toBe(true);
  return link;
}

/** A genuine fresh page load of `url` (as when following a link), not a same-document hash change. */
export async function openFresh(page: Page, url: string): Promise<void> {
  await page.goto('about:blank');
  await page.goto(url);
}

/**
 * WebKit logs this exact CSP message for its own native `<select>` shadow tree under `style-src 'self'`.
 * Filtering ONLY this exact string on WebKit never weakens CSP checks on Chromium/Firefox or real app violations.
 */
export const WEBKIT_SELECT_CSP_MESSAGE =
  "Refused to apply a stylesheet because its hash, its nonce, or 'unsafe-inline' does not appear in the style-src directive of the Content Security Policy.";

export function isKnownWebKitSelectCspMessage(page: Page, text: string): boolean {
  return page.context().browser()?.browserType().name() === 'webkit' && text === WEBKIT_SELECT_CSP_MESSAGE;
}
