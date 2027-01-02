// @vitest-environment jsdom
import { PrivacyPoolsSession } from '@ghostpay/external-pools-privacypools';
import { screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { parseTransaction, type TransactionSerialized } from 'viem';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { clearSession } from '../../lib/session';
import { setup } from './view.testutil';
import {
  button, createVault, enabled, find, installBrowser, passBackup, removeBrowser, restore, reviewDeposit, reviewRegion, signReview, wipe, type Setup, type User,
} from './viewSteps.testutil';

beforeEach(installBrowser);
afterEach(removeBrowser);

/** A backup from before the deposit, a deposit, lost site data, restore, search. The note has no signer reference. */
async function recovered(user: User, s: Setup): Promise<void> {
  s.view();
  await createVault(user);
  const backup = await passBackup(user);
  await signReview(user, await reviewDeposit(user, s));
  await find('In the pool');
  await wipe(s);
  s.view();
  await restore(user, backup);
  await user.click(await enabled('Search for notes'));
  await find('Found 1 note.');
  await find('In the pool');
}

describe('return after recovery (the approval list may never approve the deposit)', () => {
  it('returns a recovered note with the loaded seller keys and scan', async () => {
    const user = userEvent.setup();
    const s = setup();
    await recovered(user, s);
    await user.click(await button('Prepare return'));
    const quit = await reviewRegion();
    const data = within(quit).getByTestId('calldata-0').textContent;
    await signReview(user, quit);
    await find('Returned to the depositing address');
    expect(parseTransaction(s.raws[1] as TransactionSerialized).data).toBe(data);
  }, 60_000);

  it.each([
    ['the scan is not loaded', (s: Setup) => { (s.app as unknown as { matches: unknown[] }).matches = []; }],
    ['the seller keys are not loaded', (s: Setup) => { clearSession(); (s.app as unknown as { session: unknown }).session = undefined; }],
  ])('says what to load, and prepares nothing, when %s', async (_name, unload) => {
    const user = userEvent.setup();
    const s = setup();
    await recovered(user, s);
    unload(s);
    await user.click(await enabled('Prepare return'));
    await find(/load the seller keys that received the payment and scan on Ethereum Sepolia/);
    expect(s.raws).toHaveLength(1);
  }, 60_000);
});

describe('incomplete recovery messaging', () => {
  it('shows unverified-deposit guidance without generic incomplete text when unverified > 0 and failures is empty', async () => {
    const user = userEvent.setup();
    const s = setup();
    const spy = vi.spyOn(PrivacyPoolsSession.prototype, 'recover').mockResolvedValueOnce({ notes: [], unverified: 2, failures: [], complete: false });
    try {
      s.view();
      await createVault(user);
      await user.click(await enabled('Search for notes'));
      await find('2 deposits could not be verified. Load the seller keys that received the payment, scan on Ethereum Sepolia, and search again. Deposits stay off until a search completes.');
      expect(screen.queryByText(/The search did not finish/)).toBeNull();
      expect(spy).toHaveBeenCalledTimes(1);
    } finally {
      spy.mockRestore();
    }
  }, 60_000);

  it('shows generic incomplete text without unverified guidance when failures is non-empty and unverified is 0', async () => {
    const user = userEvent.setup();
    const s = setup();
    const spy = vi.spyOn(PrivacyPoolsSession.prototype, 'recover').mockResolvedValueOnce({ notes: [], unverified: 0, failures: [{ message: 'rpc down' }], complete: false });
    try {
      s.view();
      await createVault(user);
      await user.click(await enabled('Search for notes'));
      await find('The search did not finish. Deposits stay off until a search completes.');
      expect(screen.queryByText(/could not be verified/)).toBeNull();
      expect(spy).toHaveBeenCalledTimes(1);
    } finally {
      spy.mockRestore();
    }
  }, 60_000);
});
