import { readFileSync } from 'node:fs';
import { keysView, nav, reviewToFinalCheck, scanMatches, sweepView } from '../devnet/ui';
import { reviewSweep } from '../sweep-review';
import { PASSPHRASE, connectWallet, expect, freshAddress, layoutProblems, newVisitor, openSite, test, type Site } from './fixtures';
import type { Page } from '@playwright/test';

/*
 * The whole first-time journey on the shipped lean site and a real local chain: first visit, keys, verified backup,
 * invoice, link, payment by another visitor, scan and sweep. Payments and sweeps are real local transactions.
 */
const PRICE = 500_000_000_000_000_000n;
const FINALITY = 100;

async function step(page: Page, site: Site, label: string): Promise<void> {
  expect(await layoutProblems(page), `${label}: layout`).toEqual([]);
  expect(site.problems, `${label}: page errors`).toEqual([]);
}

test('first visit to swept payment', async ({ page, site, baseURL }, info) => {
  const { anvil, net } = site;
  await openSite(page);
  await step(page, site, 'first visit');

  await page.getByRole('main').getByRole('button', { name: 'Set up payment keys' }).click();
  await keysView(page).getByRole('button', { name: 'Generate new keys' }).click();
  await expect(page.getByText('Back up these seller keys first')).toBeVisible();
  await step(page, site, 'keys generated');

  await keysView(page).getByLabel('Passphrase (at least 14 characters)', { exact: true }).fill(PASSPHRASE);
  await keysView(page).getByLabel('Repeat passphrase', { exact: true }).fill(PASSPHRASE);
  const pending = page.waitForEvent('download', { timeout: 60_000 });
  await keysView(page).getByRole('button', { name: 'Download encrypted keystore' }).click();
  const file = info.outputPath('ghostpay-keystore.json');
  await (await pending).saveAs(file);
  expect(JSON.parse(readFileSync(file, 'utf8'))).toMatchObject({ v: 1, kdf: 'scrypt' });
  await keysView(page).getByLabel('Downloaded keystore file', { exact: true }).setInputFiles(file);
  await keysView(page).getByLabel('Keystore passphrase', { exact: true }).fill(PASSPHRASE);
  await keysView(page).getByRole('button', { name: 'Verify backup' }).click();
  await expect(keysView(page).getByText(/^Backup verified:/)).toBeVisible({ timeout: 60_000 });
  await step(page, site, 'backup verified');

  await nav(page).getByRole('button', { name: 'Create invoice' }).click();
  await page.getByLabel('Chain').selectOption({ label: 'Base Sepolia' });
  await page.getByLabel('Token amount').fill('0.5');
  await page.getByLabel('Item 1 description').fill('Experience run consulting');
  await page.getByLabel('Item 1 unit price').fill('50.00');
  await step(page, site, 'invoice form');
  await page.getByRole('button', { name: 'Create invoice link' }).click();
  const box = page.getByRole('textbox', { name: 'Link', exact: true });
  await expect(box).toBeVisible();
  const link = await box.inputValue();
  expect(link.startsWith(`${baseURL ?? ''}#gpi=v1.`)).toBe(true);
  await step(page, site, 'invoice created');

  const buyer = await newVisitor(page, site);
  const wallet = await connectWallet(buyer.page, anvil);
  await buyer.page.goto(link);
  await reviewToFinalCheck(buyer.page, site.devnet.router, wallet.name);
  await step(buyer.page, site, 'final check');
  await buyer.page.getByRole('button', { name: 'Send payment in my wallet' }).click();
  await expect(buyer.page.getByRole('heading', { name: 'Submitted' })).toBeVisible({ timeout: 30_000 });
  await step(buyer.page, site, 'submitted');
  expect(wallet.sends).toHaveLength(1);
  const paid = await anvil.receipt(wallet.hashes[0] ?? '');
  expect(paid?.status).toBe('0x1');
  await buyer.context.close();

  await anvil.mine(FINALITY + 1);
  await nav(page).getByRole('button', { name: 'Scan and receive' }).click();
  await page.getByLabel('Chain', { exact: true }).selectOption({ label: 'Base Sepolia' });
  await page.getByLabel('Start block').fill(String(Number(BigInt(paid?.blockNumber ?? '0x0')) - 1));
  await page.getByRole('button', { name: 'Start scan' }).click();
  await expect(page.getByText(/^Finished\./)).toContainText(' 1 payments found', { timeout: 60_000 });
  await expect(scanMatches(page)).toHaveCount(1);
  await step(page, site, 'scan finished');

  // A fresh address: runs in other engines share this chain.
  const destination = freshAddress();
  await scanMatches(page).getByRole('button', { name: /^Sweep this payment\b/ }).click();
  // The balance is read only on request (it names the one-time address to the RPC provider).
  await sweepView(page).getByRole('button', { name: 'Read balance from the Settings RPC' }).click();
  await sweepView(page).getByLabel(/Directly/).check();
  await sweepView(page).getByLabel('Destination address (your own wallet)').fill(destination);
  await step(page, site, 'sweep form');
  const review = await reviewSweep(sweepView(page), { asset: 'ETH', balance: PRICE - (PRICE * 25n) / 10_000n, destination });
  await step(page, site, 'sweep review');
  await review.sign.click();
  await expect.poll(() => anvil.balance(destination), { timeout: 60_000 }).toBe(review.net);
  await step(page, site, 'sweep sent');
  net.expectClean();
});
