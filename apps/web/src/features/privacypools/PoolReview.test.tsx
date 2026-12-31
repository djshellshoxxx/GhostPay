// @vitest-environment jsdom
import { within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { parseTransaction, type TransactionSerialized } from 'viem';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { setup } from './view.testutil';
import {
  button, createVault, deposit, find, installBrowser, passBackup, removeBrowser, reviewDeposit, reviewRegion, signReview, type Setup, type User,
} from './viewSteps.testutil';

beforeEach(installBrowser);
afterEach(removeBrowser);

/** 1 gwei at review time: the bound is three times that. */
const GWEI = '0x3b9aca00';
const row = (region: HTMLElement, term: string) => within(region).getByText(term, { selector: 'dt' }).nextElementSibling!.textContent;
const tooDear = /The network fee is now above the maximum shown in the review, so nothing was signed/;

async function review(user: User, s: Setup): Promise<HTMLElement> {
  s.faults.gasPrice = GWEI;
  s.view();
  await createVault(user);
  await passBackup(user);
  return reviewDeposit(user, s);
}

describe('what the review says about the signature', () => {
  it('names the network, the quoted pool fee, the credited amount and the highest fee per gas', async () => {
    const user = userEvent.setup();
    const s = setup();
    const region = await review(user, s);
    expect(row(region, 'Network')).toBe('Ethereum Sepolia (11155111)');
    expect(row(region, 'Vetting fee kept by the pool')).toBe('0.005 ETH');
    expect(row(region, 'Credited to the pool')).toBe('0.495 ETH');
    expect(row(region, 'Maximum fee per gas')).toBe('3 gwei');
    await signReview(user, region);
    await find('In the pool');
    expect(parseTransaction(s.raws[0] as TransactionSerialized).maxFeePerGas).toBe(2_000_000_000n);
  }, 60_000);

  it('does not sign a deposit once the network asks more than the review showed', async () => {
    const user = userEvent.setup();
    const s = setup();
    const region = await review(user, s);
    s.faults.gasPrice = '0xb2d05e00'; // 3 gwei
    await signReview(user, region);
    await find(tooDear);
    expect(s.raws).toEqual([]);
  }, 60_000);

  it('holds a return to the fee its review showed', async () => {
    const user = userEvent.setup();
    const s = setup();
    s.faults.gasPrice = GWEI;
    await deposit(user, s);
    await user.click(await button('Prepare return'));
    const quit = await reviewRegion();
    expect(row(quit, 'Network')).toBe('Ethereum Sepolia (11155111)');
    expect(row(quit, 'Maximum fee per gas')).toBe('3 gwei');
    s.faults.gasPrice = '0xb2d05e00';
    await signReview(user, quit);
    await find(tooDear);
    expect(s.raws).toHaveLength(1);
  }, 60_000);
});
