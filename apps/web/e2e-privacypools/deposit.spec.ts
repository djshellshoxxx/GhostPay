/**
 * The deposit as a seller makes it, against the real contracts: a router payment the app scans itself, then Read
 * balances, Review deposit and Sign and send with the one-time address's derived key, and the return to that address.
 */
import type { Page } from '@playwright/test';
import { decodeFunctionData, erc20Abi, formatUnits, parseEther, parseUnits, type Address, type Hex } from 'viem';
import { entrypointAbi, poolAbi } from '@ghostpay/external-pools-privacypools';
import { checkSavedBackup, createPoolVault, loadSellerKeys, note, openPools, review, savePoolBackup } from './app';
import { USDC, type Chain } from './chain';
import { buildScanningApp, deployCheckout, payThroughRouter, type ScanningBuild } from './checkout';
import { expect, openApp, test as base } from './harness';
import { POOL_PASSWORD } from './pool-fixture';
import { RELAYER_URL } from './providers';
import { startSite, type Site } from './site';

const test = base.extend<object, { scanningApp: ScanningBuild; site: Site }>({
  scanningApp: [async ({}, use) => { // eslint-disable-line no-empty-pattern -- Playwright requires the destructured form
    const build = await buildScanningApp();
    await use(build);
    build.remove();
  }, { scope: 'worker' }],
  site: [async ({ scanningApp }, use) => {
    const site = await startSite(scanningApp.dist);
    await use(site);
    await site.close();
  }, { scope: 'worker' }],
});

/** The message e2e/experience/fixtures.ts allows too: WebKit logs it for every <select> under style-src 'self'. */
const WEBKIT_SELECT_CSP = "page: Refused to apply a stylesheet because its hash, its nonce, or 'unsafe-inline' does not appear in the style-src directive of the Content Security Policy.";

const short = (value: string): string => `${value.slice(0, 8)}…${value.slice(-6)}`;
const goTo = (page: Page, name: string): Promise<void> => page.getByRole('navigation', { name: 'Main' }).getByRole('button', { name }).click();

/** Signs a fixed-amount USDC invoice and registers it for matching, so the scanned payment carries its id. */
async function createRegisteredInvoice(page: Page, amount: string): Promise<void> {
  await goTo(page, 'Create invoice');
  await page.getByLabel('Token', { exact: true }).selectOption({ label: 'USDC' });
  await page.getByLabel('Token amount').fill(amount);
  await page.getByLabel('Item 1 description').fill('Order 1');
  await page.getByLabel('Item 1 unit price').fill(amount);
  await page.getByLabel(/^Register this invoice in my encrypted reconciliation vault/).check();
  await page.getByRole('button', { name: 'Create invoice link' }).click();
  await expect(page.getByText('Invoice registered in your encrypted reconciliation vault for local matching.')).toBeVisible({ timeout: 60_000 });
}

async function scan(page: Page, stealth: Address): Promise<void> {
  await goTo(page, 'Scan and receive');
  await page.getByLabel('Start block', { exact: true }).fill('0');
  await page.getByRole('button', { name: 'Start scan' }).click();
  await expect(page.getByText(/^Finished\. 1 announcements checked, 1 payments found\./)).toBeVisible({ timeout: 60_000 });
  await expect(page.getByText(stealth).first()).toBeVisible();
}

/** Every transaction `from` had mined after `block`, in order. */
async function sentSince(chain: Chain, from: Address, block: bigint): Promise<{ to: string; data: Hex; value: bigint }[]> {
  const sent: { to: string; data: Hex; value: bigint }[] = [];
  const head = await chain.client.getBlockNumber({ cacheTime: 0 });
  for (let n = block + 1n; n <= head; n++) {
    const { transactions } = await chain.client.getBlock({ blockNumber: n, includeTransactions: true });
    for (const t of transactions) {
      if (t.from.toLowerCase() === from.toLowerCase()) sent.push({ to: t.to!.toLowerCase(), data: t.input, value: t.value });
    }
  }
  return sent;
}

/** The transactions the review shows, in signing order. */
async function reviewed(page: Page, count: number): Promise<{ to: string; data: Hex }[]> {
  await expect(review(page).getByTestId(/^calldata-/)).toHaveCount(count);
  return Promise.all(Array.from({ length: count }, async (_, i) => ({
    to: ((await review(page).getByTestId(`to-${String(i)}`).textContent()) ?? '').toLowerCase(),
    data: ((await review(page).getByTestId(`calldata-${String(i)}`).textContent()) ?? '') as Hex,
  })));
}

const CASES = [
  { asset: 'native', symbol: 'ETH', decimals: 18, gross: '0.5', deposit: '0.3', invoice: false },
  { asset: 'usdc', symbol: 'USDC', decimals: 6, gross: '100', deposit: '99.75', invoice: true },
] as const;

for (const c of CASES) {
  test(`a scanned ${c.symbol} payment is deposited through the UI and returned to its one-time address`, async ({ page, chain, providers, log, browserName, scanningApp }) => {
    const checkout = await deployCheckout(chain, scanningApp.contracts);
    const entrypoint = chain.entry.contracts['entrypoint']!;
    const amount = parseUnits(c.deposit, c.decimals);
    // The pool keeps the 1% vetting fee.
    const credited = amount - amount / 100n;
    const creditedText = `${formatUnits(credited, c.decimals)} ${c.symbol}`;
    const tokenBalance = (owner: Address) => chain.client.readContract({ address: USDC, abi: erc20Abi, functionName: 'balanceOf', args: [owner] });
    /** Only what a view with a <select> logged, and only in WebKit. */
    const dropSelectNoise = (since: number): void => {
      if (browserName !== 'webkit') return;
      log.errors.splice(since, log.errors.length - since, ...log.errors.slice(since).filter((e) => e !== WEBKIT_SELECT_CSP));
    };

    await openApp(page);
    await loadSellerKeys(page);
    const beforeSelects = log.errors.length;
    if (c.invoice) await createRegisteredInvoice(page, c.gross);
    const payment = await payThroughRouter(chain, checkout, scanningApp.contracts, c.asset, parseUnits(c.gross, c.decimals));
    const { stealth } = payment;
    // Past the finality depth, so the scan can verify the router's payment.
    await chain.mine(65);
    await scan(page, stealth);

    await openPools(page);
    dropSelectNoise(beforeSelects);
    await createPoolVault(page);
    await expect(page.getByText('Save and check an encrypted backup first.')).toBeVisible();
    await checkSavedBackup(page, await savePoolBackup(page));

    let label = '';
    await test.step('deposit', async () => {
      if (c.asset === 'usdc') await page.getByRole('radio', { name: 'USDC (test)' }).check();
      await page.getByRole('button', { name: 'Read balances' }).click();
      const from = page.getByRole('radio', { name: new RegExp(stealth) });
      const row = page.locator('label').filter({ has: from });
      await expect(row).toContainText(`${formatUnits(payment.net, c.decimals)} ${c.symbol}`);
      if (c.invoice) {
        label = (/Invoice 0x[0-9a-f]{6}…[0-9a-f]{6}/.exec((await row.textContent()) ?? ''))?.[0] ?? '';
        expect(label).not.toBe('');
      } else {
        label = `No invoice record. Linked to payment ${short(payment.transaction)}.`;
      }
      await expect(row).toContainText(label);
      await from.check();
      await page.getByLabel(`Amount (${c.symbol})`).fill(c.deposit);
      await page.getByRole('button', { name: 'Review deposit' }).click();
      await expect(review(page)).toBeVisible({ timeout: 60_000 });
      await expect(review(page)).toContainText(creditedText);

      const calls = await reviewed(page, c.asset === 'native' ? 1 : 2);
      if (c.asset === 'usdc') {
        const approve = decodeFunctionData({ abi: erc20Abi, data: calls[0]!.data });
        expect([calls[0]!.to, approve.functionName, approve.args]).toEqual([USDC.toLowerCase(), 'approve', [entrypoint, amount]]);
      }
      const last = calls.at(-1)!;
      expect([last.to, decodeFunctionData({ abi: entrypointAbi, data: last.data }).functionName]).toEqual([entrypoint.toLowerCase(), 'deposit']);

      const sign = review(page).getByRole('button', { name: 'Sign and send' });
      await expect(sign).toBeDisabled();
      expect(providers.rpcMethods).not.toContain('eth_sendRawTransaction');
      const block = await chain.client.getBlockNumber({ cacheTime: 0 });
      await review(page).getByRole('checkbox', { name: /I have read what this does not hide/ }).check();
      await sign.click();
      await expect(page.getByText('Deposit sent. Save a new encrypted backup.')).toBeVisible({ timeout: 60_000 });
      await expect(note(page, stealth)).toContainText('In the pool');
      await expect(note(page, stealth)).toContainText(creditedText);
      await expect(note(page, stealth)).toContainText(label);
      if (c.invoice) await expect(page.getByText(`${label}: In the pool`)).toBeVisible();

      const value = c.asset === 'native' ? amount : 0n;
      expect(await sentSince(chain, stealth, block)).toEqual(calls.map((call) => ({ ...call, value })));
      if (c.asset === 'usdc') {
        expect(await tokenBalance(stealth)).toBe(payment.net - amount);
        expect(await chain.client.readContract({ address: USDC, abi: erc20Abi, functionName: 'allowance', args: [stealth, entrypoint] })).toBe(0n);
      }
    });

    // A reload drops the keys and the scan results: the return has only what the deposit stored in the vault.
    await page.reload();
    await loadSellerKeys(page);
    await openPools(page);
    await page.getByLabel('Pool vault password').fill(POOL_PASSWORD);
    await page.getByRole('button', { name: 'Unlock' }).click();

    await test.step('return to the depositing address', async () => {
      const item = note(page, stealth);
      await expect(item).toContainText('In the pool');
      await expect(item).toContainText(label);
      await expect(page.getByText(/No received Sepolia payment of this asset/)).toBeVisible();
      await item.getByRole('button', { name: 'Prepare return' }).click();
      await expect(review(page)).toBeVisible({ timeout: 180_000 });
      const [call] = await reviewed(page, 1);
      expect(decodeFunctionData({ abi: poolAbi, data: call!.data }).functionName).toBe('ragequit');
      const ether = await chain.client.getBalance({ address: stealth });
      const tokens = c.asset === 'usdc' ? await tokenBalance(stealth) : 0n;
      const block = await chain.client.getBlockNumber({ cacheTime: 0 });
      await review(page).getByRole('button', { name: 'Sign and send' }).click();
      await expect(item).toContainText('Returned to the depositing address', { timeout: 60_000 });
      if (c.invoice) await expect(page.getByText(`${label}: Returned to the depositing address`)).toBeVisible();

      expect(await sentSince(chain, stealth, block)).toEqual([{ ...call!, value: 0n }]);
      if (c.asset === 'usdc') expect(await tokenBalance(stealth) - tokens).toBe(credited);
      else expect(await chain.client.getBalance({ address: stealth }) - ether).toBeGreaterThan(credited - parseEther('0.01'));
    });

    expect(providers.relayed).toEqual([]);
    expect(providers.serviceRequests.filter((url) => url.startsWith(RELAYER_URL))).toEqual([]);
  });
}
