import { expect, test, type Page } from '@playwright/test';
import { decodeBase64Url, encodeBase64Url } from '@ghostpay/invoice-schema';
import { FAKE_FEE_RECIPIENT, FAKE_ROUTER } from '../src/test/fakeManifest';
import { RPC, configureRpc, mockNetwork } from './flowMocks';
import { ORIGIN, generateKeys, openFresh } from './helpers';

const WEI_PER_ETH = 10n ** 18n;
const ROUTER_BPS = 25n;
const BPS_DENOM = 10_000n;

function netOf(gross: bigint): bigint {
  return gross - (gross * ROUTER_BPS) / BPS_DENOM;
}

function grossForNetOracle(net: bigint): bigint {
  const denom = BPS_DENOM - ROUTER_BPS;
  let g = ((net - 1n) * BPS_DENOM) / denom + 1n;
  while (netOf(g) < net) g += 1n;
  expect(netOf(g)).toBeGreaterThanOrEqual(net);
  expect(netOf(g - 1n)).toBeLessThan(net);
  return g;
}

function formatWeiExact(wei: bigint): string {
  const whole = wei / WEI_PER_ETH;
  const frac = (wei % WEI_PER_ETH).toString().padStart(18, '0').replace(/0+$/, '');
  return frac === '' ? whole.toString() : `${whole.toString()}.${frac}`;
}

async function createFixedInvoice(page: Page, feePolicy: 'seller_pays' | 'payer_pays', tokenAmount = '0.5'): Promise<string> {
  await page.getByRole('navigation', { name: 'Main' }).getByRole('button', { name: 'Create invoice' }).click();
  await page.getByLabel('Chain').selectOption({ label: 'Base Sepolia' });
  await page.getByLabel('Token amount').fill(tokenAmount);
  await page.getByLabel('Who pays the 0.25 % checkout fee').selectOption(feePolicy);
  await page.getByLabel('Item 1 description').fill('Consulting');
  await page.getByLabel('Item 1 unit price').fill('50.00');
  await page.getByRole('button', { name: 'Create invoice link' }).click();
  const box = page.getByRole('textbox', { name: 'Link', exact: true });
  await expect(box).toBeVisible();
  const link = await box.inputValue();
  expect(link.startsWith(`${ORIGIN}/#gpi=v1.`)).toBe(true);
  return link;
}

async function assertOutputsVisible(page: Page): Promise<void> {
  await expect(page.getByRole('textbox', { name: 'Link', exact: true })).toBeVisible();
  await expect(page.getByRole('img', { name: 'QR code containing the invoice link' })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Download invoice link (.txt)' })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Download payment request' })).toBeVisible();
}

async function assertOutputsCleared(page: Page): Promise<void> {
  await expect(page.getByRole('textbox', { name: 'Link', exact: true })).toHaveCount(0);
  await expect(page.getByRole('img', { name: 'QR code containing the invoice link' })).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Download invoice link (.txt)' })).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Download payment request' })).toHaveCount(0);
}

test.describe('C05 signed invoices, exact amounts and ordinary fees', () => {
  test('renders exact 0.25% fee arithmetic and fee recipient disclosure across seller_pays and payer_pays', async ({ page, context }) => {
    await mockNetwork(context, {});
    await configureRpc(page);
    await page.goto('/');
    await generateKeys(page);

    const sellerPaysLink = await createFixedInvoice(page, 'seller_pays', '0.5');
    await page.getByRole('navigation', { name: 'Main' }).getByRole('button', { name: 'Seller keys' }).click();
    const payerPaysLink = await createFixedInvoice(page, 'payer_pays', '0.5');

    const baseWei = WEI_PER_ETH / 2n; // 0.5 ETH
    const cases: readonly { readonly link: string; readonly label: string; readonly gross: bigint; readonly net: bigint }[] = [
      {
        link: sellerPaysLink,
        label: 'Seller (deducted from the amount)',
        gross: baseWei,
        net: netOf(baseWei),
      },
      {
        link: payerPaysLink,
        label: 'You (added on top)',
        gross: grossForNetOracle(baseWei),
        net: baseWei,
      },
    ];

    for (const c of cases) {
      const fee = c.gross - c.net;
      expect(fee).toBe((c.gross * ROUTER_BPS) / BPS_DENOM);

      await openFresh(page, c.link);
      await expect(page.getByRole('heading', { name: 'Review payment', exact: true })).toBeVisible();
      await expect(page.getByText('Fixed: 0.5 ETH', { exact: true })).toBeVisible();
      await expect(page.getByText('Who pays the checkout fee', { exact: true }).locator('+ dd')).toHaveText(c.label);

      const amounts = page.locator('dl.amounts');
      await expect(amounts).toBeVisible();
      await expect(amounts.getByText('You pay (gross)', { exact: true }).locator('+ dd')).toHaveText(`${formatWeiExact(c.gross)} ETH`);
      await expect(amounts.getByText('Checkout fee (0.25 %)', { exact: true }).locator('+ dd')).toHaveText(`${formatWeiExact(fee)} ETH`);
      await expect(amounts.getByText('Seller receives (net)', { exact: true }).locator('+ dd')).toHaveText(`${formatWeiExact(c.net)} ETH`);
      await expect(amounts.getByText('Contract (router)', { exact: true }).locator('+ dd')).toHaveText(new RegExp(`^${FAKE_ROUTER}$`, 'i'));
      await expect(amounts.getByText('Fee recipient', { exact: true }).locator('+ dd')).toHaveText(new RegExp(`^${FAKE_FEE_RECIPIENT}$`, 'i'));

      const disclosure = page.locator('p.fee-disclosure');
      await expect(disclosure).toBeVisible();
      await expect(disclosure).toContainText('0.25');
      await expect(disclosure).toContainText(new RegExp(FAKE_FEE_RECIPIENT, 'i'));
    }
  });

  test('invalidates signed link, QR and downloads immediately on amount or fee-policy edits (G03-D1)', async ({ page, context }) => {
    await mockNetwork(context, {});
    await page.goto('/');
    await generateKeys(page);
    await createFixedInvoice(page, 'seller_pays', '0.5');
    await assertOutputsVisible(page);

    await page.getByLabel('Token amount').fill('0.75');
    await assertOutputsCleared(page);

    await page.getByRole('button', { name: 'Create invoice link' }).click();
    await assertOutputsVisible(page);

    await page.getByLabel('Who pays the 0.25 % checkout fee').selectOption('payer_pays');
    await assertOutputsCleared(page);
  });

  test('fails closed on uppercase #GPI=V1. link paste and tampered invoice amount', async ({ page, context }) => {
    await mockNetwork(context, {});
    await configureRpc(page);
    await page.goto('/');
    await generateKeys(page);
    const validLink = await createFixedInvoice(page, 'payer_pays', '0.5');

    // 1. Uppercase fragment prefix pasted in Pay view must fail closed.
    const upperLink = validLink.replace('/#gpi=v1.', '/#GPI=V1.');
    await page.getByRole('navigation', { name: 'Main' }).getByRole('button', { name: 'Pay', exact: true }).click();
    await page.getByLabel('Paste an invoice link').fill(upperLink);
    await page.getByRole('button', { name: 'Read invoice', exact: true }).click();
    const rejectionAlert = page.getByRole('alert');
    await expect(rejectionAlert).toContainText('Invoice rejected');
    await expect(rejectionAlert).toContainText('That is not a GhostPay v1 invoice link.');
    await expect(page.getByRole('heading', { name: 'Review payment', exact: true })).toHaveCount(0);

    // 2. Tampered signed invoice payload opened via URL must block Continue / Prepare payment.
    const prefix = `${ORIGIN}/#gpi=v1.`;
    const encoded = validLink.slice(prefix.length);
    const envelope = JSON.parse(new TextDecoder().decode(decodeBase64Url(encoded))) as {
      alg: string;
      inv: { amountPolicy: { mode: string; tokenAmount: string } };
      sig: string;
    };
    envelope.inv.amountPolicy.tokenAmount = '999999999999999999';
    const tamperedBytes = new TextEncoder().encode(JSON.stringify(envelope));
    const tamperedLink = `${prefix}${encodeBase64Url(tamperedBytes)}`;

    await openFresh(page, tamperedLink);
    await expect(page.getByRole('heading', { name: 'Review payment', exact: true })).toBeVisible();
    await expect(page.locator('.notice-error').first()).toContainText('Signature');
    const continueBtn = page.getByRole('button', { name: 'Continue' });
    if (await continueBtn.count() > 0) await expect(continueBtn).toBeDisabled();
    await expect(page.getByRole('button', { name: 'Prepare payment' })).toHaveCount(0);
  });

  test('renders cleanly at 375x667 mobile viewport without horizontal overflow or unexpected egress', async ({ page, context }) => {
    await page.setViewportSize({ width: 375, height: 667 });
    await mockNetwork(context, {});
    await configureRpc(page);
    const observedRequests: string[] = [];
    page.on('request', (req) => { observedRequests.push(req.url()); });

    await page.goto('/');
    await generateKeys(page);
    const link = await createFixedInvoice(page, 'payer_pays', '0.5');

    const createOverflow = await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth + 1);
    expect(createOverflow).toBe(false);

    await openFresh(page, link);
    await expect(page.locator('dl.amounts')).toBeVisible();

    const payOverflow = await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth + 1);
    expect(payOverflow).toBe(false);

    for (const url of observedRequests) {
      const allowed = url.startsWith(ORIGIN) || url.startsWith(RPC) || url.startsWith('data:') || url.startsWith('blob:') || url.startsWith('about:');
      expect(allowed, `unexpected request: ${url}`).toBe(true);
    }
  });
});
