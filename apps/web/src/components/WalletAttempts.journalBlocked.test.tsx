// @vitest-environment jsdom
import { act, cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { WalletAttempts } from './WalletAttempts';
import * as journal from '../lib/duplicateAttemptJournal';
import { ATTEMPT_JOURNAL_KEY, type WalletAttempt } from '../lib/duplicateAttemptJournal';
import { enablePaymentGuards, readJournalCopies, readJournalSnapshot, updateJournalSnapshot } from '../lib/attemptJournalStorage';
import { UserFacingError } from '../lib/errors';
import { clearSession } from '../lib/session';

const BLOCKED = /New transactions are blocked because this browser cannot read the full wallet attempt journal/;
const CHECK = 'Check journal copies without changing them';
const account = `0x${'1'.repeat(40)}`;
const hash = `0x${'b'.repeat(64)}`;
const record = (n: number): WalletAttempt => ({
  id: `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`,
  key: `0x${n.toString(16).padStart(64, '0')}`, chainId: 84532, account, kind: 'payment',
  createdAt: 1_700_000_000_000, status: 'submitted', hash,
});

beforeEach(() => { clearSession(); localStorage.clear(); sessionStorage.clear(); });
afterEach(() => { cleanup(); vi.restoreAllMocks(); clearSession(); });

it('explains a blocked journal and reports only copy statuses without changing the evidence or contacting an RPC', async () => {
  const committed = JSON.stringify([record(1)]);
  await updateJournalSnapshot(() => ({ result: undefined, snapshot: committed }));
  const corrupt = `[{"account":"${account}"`;
  localStorage.setItem(ATTEMPT_JOURNAL_KEY, corrupt);
  const setItem = vi.spyOn(Storage.prototype, 'setItem');
  const removeItem = vi.spyOn(Storage.prototype, 'removeItem');
  const getRpc = vi.fn(() => Promise.resolve(undefined));
  render(<WalletAttempts getRpc={getRpc} />);
  expect(await screen.findByText(BLOCKED)).toBeTruthy();
  expect(document.body.textContent).toContain('Check your wallet activity and a block explorer before paying again.');
  expect(document.body.textContent).toContain('Keep this tab open and do not clear site data.');
  await userEvent.setup().click(screen.getByRole('button', { name: CHECK }));
  expect(await screen.findByText(/Browser copy is unreadable\. Database copy is readable\. Older tab copy is absent\. Can the copies be combined\? No\. No data changed\./)).toBeTruthy();
  for (const detail of [account, hash, record(1).id, record(1).key, String(record(1).createdAt)]) {
    expect(document.body.textContent).not.toContain(detail);
  }
  expect(getRpc).not.toHaveBeenCalled();
  expect(setItem).not.toHaveBeenCalled();
  expect(removeItem).not.toHaveBeenCalled();
  expect(localStorage.getItem(ATTEMPT_JOURNAL_KEY)).toBe(corrupt);
  expect(await readJournalSnapshot()).toBe(committed);
});

it('also explains a refusal hidden in the committed database when the local mirror is empty', async () => {
  await updateJournalSnapshot(() => ({ result: undefined, snapshot: '[{"id":' }));
  localStorage.setItem(ATTEMPT_JOURNAL_KEY, '[]');
  render(<WalletAttempts />);
  expect(await screen.findByText(BLOCKED)).toBeTruthy();
  await userEvent.setup().click(screen.getByRole('button', { name: CHECK }));
  expect(await screen.findByText(/Database copy is unreadable/)).toBeTruthy();
  expect(localStorage.getItem(ATTEMPT_JOURNAL_KEY)).toBe('[]');
  expect(await readJournalSnapshot()).toBe('[{"id":');
});

it.each(['count', 'bytes'] as const)('identifies the combined %s limit, preserving both readable copies', async (limit) => {
  const rows = Array.from({ length: limit === 'count' ? 129 : 128 }, (_, i) => limit === 'count' ? record(i) : {
    ...record(i), nonce: i, replacements: Array.from({ length: 8 }, (__, j) => `0x${(1000 + i * 10 + j).toString(16).padStart(64, '0')}`),
  });
  if (limit === 'bytes') expect(JSON.stringify(rows).length).toBeGreaterThan(100_000);
  const db = JSON.stringify(rows.slice(0, 64));
  const local = JSON.stringify(rows.slice(64));
  await updateJournalSnapshot(() => ({ result: undefined, snapshot: db }));
  localStorage.setItem(ATTEMPT_JOURNAL_KEY, local);
  render(<WalletAttempts />);
  expect(await screen.findByText(/exceed the journal's safety limit when combined/i)).toBeTruthy();
  await userEvent.setup().click(await screen.findByRole('button', { name: CHECK }));
  expect(await screen.findByText(/Browser copy is readable\. Database copy is readable\. Older tab copy is absent\. Can the copies be combined\? No\./)).toBeTruthy();
  expect(screen.queryByRole('button', { name: /clear|reset/i })).toBeNull();
  expect(localStorage.getItem(ATTEMPT_JOURNAL_KEY)).toBe(local);
  expect(await readJournalSnapshot()).toBe(db);
});

it('keeps conflicting copies distinct from a capacity refusal', async () => {
  const db = JSON.stringify([record(1)]);
  await updateJournalSnapshot(() => ({ result: undefined, snapshot: db }));
  localStorage.setItem(ATTEMPT_JOURNAL_KEY, JSON.stringify([{ ...record(1), hash: `0x${'c'.repeat(64)}` }]));
  render(<WalletAttempts />);
  expect(await screen.findByText(BLOCKED)).toBeTruthy();
  expect(screen.queryByText(/exceed the journal's safety limit when combined/i)).toBeNull();
  expect(await readJournalSnapshot()).toBe(db);
});

it('does not warn about a readable journal after migration', async () => {
  const current = JSON.stringify([record(1)]);
  sessionStorage.setItem(ATTEMPT_JOURNAL_KEY, current);
  render(<WalletAttempts />);
  await waitFor(() => { expect(sessionStorage.getItem(ATTEMPT_JOURNAL_KEY)).toBeNull(); });
  expect(await readJournalSnapshot()).toBe(current);
  expect(screen.queryByRole('button', { name: CHECK })).toBeNull();
  expect(screen.queryByText(BLOCKED)).toBeNull();
});

it('identifies a damaged dismissed list without blaming the readable snapshot or exposing records', async () => {
  await enablePaymentGuards();
  const snapshot = JSON.stringify([record(1)]);
  const dismissed = '{bad row';
  await updateJournalSnapshot(() => ({ result: undefined, snapshot, dismissed }));
  const getRpc = vi.fn(() => Promise.resolve(undefined));
  render(<WalletAttempts getRpc={getRpc} />);
  expect(await screen.findByText(BLOCKED)).toBeTruthy();
  await userEvent.setup().click(screen.getByRole('button', { name: CHECK }));
  expect(await screen.findByText(/Database copy is readable/)).toBeTruthy();
  expect(screen.getByText(/The dismissed payments list is unreadable/)).toBeTruthy();
  for (const detail of [account, hash, dismissed]) expect(document.body.textContent).not.toContain(detail);
  expect(getRpc).not.toHaveBeenCalled();
  expect(await readJournalCopies()).toEqual({ snapshot, dismissed });
});

it('clears a temporary journal error on focus once diagnosis completes cleanly without writing', async () => {
  const local = window.localStorage.getItem.bind(window.localStorage);
  let failOnce = true;
  const spy = vi.spyOn(Storage.prototype, 'getItem').mockImplementation(function (this: Storage, k: string) {
    if (this === window.localStorage && k === ATTEMPT_JOURNAL_KEY && failOnce) {
      failOnce = false;
      throw new DOMException('temporarily unavailable', 'SecurityError');
    }
    return local(k);
  });
  const setItem = vi.spyOn(Storage.prototype, 'setItem');
  const removeItem = vi.spyOn(Storage.prototype, 'removeItem');
  try {
    render(<WalletAttempts allowBackup />);
    expect(await screen.findByText(BLOCKED)).toBeTruthy();
    window.dispatchEvent(new Event('focus'));
    await waitFor(() => { expect(screen.queryByText(BLOCKED)).toBeNull(); });
    expect(setItem).not.toHaveBeenCalled();
    expect(removeItem).not.toHaveBeenCalled();
  } finally {
    spy.mockRestore();
  }
});

it('keeps the blocked journal error visible on focus while the database copy remains corrupt', async () => {
  await updateJournalSnapshot(() => ({ result: undefined, snapshot: '[{"id":' }));
  localStorage.setItem(ATTEMPT_JOURNAL_KEY, '[]');
  render(<WalletAttempts allowBackup />);
  expect(await screen.findByText(BLOCKED)).toBeTruthy();
  const real = journal.diagnoseAttemptJournal;
  let last: Promise<journal.AttemptJournalDiagnostic> | undefined;
  const probe = vi.spyOn(journal, 'diagnoseAttemptJournal').mockImplementation((owner) => {
    last = real(owner);
    return last;
  });
  window.dispatchEvent(new Event('focus'));
  expect(probe).toHaveBeenCalledOnce();
  await act(async () => { await last; });
  expect(screen.getByText(BLOCKED)).toBeTruthy();
  expect(await readJournalSnapshot()).toBe('[{"id":');
});

it('does not clear a migration error on focus even when diagnosis completes cleanly', async () => {
  const migrate = vi.spyOn(journal, 'migrateBrowserAttempts').mockRejectedValueOnce(
    new UserFacingError('Migration failed'),
  );
  const real = journal.diagnoseAttemptJournal;
  let last: Promise<journal.AttemptJournalDiagnostic> | undefined;
  try {
    render(<WalletAttempts allowBackup />);
    expect(await screen.findByText('Migration failed')).toBeTruthy();
    const probe = vi.spyOn(journal, 'diagnoseAttemptJournal').mockImplementation((owner) => {
      last = real(owner);
      return last;
    });
    window.dispatchEvent(new Event('focus'));
    expect(probe).toHaveBeenCalledOnce();
    const seen: { complete: boolean | undefined } = { complete: undefined };
    await act(async () => { seen.complete = (await last)?.complete; });
    expect(seen.complete).toBe(true);
    expect(screen.getByText('Migration failed')).toBeTruthy();
  } finally {
    migrate.mockRestore();
  }
});
