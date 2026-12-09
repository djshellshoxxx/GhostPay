import { expect, test, type Locator, type Page } from '@playwright/test';
import { readFileSync } from 'node:fs';
import { bytesToHex } from '@noble/hashes/utils.js';
import { grossForNet, routerSplit } from '@ghostpay/chain-adapters';
import { invoiceDigest, parseFragment, parseVerifiedReceipt, receiptJson, signReceipt, type ReceiptPayload } from '@ghostpay/invoice-schema';
import { configureRpc, mockNetwork, RPC, stageVerifiedErc20Payment, TEST_USDC, type MockNetworkState } from './flowMocks';
import { createInvoice, generateKeys, openFresh } from './helpers';

// Public synthetic signing material. It is never imported into the application or used for funds.
const TEST_KEY = new Uint8Array(32).fill(7);
type Fields = Omit<ReceiptPayload, 'version' | 'signerPublicKey'>;

async function receiptFields(link: string): Promise<Fields> {
  const { invoice } = await parseFragment(new URL(link).hash);
  if (invoice.amountPolicy.mode !== 'fixed_token') throw new Error('Fixed-token fixture required.');
  const wanted = BigInt(invoice.amountPolicy.tokenAmount);
  const amount = routerSplit(invoice.feePolicy === 'payer_pays' ? grossForNet(wanted) : wanted).net;
  return {
    invoiceDigest: `0x${bytesToHex(invoiceDigest(invoice))}`,
    chainId: invoice.chainId,
    txHash: `0x${'a'.repeat(64)}`,
    stealthAddress: `0x${'b'.repeat(40)}`,
    asset: invoice.token,
    amountMinorUnits: amount.toString(),
    issuedAt: Math.floor(Date.now() / 1000),
  };
}

async function loadReceipt(region: Locator, text: string, name = 'c10-receipt.json'): Promise<void> {
  await region.getByLabel('Signed seller receipt JSON', { exact: true }).setInputFiles({
    name, mimeType: 'application/json', buffer: Buffer.from(text),
  });
  // Native keyboard activation is part of this check; do not replace it with a DOM submit call.
  const submit = region.getByRole('button', { name: 'Check receipt against this invoice', exact: true });
  await submit.focus();
  await submit.press('Enter');
}

async function openImport(page: Page, link: string): Promise<Locator> {
  await openFresh(page, link);
  const region = page.getByRole('region', { name: 'Import a seller receipt', exact: true });
  await expect(region).toBeVisible();
  const consent = region.getByLabel('I consent to opening private receipt details on this screen.', { exact: true });
  await consent.focus();
  await consent.press('Space');
  await expect(consent).toBeChecked();
  return region;
}

test('C10: signed receipt generation, file export and invoice-key import keep their limited guarantees', async ({ page, context, browserName }, info) => {
  test.setTimeout(120_000);
  const state: MockNetworkState = {};
  await mockNetwork(context, state);
  await configureRpc(page);
  await page.addInitScript(() => {
    const events: string[] = [];
    (window as unknown as { c10LifecycleCsp: string[] }).c10LifecycleCsp = events;
    document.addEventListener('securitypolicyviolation', (event) => events.push(`${event.violatedDirective}|${event.blockedURI}`));
  });
  const offOrigin: string[] = [];
  page.on('request', (request) => {
    const url = new URL(request.url());
    if (url.protocol.startsWith('http') && url.origin !== 'http://localhost:4173' && url.origin !== RPC) offOrigin.push(url.origin);
  });
  await page.goto('/');
  const meta = await generateKeys(page);
  const signer = ((await page.locator('code', { hasText: /^0[23][0-9a-f]{64}$/ }).textContent()) ?? '').trim();
  await page.getByRole('navigation', { name: 'Main' }).getByRole('button', { name: 'Create invoice' }).click();
  await page.getByLabel('Chain', { exact: true }).selectOption({ label: 'Base Sepolia' });
  await page.getByLabel('Token', { exact: true }).selectOption(TEST_USDC);
  await page.getByLabel('Token amount', { exact: true }).fill('1');
  await page.getByLabel('Who pays the 0.25 % checkout fee').selectOption('payer_pays');
  await page.getByLabel('Item 1 description').fill('Synthetic C10 receipt lifecycle');
  await page.getByLabel('Item 1 unit price').fill('1.00');
  await page.getByRole('button', { name: 'Create invoice link' }).click();
  const link = await page.getByRole('textbox', { name: 'Link', exact: true }).inputValue();
  const parsed = await parseFragment(new URL(link).hash);
  state.blockTimestamp = parsed.invoice.quote.timestamp;
  const payment = stageVerifiedErc20Payment(state, meta);
  await page.getByRole('navigation', { name: 'Main' }).getByRole('button', { name: 'Scan and receive' }).click();
  await page.getByLabel('Chain').selectOption({ label: 'Base Sepolia' });
  await page.getByLabel('Start block').fill('0');
  await page.getByRole('button', { name: 'Start scan' }).click();
  await expect(page.getByText(/Finished\. 1 announcements checked, 1 payments found\./)).toBeVisible();
  const panel = page.getByRole('region', { name: 'Seller-signed receipt' });
  // An invoice URL is a local envelope. Its arbitrary remote host must never be fetched.
  await panel.getByLabel('Signed invoice link or fragment').fill(`https://c10-invoice.example.invalid/${new URL(link).hash}`);
  await panel.getByLabel('I consent to opening this invoice locally to bind the receipt.').check();
  await panel.getByRole('button', { name: 'Validate invoice for receipt' }).click();
  await expect(panel.getByText(/Validated invoice matches this scan/)).toBeVisible();
  await expect(panel.getByRole('button', { name: 'Sign receipt', exact: true })).toBeDisabled();
  await panel.getByLabel('I consent to signing these invoice and payment facts.').check();
  await panel.getByRole('button', { name: 'Sign receipt', exact: true }).click();
  const text = await panel.getByLabel('Signed receipt JSON').inputValue();
  const receipt = parseVerifiedReceipt(text);
  expect(receipt).toMatchObject({ invoiceDigest: `0x${bytesToHex(invoiceDigest(parsed.invoice))}`, signerPublicKey: signer,
    chainId: 84532, txHash: payment.txHash.toLowerCase(), stealthAddress: payment.mine.stealthAddress.toLowerCase(),
    asset: TEST_USDC, amountMinorUnits: payment.parsed.netAmount.toString() });
  const downloadEvent = page.waitForEvent('download');
  await panel.getByRole('button', { name: 'Download JSON', exact: true }).click();
  const path = await (await downloadEvent).path();
  if (path === null) throw new Error('Native receipt download required.');
  expect(readFileSync(path, 'utf8')).toBe(text);
  const issuerCsp = await page.evaluate(() => (window as unknown as { c10LifecycleCsp: string[] }).c10LifecycleCsp);
  const region = await openImport(page, link);
  await region.getByLabel('Signed seller receipt JSON', { exact: true }).setInputFiles(path);
  await region.getByRole('button', { name: 'Check receipt against this invoice', exact: true }).click();
  const accepted = region.getByRole('note').filter({ hasText: 'Receipt matches this invoice' });
  await expect(accepted).toContainText('valid invoice-signing key');
  await expect(accepted).toContainText('not independent payment proof');
  expect(offOrigin).toEqual([]);
  expect(state.sent).toBeUndefined();
  // Keep the independent, broader CSP gate in flows.spec.ts unchanged. Preserve observed violations here.
  const summary = { engine: browserName, profile: process.env['GHOSTPAY_LOCAL_BUILD_PROFILE'] ?? 'full',
    signedFileRoundTrip: true, noInvoiceUrlFetch: true, issuerCsp,
    importerCsp: await page.evaluate(() => (window as unknown as { c10LifecycleCsp: string[] }).c10LifecycleCsp),
    limit: 'Receipt workflow evidence only; this does not clear the separate CSP or accessibility gates.' };
  await info.attach('c10-receipt-lifecycle', { body: Buffer.from(JSON.stringify(summary)), contentType: 'application/json' });
  console.log('GHOSTPAY_C10_LIFECYCLE=' + JSON.stringify(summary));
});

test('C10: correctly signed wrong bindings fail locally, while an explicit key pin never confirms settlement', async ({ page, context }) => {
  const state: MockNetworkState = {};
  const network = await mockNetwork(context, state);
  await configureRpc(page);
  await page.goto('/');
  await generateKeys(page);
  const link = await createInvoice(page, { tokenAddress: TEST_USDC });
  const fields = await receiptFields(link);
  const valid = signReceipt(fields, TEST_KEY);
  const region = await openImport(page, link);
  const accepted = region.getByRole('note').filter({ hasText: 'Receipt matches this invoice' });
  const rejected = region.getByRole('alert').filter({ hasText: 'Receipt not accepted' });

  // A mathematically valid signature from a key supplied inside the receipt creates no implicit trust.
  await loadReceipt(region, receiptJson(valid));
  await expect(rejected).toContainText('Receipt signer is not the valid invoice signer');
  await expect(accepted).toHaveCount(0);
  await region.getByLabel('Explicitly trusted signer key (optional)').fill(valid.signerPublicKey);

  const cases: readonly { name: string; change: Partial<Fields>; message: string }[] = [
    { name: 'invoice', change: { invoiceDigest: `0x${'f'.repeat(64)}` }, message: 'different invoice' },
    { name: 'chain', change: { chainId: 11155111 }, message: 'Receipt chain does not match' },
    { name: 'asset', change: { asset: 'native' }, message: 'Receipt asset does not match' },
    { name: 'amount', change: { amountMinorUnits: (BigInt(fields.amountMinorUnits) + 1n).toString() }, message: 'Receipt amount does not match' },
  ];
  for (const entry of cases) {
    await test.step(`reject correctly signed wrong ${entry.name}`, async () => {
      await loadReceipt(region, receiptJson(signReceipt({ ...fields, ...entry.change }, TEST_KEY)));
      await expect(rejected).toContainText(entry.message);
      await expect(accepted).toHaveCount(0);
    });
  }
  await loadReceipt(region, receiptJson(signReceipt(fields, new Uint8Array(32).fill(9))));
  await expect(rejected).toContainText('Receipt signer is not the valid invoice signer');
  await expect(accepted).toHaveCount(0);

  const embeddedRequests: string[] = [];
  page.on('request', (request) => {
    if (new URL(request.url()).hostname === 'c10-invoice.example.invalid') embeddedRequests.push(request.url());
  });
  await loadReceipt(region, JSON.stringify({ ...valid, invoiceUrl: 'https://c10-invoice.example.invalid/#private-fixture' }));
  await expect(rejected).toBeVisible();
  await expect(accepted).toHaveCount(0);
  expect(embeddedRequests).toEqual([]);

  // Disable chain availability after invoice review. Import must stay a local attestation check.
  let unexpectedRpc = 0;
  await context.route(`${RPC}/**`, (route) => { unexpectedRpc++; return route.abort(); });
  const requestsBefore = network.requests.length;
  await loadReceipt(region, receiptJson(valid));
  await expect(accepted).toContainText('explicitly trusted key');
  await expect(accepted).toContainText('not independent payment proof');
  await loadReceipt(region, receiptJson(valid));
  await expect(accepted).toHaveCount(1);
  expect(network.requests).toHaveLength(requestsBefore);
  expect(unexpectedRpc).toBe(0);
  expect(state.sent).toBeUndefined();

  // Check narrow layout in every actual engine. This is viewport coverage, not a real-device claim.
  await page.setViewportSize({ width: 390, height: 844 });
  const box = await region.boundingBox();
  const viewport = page.viewportSize();
  expect(box).not.toBeNull();
  expect(viewport).not.toBeNull();
  if (box === null || viewport === null) throw new Error('Visible viewport required.');
  expect(box.x).toBeGreaterThanOrEqual(-1);
  expect(box.x + box.width).toBeLessThanOrEqual(viewport.width + 1);
});

for (const change of ['trust key', 'invoice'] as const) {
  test(`C10: delayed native file import cannot survive a changed ${change}`, async ({ page, context }) => {
    await mockNetwork(context, {});
    await configureRpc(page);
    await page.goto('/');
    await generateKeys(page);
    const link = await createInvoice(page, { tokenAddress: TEST_USDC });
    const secondLink = await createInvoice(page, { tokenAddress: TEST_USDC, memo: 'Second synthetic C10 invoice' });
    const valid = signReceipt(await receiptFields(link), TEST_KEY);
    const region = await openImport(page, link);
    await region.getByLabel('Explicitly trusted signer key (optional)').fill(valid.signerPublicKey);

    // Delay only the synthetic File.text boundary. Signature verification and UI remain production code.
    await page.evaluate(() => {
      // File normally inherits this method from Blob rather than owning a descriptor.
      const original = Reflect.get(File.prototype, 'text') as ((this: File) => Promise<string>) | undefined;
      if (typeof original !== 'function') throw new Error('Native File.text required.');
      const control: { started: boolean; release?: (text: string) => void } = { started: false };
      (window as unknown as { c10FileRead: typeof control }).c10FileRead = control;
      File.prototype.text = function (this: File): Promise<string> {
        if (this.name !== 'c10-delayed.json') return original.call(this);
        control.started = true;
        return new Promise<string>((resolve) => {
          control.release = (text): void => { File.prototype.text = original; resolve(text); };
        });
      };
    });
    await loadReceipt(region, 'delayed synthetic fixture', 'c10-delayed.json');
    await expect.poll(() => page.evaluate(() => (window as unknown as { c10FileRead: { started: boolean } }).c10FileRead.started)).toBe(true);
    if (change === 'trust key') {
      await region.getByLabel('Explicitly trusted signer key (optional)').fill('different explicit key');
    } else {
      await page.evaluate((hash) => { window.location.hash = hash; }, new URL(secondLink).hash);
      await expect(region.getByLabel('Explicitly trusted signer key (optional)')).toHaveValue('');
    }
    await page.evaluate(async (text) => {
      (window as unknown as { c10FileRead: { release(text: string): void } }).c10FileRead.release(text);
      await Promise.resolve();
    }, receiptJson(valid));
    await expect(region.getByRole('button', { name: 'Check receipt against this invoice', exact: true })).toBeEnabled();
    await expect(region.getByRole('note').filter({ hasText: 'Receipt matches this invoice' })).toHaveCount(0);
    await expect(region.getByRole('alert')).toHaveCount(0);
  });
}
