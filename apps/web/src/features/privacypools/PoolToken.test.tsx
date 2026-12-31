// @vitest-environment jsdom
import { erc20Abi } from '@ghostpay/external-pools-privacypools';
import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { decodeFunctionData, parseTransaction, type TransactionSerialized } from 'viem';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ENTRYPOINT } from '../../../../../packages/external-pools-privacypools/src/fakes.testutil';
import { USDC_SEPOLIA } from './review';
import { setup } from './view.testutil';
import {
  button, createVault, find, installBrowser, passBackup, removeBrowser, reviewDeposit, reviewRegion, signReview, type Setup, type User,
} from './viewSteps.testutil';

beforeEach(installBrowser);
afterEach(removeBrowser);

async function ready(user: User, s: Setup): Promise<void> {
  s.view();
  await createVault(user);
  await passBackup(user);
  await user.click(await screen.findByRole('radio', { name: 'USDC (test)' }));
}
const review = (user: User, s: Setup) => reviewDeposit(user, s, '1.5', /Amount \(USDC\)/);
const sent = (s: Setup, n: number) => parseTransaction(s.raws[n] as TransactionSerialized);
const approval = (s: Setup, n: number) => decodeFunctionData({ abi: erc20Abi, data: sent(s, n).data! });
const failingDeposit = (method: string, params: readonly unknown[]) =>
  method === 'eth_estimateGas' && (params[0] as { to: string }).to.toLowerCase() === ENTRYPOINT.toLowerCase();

describe('USDC', () => {
  it('approves the exact amount, deposits it and returns it', async () => {
    const user = userEvent.setup();
    const s = setup({ usdc: true });
    await ready(user, s);
    const region = await review(user, s);
    expect(within(region).getByTestId('to-0').textContent.toLowerCase()).toBe(USDC_SEPOLIA.toLowerCase());
    expect(within(region).getByTestId('to-1').textContent.toLowerCase()).toBe(ENTRYPOINT.toLowerCase());
    const data = [0, 1].map((i) => within(region).getByTestId(`calldata-${String(i)}`).textContent);
    await signReview(user, region);
    await find('In the pool');
    await find('1.485 USDC');
    expect([sent(s, 0).data, sent(s, 1).data]).toEqual(data);
    expect(approval(s, 0).args).toEqual([ENTRYPOINT, 1_500_000n]);
    expect(s.env.allowance).toBe(0n);

    await user.click(await button('Prepare return'));
    await signReview(user, await reviewRegion());
    await find('Returned to the depositing address');
    expect(s.raws).toHaveLength(3);
    expect(screen.queryByRole('button', { name: 'Reset the allowance' })).toBeNull();
  }, 60_000);

  it('says the approval went through when the deposit does not, and offers a reviewed reset', async () => {
    const user = userEvent.setup();
    const s = setup({ usdc: true });
    await ready(user, s);
    const region = await review(user, s);
    s.faults.fail = failingDeposit;
    await signReview(user, region);
    await find(/The approval was sent, but the deposit did not go through/);
    expect(screen.queryByText('Nothing was sent.')).toBeNull();
    expect(s.raws).toHaveLength(1);
    expect(s.env.allowance).toBe(1_500_000n);

    delete s.faults.fail;
    await user.click(await button('Reset the allowance'));
    const reset = await reviewRegion();
    expect(within(reset).getByTestId('to-0').textContent.toLowerCase()).toBe(USDC_SEPOLIA.toLowerCase());
    await signReview(user, reset);
    await find('The allowance was reset.');
    expect(approval(s, 1).args).toEqual([ENTRYPOINT, 0n]);
    expect(s.env.allowance).toBe(0n);
    expect(screen.queryByRole('button', { name: 'Reset the allowance' })).toBeNull();
  }, 60_000);

  it('offers the reset for an allowance left by an earlier visit', async () => {
    const user = userEvent.setup();
    const s = setup({ usdc: true });
    s.env.allowance = 5n;
    await ready(user, s);
    await user.click(await button('Read balances'));
    await user.click(await screen.findByRole('radio', { name: new RegExp(s.owner) }));
    await button('Reset the allowance');
    expect(s.raws).toEqual([]);
  }, 60_000);

  it('sends no approval when there is not enough ETH for the deposit that follows it', async () => {
    const user = userEvent.setup();
    const s = setup({ usdc: true });
    await ready(user, s);
    const region = await review(user, s);
    // Enough for the approval alone.
    s.env.balances.set(s.owner.toLowerCase(), 600_000n);
    await signReview(user, region);
    await find(/enough ETH for the network fees of the approval and the deposit/);
    await waitFor(() => { expect(screen.queryByText('Working. Keep this tab open.')).toBeNull(); });
    expect(s.raws).toEqual([]);
  }, 60_000);
});
