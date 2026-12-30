/** Acceptance 8 in the built bundle: whatever cannot be established turns the action off, and nothing is sent. */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Page } from '@playwright/test';
import { parseEther, type Address } from 'viem';
import { loadSellerKeys, note, openPools, restorePoolBackup, review } from './app';
import { expect, openApp, test } from './harness';
import { poolFixture } from './pool-fixture';
import { DIST } from './site';
import { RELAYER_URL, type Providers } from './providers';

const DESTINATION: Address = '0x9999999999999999999999999999999999999999';

const noVault = async (page: Page): Promise<void> => {
  await expect(page.getByRole('heading', { name: 'Pool vault' })).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Create pool vault' })).toHaveCount(0);
};
const sentNothing = (providers: Providers): void => {
  expect(providers.rpcMethods).not.toContain('eth_sendRawTransaction');
  expect(providers.relayed).toEqual([]);
  expect(providers.serviceRequests.filter((url) => url.endsWith('/relayer/request'))).toEqual([]);
};

test('without an RPC in Settings the view stays closed and contacts no one', async ({ page, providers, log }) => {
  await openApp(page, { rpc: false });
  await openPools(page);
  await expect(page.getByText('Add an Ethereum Sepolia RPC in Settings first.')).toBeVisible();
  await expect(page.getByRole('button', { name: 'Check again' })).toBeVisible();
  await noVault(page);
  expect(providers.rpcMethods).toEqual([]);
  expect(providers.serviceRequests).toEqual([]);
  expect(log.workers).toEqual([]);
});

test('an RPC for another chain is refused before anything is read from it', async ({ page, providers, log }) => {
  providers.chainId = 1;
  await openApp(page);
  await openPools(page);
  await expect(page.getByText('That did not work. Check the chain before trying again.')).toBeVisible();
  await expect(page.getByRole('button', { name: 'Check again' })).toBeVisible();
  await noVault(page);
  expect(new Set(providers.rpcMethods)).toEqual(new Set(['eth_chainId']));
  expect(providers.serviceRequests).toEqual([]);
  expect(log.workers).toEqual([]);
});

test('after an Entrypoint upgrade deposits and relayed withdrawals are off and the return still works', async ({ page, chain, providers, log }) => {
  const fixture = await poolFixture(chain, [parseEther('0.25')]);
  const deposit = fixture.notes[0]!;
  await chain.upgradeEntrypoint();
  // The return needs neither the relayer nor the approval list; make the list useless to show it.
  providers.aspUnusable = true;
  await openApp(page);
  await loadSellerKeys(page);
  await openPools(page);
  await expect(page.getByText(/could not be matched to the pinned record/)).toBeVisible();
  await restorePoolBackup(page, fixture.backup);
  const item = note(page, deposit.depositor);
  await expect(item).toContainText('In the pool');
  await expect(item.getByLabel('Destination address')).toHaveCount(0);
  await expect(page.getByRole('heading', { name: 'Deposit', exact: true })).toHaveCount(0);

  await item.getByRole('button', { name: 'Prepare return' }).click();
  await expect(review(page)).toBeVisible({ timeout: 180_000 });
  await review(page).getByRole('button', { name: 'Sign and send' }).click();
  await expect(item).toContainText('Returned to the depositing address', { timeout: 60_000 });
  expect(providers.serviceRequests.filter((url) => url.startsWith(RELAYER_URL))).toEqual([]);
  expect(log.workers.some((url) => url.includes('/assets/prover.worker-'))).toBe(true);
});

/** Serves one circuit file with its last bit flipped. */
async function tamper(page: Page, name: 'commitment.zkey' | 'withdraw.zkey'): Promise<() => number> {
  let served = 0;
  await page.route(`**/pp-artifacts/${name}`, async (route) => {
    const bytes = readFileSync(join(DIST, 'pp-artifacts', name));
    bytes[bytes.length - 1] = bytes[bytes.length - 1]! ^ 1;
    served += 1;
    await route.fulfill({ status: 200, contentType: 'application/octet-stream', body: bytes });
  });
  return () => served;
}

for (const name of ['commitment.zkey', 'withdraw.zkey'] as const) {
  test(`a ${name} that does not match its pinned hash is refused and nothing is signed or relayed`, async ({ page, chain, providers }) => {
    const fixture = await poolFixture(chain, [parseEther('0.25')]);
    const deposit = fixture.notes[0]!;
    await chain.approve(deposit.label);
    const served = await tamper(page, name);
    await openApp(page);
    await loadSellerKeys(page);
    await openPools(page);
    await restorePoolBackup(page, fixture.backup);
    const item = note(page, deposit.depositor);
    await expect(item).toContainText('In the pool');
    const refused = item.getByText('A proof file does not match its pinned hash, so no proof was made.');

    await item.getByLabel('Destination address').fill(DESTINATION);
    await item.getByRole('button', { name: 'Get quote' }).click();
    await item.getByRole('button', { name: 'Withdraw', exact: true }).click();
    await expect(refused).toBeVisible({ timeout: 60_000 });

    await item.getByRole('button', { name: 'Prepare return' }).click();
    if (name === 'commitment.zkey') {
      await expect(refused).toHaveCount(2, { timeout: 60_000 });
      await expect(review(page)).toHaveCount(0);
    } else {
      // Only the withdrawal circuit is affected, so the way back to the depositing address stays open.
      await expect(review(page)).toBeVisible({ timeout: 180_000 });
    }

    await expect(item).toContainText('In the pool');
    expect(served()).toBeGreaterThan(0);
    sentNothing(providers);
  });
}
