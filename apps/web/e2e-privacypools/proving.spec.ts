/**
 * Acceptance 4 and 7 in a built bundle under the hosted headers: the withdrawal and ragequit proofs are made in the
 * worker with the pinned circuit files, verify locally, and are accepted by the real verifier contracts on a local chain.
 */
import { decodeFunctionData, parseEther, type Address } from 'viem';
import { poolAbi } from '@ghostpay/external-pools-privacypools';
import { createPoolVault, loadSellerKeys, note, openPools, restorePoolBackup, review } from './app';
import { expect, openApp, test } from './harness';
import { PAGE_PROBE_PATH } from './site';
import { poolFixture } from './pool-fixture';

const DESTINATION: Address = '0x9999999999999999999999999999999999999999';

test('a relayed withdrawal and a return to the depositing address are proved in the worker and accepted on chain', async ({ page, chain, providers, log }) => {
  const fixture = await poolFixture(chain, [parseEther('0.5'), parseEther('0.25')]);
  const [exit, quit] = [fixture.notes[0]!, fixture.notes[1]!];
  await chain.approve(exit.label);

  await openApp(page);
  await loadSellerKeys(page);
  await openPools(page);
  await restorePoolBackup(page, fixture.backup);
  await expect(note(page, exit.depositor)).toContainText('In the pool');
  await expect(note(page, quit.depositor)).toContainText('In the pool');
  await expect(page.getByRole('heading', { name: 'Deposit', exact: true })).toBeVisible();

  await test.step('relayed withdrawal', async () => {
    const item = note(page, exit.depositor);
    await item.getByLabel('Destination address').fill(DESTINATION);
    await item.getByRole('button', { name: 'Get quote' }).click();
    await expect(item.getByText(/^Fee .* ETH \(0\.5%\)\./)).toBeVisible();
    await item.getByRole('button', { name: 'Withdraw', exact: true }).click();
    await expect(item).toContainText('Withdrawn', { timeout: 180_000 });
    expect(providers.relayed.map((r) => [r.proofVerified, r.recipient])).toEqual([[true, DESTINATION]]);
    expect(await chain.client.getBalance({ address: DESTINATION })).toBe(exit.value - (exit.value * 50n) / 10_000n);
  });

  await test.step('return to the depositing address', async () => {
    const item = note(page, quit.depositor);
    await item.getByRole('button', { name: 'Prepare return' }).click();
    // The review appears only after the proof verified locally and the exact call passed the real verifier in a simulation.
    await expect(review(page)).toBeVisible({ timeout: 180_000 });
    const calldata = (await review(page).getByTestId('calldata-0').textContent()) as `0x${string}`;
    expect(decodeFunctionData({ abi: poolAbi, data: calldata }).functionName).toBe('ragequit');
    const before = await chain.client.getBalance({ address: quit.depositor });
    const block = await chain.client.getBlockNumber({ cacheTime: 0 });
    await review(page).getByRole('button', { name: 'Sign and send' }).click();
    await expect(item).toContainText('Returned to the depositing address', { timeout: 60_000 });
    const mined = await chain.client.getBlock({ blockNumber: block + 1n, includeTransactions: true });
    expect(mined.transactions.map((t) => [t.from.toLowerCase(), t.input])).toEqual([[quit.depositor.toLowerCase(), calldata]]);
    const after = await chain.client.getBalance({ address: quit.depositor });
    expect(after - before).toBeGreaterThan(quit.value - parseEther('0.01'));
  });

  expect(log.workers.filter((url) => url.includes('/assets/prover.worker-')).length).toBeGreaterThanOrEqual(2);

  await test.step('the header that lets the worker compile WebAssembly does not let the page', async () => {
    const seen = log.errors.length;
    await page.addScriptTag({ url: PAGE_PROBE_PATH });
    await expect(page.locator('html')).toHaveAttribute('data-wasm', 'blocked');
    // Some engines also report the refusal this probe provoked on purpose.
    log.errors.splice(seen);
  });
});

test('a new pool vault offers recovery and deposits stay off until a backup is checked', async ({ page, log }) => {
  await openApp(page);
  await openPools(page);
  await createPoolVault(page);
  await expect(page.getByText('Save and check an encrypted backup first.')).toBeVisible();
  await expect(page.getByRole('button', { name: 'Read balances' })).toHaveCount(0);
  expect(log.workers.filter((url) => url.includes('prover.worker'))).toEqual([]);
});
