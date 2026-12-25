// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { notifyAppLock } from '../lib/appLock';
import { SEPOLIA, SELLER, TX, validRecord } from '../lib/activity/testkit.testutil';
import { beginAttempt, finishReturnedAttempt, withAttemptJournal } from '../lib/duplicateAttemptJournal';
import * as vaultApi from '../lib/reconciliationVault';
import { MockWallet } from '../test/mockWallet';
import { WalletAttempts } from './WalletAttempts';
import { ReconciliationLedger } from './ReconciliationLedger';

afterEach(() => { cleanup(); vi.restoreAllMocks(); localStorage.clear(); sessionStorage.clear(); });

it('opens only the connected account journal and forgets the view on lock', async () => {
  const account = `0x${'b'.repeat(40)}` as const;
  const other = `0x${'a'.repeat(64)}`;
  for (const [owner, hash] of [[account, TX], [`0x${'e'.repeat(40)}`, other]] as const) {
    const attempt = await withAttemptJournal(store => beginAttempt({ account: owner, chainId: SEPOLIA, key: hash, kind: 'payment' }, store));
    await finishReturnedAttempt(attempt, hash);
  }
  const provider = new MockWallet({ account, chainId: SEPOLIA });
  const view = render(<WalletAttempts />);
  expect(screen.queryByText('Search wallet request history')).toBeNull();
  view.rerender(<WalletAttempts wallet={{ account, chainId: SEPOLIA, wallet: { provider, kind: 'injected', name: 'Test', id: 'test' } }} />);
  fireEvent.click(await screen.findByText('Search wallet request history'));
  const history = within(await screen.findByRole('region', { name: 'Recorded wallet requests' }));
  expect(history.getByText(TX)).toBeTruthy();
  expect(history.queryByText(other)).toBeNull();
  expect(history.getByText('Submitted (unobserved)', { selector: 'span' })).toBeTruthy();
  act(() => { notifyAppLock('manual'); });
  expect(document.body.textContent).not.toContain(TX);
});

it('shows historical evidence only after vault unlock and drops it on chain change', async () => {
  const data = new Map<string, string>();
  const vault = new vaultApi.ReconciliationVault({
    read: key => Promise.resolve(data.get(key) ?? null),
    compareAndSwap: (key, expected, next, guard) => {
      guard();
      if ((data.get(key) ?? null) !== expected) return Promise.resolve(false);
      data.set(key, next);
      return Promise.resolve(true);
    },
  }, { sellerKeyId: SELLER, chainId: SEPOLIA }, () => undefined);
  await vault.unlock(new Uint8Array(32).fill(7));
  await vault.save(validRecord());
  vi.spyOn(vaultApi, 'createCurrentReconciliationVault').mockResolvedValue(vault);
  const panel = (chainId: number) => <ReconciliationLedger sellerKeyId={SELLER} matches={[]} scanMatchesCurrentScope chainId={chainId} />;
  const view = render(panel(SEPOLIA));
  expect(screen.queryByText('Search saved payment activity')).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: 'Unlock encrypted reconciliation vault' }));
  fireEvent.click(await screen.findByText('Search saved payment activity'));
  const history = within(await screen.findByRole('region', { name: 'Saved payment observations' }));
  expect(history.getByText(TX)).toBeTruthy();
  expect(history.getByText('Observed at scan', { selector: 'span' })).toBeTruthy();
  view.rerender(panel(84532));
  expect(document.body.textContent).not.toContain(TX);
  expect(screen.queryByText('Search saved payment activity')).toBeNull();
});
