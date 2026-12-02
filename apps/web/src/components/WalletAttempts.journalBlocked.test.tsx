// @vitest-environment jsdom
/**
 * QA-I1: an unreadable wallet attempt journal keeps every wallet request blocked; the panel says so, gives recovery steps
 * that never treat a missing record as an unsent request, and offers a check that changes nothing and shows no record data.
 */
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { WalletAttempts } from './WalletAttempts';
import { ATTEMPT_JOURNAL_KEY } from '../lib/duplicateAttemptJournal';
import { updateJournalSnapshot } from '../lib/attemptJournalStorage';
import { clearSession } from '../lib/session';

const BLOCKED = /Wallet requests are blocked because this browser's wallet attempt journal cannot be read in full/;
const account = '1'.repeat(40);

beforeEach(() => { clearSession(); localStorage.clear(); sessionStorage.clear(); });
afterEach(() => { cleanup(); vi.restoreAllMocks(); clearSession(); });

it('QA-I1: says why requests are blocked, keeps the unreadable copy, and checks the copies without changing them', async () => {
  const committed = JSON.stringify([{
    id: '00000000-0000-4000-8000-000000000001', key: `0x${'a'.repeat(64)}`, chainId: 84532, account: `0x${account}`, kind: 'payment',
    createdAt: 1_700_000_000_000, status: 'submitted', hash: `0x${'b'.repeat(64)}`,
  }]);
  await updateJournalSnapshot(() => ({ result: undefined, snapshot: committed }));
  const corrupt = `[{"account":"0x${account}"`;
  localStorage.setItem(ATTEMPT_JOURNAL_KEY, corrupt);
  const setItem = vi.spyOn(Storage.prototype, 'setItem');
  const removeItem = vi.spyOn(Storage.prototype, 'removeItem');
  render(<WalletAttempts />);
  expect(await screen.findByText(BLOCKED)).toBeTruthy();
  expect(document.body.textContent).toContain('check your wallet\'s activity and a block explorer');
  const user = userEvent.setup();
  await user.click(screen.getByRole('button', { name: 'Check the journal copies (changes nothing)' }));
  expect(await screen.findByText(/Browser copy: unreadable\. Database copy: readable\. This tab's older copy: none\. All copies read in full: no\. Nothing was changed\./)).toBeTruthy();
  expect(document.body.textContent).not.toContain(account);
  expect(document.body.textContent).not.toContain('b'.repeat(64));
  expect(setItem).not.toHaveBeenCalled();
  expect(removeItem).not.toHaveBeenCalled();
  expect(localStorage.getItem(ATTEMPT_JOURNAL_KEY)).toBe(corrupt);
  expect((await updateJournalSnapshot((saved) => ({ result: saved, snapshot: saved as string }))).result).toBe(committed);
});

it('also explains the block when only the committed database copy is unreadable and the mirror reads fine', async () => {
  await updateJournalSnapshot(() => ({ result: undefined, snapshot: '[{"id":' }));
  localStorage.setItem(ATTEMPT_JOURNAL_KEY, '[]');
  render(<WalletAttempts />);
  expect(await screen.findByText(BLOCKED)).toBeTruthy();
  expect(localStorage.getItem(ATTEMPT_JOURNAL_KEY)).toBe('[]');
});

it('shows no blocked notice for a readable journal', async () => {
  const record = JSON.stringify([{
    id: '00000000-0000-4000-8000-000000000001', key: `0x${'a'.repeat(64)}`, chainId: 84532, account: `0x${account}`, kind: 'payment',
    createdAt: 1_700_000_000_000, status: 'unknown',
  }]);
  localStorage.setItem(ATTEMPT_JOURNAL_KEY, record);
  await updateJournalSnapshot(() => ({ result: undefined, snapshot: record }));
  render(<WalletAttempts />);
  // The panel renders (it has an entry) and its migration settles without a block.
  expect(await screen.findByText('Connect the relevant wallet account and chain to reveal its attempts.')).toBeTruthy();
  await waitFor(() => { expect(screen.queryByRole('button', { name: 'Check the journal copies (changes nothing)' })).toBeNull(); });
  await new Promise((resolve) => { setTimeout(resolve, 50); });
  expect(screen.queryByText(BLOCKED)).toBeNull();
});
