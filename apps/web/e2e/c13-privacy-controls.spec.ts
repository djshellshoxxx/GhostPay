import { expect, test, type Page } from '@playwright/test';
import { expectMaskedDocument } from './assertMaskedDocument';
import { mockNetwork } from './flowMocks';
import { createInvoice, generateKeys, openFresh } from './helpers';
import { DESTINATION, installSweepNetwork, SWEEP_RPC } from './sweep-network';
import { reviewSweep } from './sweep-review';

const PASS = 'violet comet maple lantern harbor';
const nav = (page: Page) => page.getByRole('navigation', { name: 'Main' });
const privacyControl = (page: Page) => page.getByRole('banner').getByRole('switch', { name: 'Privacy mode', exact: true });
const revealButton = (page: Page) => page.getByRole('banner').getByRole('button', { name: 'Reveal details for 30 seconds', exact: true });
const keys = (page: Page) => page.locator('section[aria-labelledby="keys-h"]');
const sweep = (page: Page) => page.locator('section[aria-labelledby="sw-h"]');

test('privacy mode with Alt+Shift+H quick-hide masks details and requires fresh reveal across reload', async ({ page, context }) => {
  await mockNetwork(context, {});
  await page.addInitScript(() => {
    localStorage.setItem('ghostpay.settings.v1', JSON.stringify({ autoClearFragment: false }));
  });

  await page.goto('/');
  const meta = await generateKeys(page);
  const memo = 'c13-e2e-private-memo';
  const description = 'c13-e2e-private-item';
  const link = await createInvoice(page, { memo, description });

  await openFresh(page, link);
  await privacyControl(page).check();
  await expect(privacyControl(page)).toBeChecked();
  await expectMaskedDocument(page, [description, memo, meta, link]);

  await revealButton(page).click();
  await expect(page.getByText(description, { exact: false }).first()).toBeVisible();
  await expect(page.getByText(memo, { exact: false }).first()).toBeVisible();

  await page.keyboard.press('Alt+Shift+H');
  await expect(privacyControl(page)).toBeChecked();
  await expectMaskedDocument(page, [description, memo, meta, link]);

  // Quick-hide shortcut may only hide and must never reveal again.
  await page.keyboard.press('Alt+Shift+H');
  await expect(privacyControl(page)).toBeChecked();
  await expectMaskedDocument(page, [description, memo, meta, link]);

  await revealButton(page).click();
  await expect(page.getByText(description, { exact: false }).first()).toBeVisible();
  await expect(page.getByText(memo, { exact: false }).first()).toBeVisible();

  await page.reload();
  await expect(privacyControl(page)).toBeChecked();
  await expect(revealButton(page)).toBeVisible();
  await expectMaskedDocument(page, [description, memo, meta, link]);
});

test('corrupt or prototype-polluted destination reuse history fails closed and clean sweep stores salted hashes only', async ({ context, page }) => {
  test.setTimeout(180_000);
  const network = await installSweepNetwork(context, page, 'success');
  await page.addInitScript((rpc) => {
    localStorage.setItem('ghostpay.settings.v1', JSON.stringify({ rpcUrls: { '84532': rpc } }));
  }, SWEEP_RPC);

  await page.goto('/');
  const meta = await generateKeys(page);
  await keys(page).getByLabel('New vault passphrase (14+ characters)').fill(PASS);
  await keys(page).getByLabel('Repeat vault passphrase').fill(PASS);
  await keys(page).getByRole('button', { name: 'Save encrypted vault in this browser' }).click();
  await expect(keys(page).getByText('Encrypted seller vault saved in this browser. The passphrase was cleared.', { exact: true })).toBeVisible({ timeout: 30_000 });

  network.setPayment(meta);
  await nav(page).getByRole('button', { name: 'Scan and receive' }).click();
  await page.getByLabel('Chain', { exact: true }).selectOption({ label: 'Base Sepolia' });
  await page.getByLabel('Start block').fill('0');
  await page.getByRole('button', { name: 'Start scan' }).click();
  await expect(page.getByText(/Finished\. 1 announcements checked, 1 payments found\./)).toBeVisible();
  await page.getByRole('button', { name: 'Sweep this payment' }).click();
  await sweep(page).getByRole('button', { name: 'Read balance from the Settings RPC' }).click();
  await expect(sweep(page).getByText('5 USDC', { exact: true })).toBeVisible();
  await sweep(page).getByLabel(/Directly/).check();

  // Poison sessionStorage with prototype-polluted JSON first.
  await page.evaluate(() => {
    sessionStorage.setItem('ghostpay.destination-review.v1', '{"salt":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa","entries":[],"__proto__":{"polluted":1}}');
  });
  const destInput = sweep(page).getByLabel('Destination address (your own wallet)');
  await destInput.fill(DESTINATION);
  await expect(sweep(page).getByText('Local destination history is unavailable for this review. You can still continue.')).toBeVisible();

  // Duplicate entries in sessionStorage also fail closed.
  await page.evaluate(() => {
    const dup = `${'1'.repeat(64)}.${'2'.repeat(64)}`;
    sessionStorage.setItem('ghostpay.destination-review.v1', JSON.stringify({ salt: 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb', entries: [dup, dup] }));
  });
  await destInput.fill('0x2222222222222222222222222222222222222222');
  await expect(sweep(page).getByText('Local destination history is unavailable for this review. You can still continue.')).toBeVisible();

  // Clear corrupt history and complete one direct sweep so valid salted hashes are written.
  await page.evaluate(() => {
    sessionStorage.removeItem('ghostpay.destination-review.v1');
  });
  await destInput.fill(DESTINATION);
  await expect(sweep(page).getByText('Local destination history is unavailable for this review. You can still continue.')).toHaveCount(0);

  await sweep(page).getByLabel('Vault passphrase (required for each sweep action)').fill(PASS);
  const { sign } = await reviewSweep(sweep(page), { asset: 'USDC', balance: network.state.amount, destination: DESTINATION });
  expect(await page.evaluate(() => sessionStorage.getItem('ghostpay.destination-review.v1'))).toBeNull();
  await sign.click();
  await expect.poll(() => network.state.handoffLocks.length, { timeout: 30_000 }).toBe(1);
  network.state.releaseBroadcast?.();

  const stored = await page.evaluate(() => sessionStorage.getItem('ghostpay.destination-review.v1'));
  expect(stored).not.toBeNull();
  const parsed = JSON.parse(stored!) as { salt: string; entries: string[] };
  expect(parsed.salt).toMatch(/^[0-9a-f]{32}$/);
  expect(parsed.entries).toHaveLength(1);
  expect(parsed.entries[0]).toMatch(/^[0-9a-f]{64}\.[0-9a-f]{64}$/);
  expect(stored!.toLowerCase()).not.toContain(DESTINATION.toLowerCase());
  expect(stored!.toLowerCase()).not.toContain(meta.toLowerCase());
});

test('print target attribute is set for print and revoked cleanly on pagehide and afterprint', async ({ page, context }) => {
  await mockNetwork(context, {});
  await page.addInitScript(() => {
    window.print = () => {};
  });

  await page.goto('/');
  await generateKeys(page);
  const link = await createInvoice(page, { description: 'c13-print-item' });
  await openFresh(page, link);

  const printButton = page.getByRole('button', { name: 'Print bill', exact: true });
  await expect(printButton).toBeVisible();

  await printButton.click();
  await expect(page.locator('[data-print-target]')).toHaveCount(1);
  await expect(page.getByTestId('printable-bill')).toHaveAttribute('data-print-target', '');

  await page.evaluate(() => {
    window.dispatchEvent(new Event('pagehide'));
  });
  await expect(page.locator('[data-print-target]')).toHaveCount(0);
  await expect(page.getByTestId('printable-bill')).toHaveCount(0);

  await printButton.click();
  await expect(page.locator('[data-print-target]')).toHaveCount(1);
  await page.evaluate(() => {
    window.dispatchEvent(new Event('afterprint'));
  });
  await expect(page.locator('[data-print-target]')).toHaveCount(0);
  await expect(page.getByTestId('printable-bill')).toHaveCount(0);
});

test('corrupt or oversized retention policy fails closed while invoice/proof scopes stay isolated', async ({ page, context }) => {
  await mockNetwork(context, {});
  await page.addInitScript(() => {
    const oversized = `{"delay":300000,"p":"${'é'.repeat(60)}"}`;
    localStorage.setItem('ghostpay.invoice-preview-retention.v1', oversized);
    localStorage.setItem('ghostpay.proof-preview-retention.v1', JSON.stringify({ delay: 900_000 }));
  });

  await page.goto('/');
  await generateKeys(page);
  await createInvoice(page, { description: 'c13-retention-item' });

  const delaySelect = page.getByLabel('Clear generated invoice previews automatically');
  await expect(delaySelect).toHaveValue('0');

  const proofBefore = await page.evaluate(() => localStorage.getItem('ghostpay.proof-preview-retention.v1'));
  expect(proofBefore).toBe(JSON.stringify({ delay: 900_000 }));

  await delaySelect.selectOption('300000');
  await expect(page.getByText('Preview retention preference saved.')).toBeVisible();
  const proofAfterSelect = await page.evaluate(() => localStorage.getItem('ghostpay.proof-preview-retention.v1'));
  expect(proofAfterSelect).toBe(JSON.stringify({ delay: 900_000 }));

  await page.getByRole('button', { name: 'Preview screen-data cleanup', exact: true }).click();
  await expect(page.getByText('Generated invoice previews to clear: 1')).toBeVisible();
  await page.getByRole('button', { name: 'Clear previewed screen data', exact: true }).click();

  await expect(page.getByText('Previewed screen data cleared.')).toBeVisible();
  await expect(page.getByRole('textbox', { name: 'Link', exact: true })).toHaveCount(0);
  const proofAfterClear = await page.evaluate(() => localStorage.getItem('ghostpay.proof-preview-retention.v1'));
  expect(proofAfterClear).toBe(JSON.stringify({ delay: 900_000 }));
});
