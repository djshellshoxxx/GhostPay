// @vitest-environment jsdom
import { screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { expect, it, vi } from 'vitest';
import { WalletAttempts } from './WalletAttempts';
import { beginAttempt, readAttempts } from '../lib/duplicateAttemptJournal';
import type { Services } from '../lib/services';
import { MockWallet } from '../test/mockWallet';
import { makeServices, renderWith } from '../test/render';

it('retries wallet discovery for history without connecting or changing the attempt', async () => {
  const user = userEvent.setup();
  const wallet = new MockWallet();
  beginAttempt({ key: `0x${'a'.repeat(64)}`, chainId: wallet.chainId, account: wallet.account, kind: 'payment' }, localStorage);
  const before = readAttempts();
  expect(before).toHaveLength(1);
  const discoverWallets = vi.fn<Services['discoverWallets']>()
    .mockResolvedValueOnce([])
    .mockResolvedValueOnce([{ id: 'mock', name: 'Mock Wallet', kind: 'eip6963', provider: wallet }]);
  const getRpc = vi.fn(() => Promise.reject(new Error('Unexpected status lookup')));
  renderWith(<WalletAttempts getRpc={getRpc} />, makeServices({ discoverWallets }));
  const find = await screen.findByRole('button', { name: 'Find wallet for history' });
  expect(discoverWallets).not.toHaveBeenCalled();

  await user.click(find);
  const guidance = await screen.findByText(/No browser wallet found/);
  expect(guidance.textContent).toContain('Unlock a wallet you trust and try again. For checkout,');
  // The history lookup has no invoice link on screen, so it says nothing about moving one to another browser.
  expect(document.body.textContent).not.toMatch(/another browser|link carries the invoice/);
  expect(readAttempts()).toEqual(before);

  await user.click(find);
  expect(await screen.findByRole('button', { name: 'Connect Mock Wallet' })).toBeTruthy();
  expect(screen.queryByText(/No browser wallet found/)).toBeNull();
  expect(discoverWallets).toHaveBeenCalledTimes(2);
  expect(wallet.calls).toEqual([]);
  expect(getRpc).not.toHaveBeenCalled();
  expect(readAttempts()).toEqual(before);
  expect(document.body.textContent).not.toContain(wallet.account);
});
