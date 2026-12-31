import { randomBytes } from 'node:crypto';
import { createInvoice, encodeFragment, signerPublicKeyHex, signInvoice } from '@ghostpay/invoice-schema';
import { expect, type App } from './app';

/** 32 random bytes that are a valid key of the curve. */
const key = (): string => `0f${randomBytes(31).toString('hex')}`;

/**
 * Loads new seller keys through the form of the app and gives the link of an invoice that they signed. The invoice form
 * of the app does not offer the local chain, so the invoice is made here with the same package and the same key.
 */
export async function loadKeysAndInvoice(app: App, amount: string): Promise<string> {
  const { page, say, chain } = app;
  const signing = key();
  await app.go('app.nav.seller');
  await page.getByText(say('sellerKeys.importHex'), { exact: true }).click();
  await page.getByLabel(say('sellerKeys.spendKey')).fill(key());
  await page.getByLabel(say('sellerKeys.viewKey')).fill(key());
  await page.getByLabel(say('sellerKeys.signKey.label')).fill(signing);
  await page.getByRole('button', { name: say('sellerKeys.loadKeys'), exact: true }).click();
  const meta = page.locator('code', { hasText: /^st:eth:0x/ }).first();
  await expect(meta).toBeVisible();
  const now = Math.floor(Date.now() / 1000);
  const signKey = Uint8Array.from(Buffer.from(signing, 'hex'));
  const [asset] = chain.config.assets;
  if (asset === undefined) throw new Error('no test token');
  const invoice = createInvoice({
    chainId: 31337, metaAddress: (await meta.innerText()).trim(), fiat: { currency: 'USD', minorUnits: '300' }, token: asset.address,
    amountPolicy: { mode: 'fixed_token', tokenAmount: String(chain.units(amount)) }, quote: { source: 'seller:fixed', timestamp: now, expiresAt: now + 3600, maxSlippageBps: 0 },
    expiresAt: now + 7200, lineItems: [{ description: 'Work', quantity: '1', unitMinorUnits: '300' }], tax: { rateBps: 0, minorUnits: '0' }, feePolicy: 'seller_pays', signer: signerPublicKeyHex(signKey),
  });
  return `${new URL(page.url()).origin}/${await encodeFragment(signInvoice(invoice, signKey), {})}`;
}

/** Payee: signs a request for the invoice and gives its text. */
export async function makeRequest(app: App, link: string): Promise<string> {
  const panel = app.region('request');
  await panel.getByLabel(app.x('invoice.label'), { exact: true }).fill(link);
  await panel.getByRole('button', { name: app.x('request.make'), exact: true }).click();
  const made = panel.locator('textarea[readonly]');
  await expect(made).toBeVisible();
  return made.inputValue();
}

/** Payer: opens a request together with its invoice. */
export async function openRequest(app: App, link: string, request: string): Promise<void> {
  const panel = app.region('pay');
  await panel.getByLabel(app.x('request.label'), { exact: true }).fill(request);
  await panel.getByLabel(app.x('invoice.label'), { exact: true }).fill(link);
  await panel.getByRole('button', { name: app.x('pay.open'), exact: true }).click();
}
