// @vitest-environment jsdom
import { act, fireEvent, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { encodeGuards } from '../lib/attemptJournalGuards';
import { openJournalBackup, sealJournal } from '../lib/attemptJournalPortable';
import { enablePaymentGuards, updateJournalSnapshot } from '../lib/attemptJournalStorage';
import * as journal from '../lib/duplicateAttemptJournal';
import {
  beginAttempt, clearAttemptLocked, DUPLICATE_ATTEMPT_MESSAGE, importAttemptJournal,
  MAX_ATTEMPT_JOURNAL_PLAINTEXT_BYTES, migrateBrowserAttempts, parseAttemptJournalBackup, readAttempts,
  withAttemptJournal, type WalletAttempt,
} from '../lib/duplicateAttemptJournal';
import { MockWallet } from '../test/mockWallet';
import { makeServices, renderWith } from '../test/render';
import { approveWalletDisclosure } from '../test/walletDisclosure';
import * as common from './Common';
import { WalletAttempts } from './WalletAttempts';
import { WalletDisclosureProvider } from './WalletDisclosure';

const account = `0x${'1'.repeat(40)}` as const;
const chainId = 84532;
const passphrase = 'violet comet maple lantern';
const find = { name: 'Find wallet for history' };

function payment(n: number): WalletAttempt {
  return {
    id: `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`,
    key: `0x${n.toString(16).padStart(64, '0')}`, account, chainId, kind: 'payment',
    createdAt: 1_700_000_000_000 + n, status: 'unknown',
  };
}

beforeEach(() => { localStorage.clear(); sessionStorage.clear(); });
afterEach(() => { vi.restoreAllMocks(); });

async function restoreInAnotherTab(rows: WalletAttempt[], active: WalletAttempt[] = []): Promise<void> {
  // The other tab commits only IndexedDB. No localStorage change or same-tab journal event.
  await enablePaymentGuards();
  await updateJournalSnapshot(() => ({ result: undefined, snapshot: JSON.stringify(active), dismissed: encodeGuards(rows) }));
}

it.each(['focus', 'pageshow'])('recovers a committed payment missing from the active mirror on %s', async (event) => {
  const provider = new MockWallet({ account, chainId });
  const wallet = { account, chainId, wallet: { id: 'fixture', name: 'Test wallet', kind: 'injected' as const, provider } };
  const discoverWallets = vi.fn(() => Promise.resolve([]));
  const getRpc = vi.fn(() => Promise.resolve(undefined));
  const connected = event === 'pageshow';
  renderWith(<WalletAttempts allowBackup wallet={connected ? wallet : undefined} getRpc={getRpc} />, makeServices({ discoverWallets }));
  await act(async () => { await withAttemptJournal(readAttempts); });
  const hash = `0x${'a'.repeat(64)}`;
  const active = [{ ...payment(1), status: 'submitted' as const, hash }];
  if (connected) active.push({ ...payment(2), account: `0x${'2'.repeat(40)}`, status: 'submitted', hash: `0x${'b'.repeat(64)}` });
  await restoreInAnotherTab(connected ? [payment(3)] : [], active);
  expect(readAttempts()).toEqual([]);
  const repair = vi.spyOn(journal, 'withAttemptJournal');
  fireEvent(window, new Event(event));
  if (connected) {
    await screen.findByText(hash);
    expect(screen.getAllByRole('listitem')).toHaveLength(1);
    expect(screen.queryByText(/No recorded attempts/)).toBeNull();
  } else {
    await screen.findByRole('button', find);
    expect(document.body.textContent).not.toContain(hash);
    expect(document.body.textContent).not.toContain(account);
  }
  expect(readAttempts()).toEqual(active);
  expect(repair).toHaveBeenCalledOnce();
  expect(discoverWallets).not.toHaveBeenCalled();
  expect(provider.calls).toEqual([]);
  expect(getRpc).not.toHaveBeenCalled();
});

it('recovers a late hash on resume even when the same active attempt is already visible', async () => {
  const pending = await withAttemptJournal((store) => beginAttempt({ account, chainId, key: payment(1).key, kind: 'payment' }, store));
  const provider = new MockWallet({ account, chainId });
  const wallet = { account, chainId, wallet: { id: 'fixture', name: 'Test wallet', kind: 'injected' as const, provider } };
  const getRpc = vi.fn(() => Promise.resolve(undefined));
  renderWith(<WalletAttempts allowBackup wallet={wallet} getRpc={getRpc} />);
  await act(async () => { await withAttemptJournal(readAttempts); });
  expect(screen.getByText(/outcome unknown/i)).toBeTruthy();
  const submitted = { ...pending, status: 'submitted' as const, hash: `0x${'f'.repeat(64)}` };
  await restoreInAnotherTab([payment(2)], [submitted]);
  expect(await journal.diagnoseAttemptJournal()).toMatchObject({
    complete: true, mirrorRecords: 1, snapshotRecords: 1, activeMirrorBehind: true,
  });
  const probe = vi.spyOn(journal, 'diagnoseAttemptJournal');
  const repair = vi.spyOn(journal, 'withAttemptJournal');
  fireEvent(window, new Event('focus'));
  await screen.findByText(submitted.hash);
  expect(readAttempts()).toEqual([submitted]);
  expect(probe).toHaveBeenCalledOnce();
  expect(repair).toHaveBeenCalledOnce();
  expect(screen.queryByText(/outcome unknown/i)).toBeNull();
  for (const event of ['focus', 'pageshow']) {
    probe.mockClear();
    fireEvent(window, new Event(event));
    expect(probe).toHaveBeenCalledOnce();
    await act(async () => { await probe.mock.results[0]!.value; });
    expect(repair).toHaveBeenCalledOnce();
  }
  expect(provider.calls).toEqual([]);
  expect(getRpc).not.toHaveBeenCalled();
});

it.each(['focus', 'pageshow'])('finds newly restored guards on %s and ignores a late empty read', async (event) => {
  const before = await journal.diagnoseAttemptJournal();
  let finish!: (value: journal.AttemptJournalDiagnostic) => void;
  const held = new Promise<journal.AttemptJournalDiagnostic>((resolve) => { finish = resolve; });
  vi.spyOn(journal, 'diagnoseAttemptJournal').mockReturnValueOnce(held);
  const discoverWallets = vi.fn(() => Promise.resolve([]));
  renderWith(<WalletAttempts allowBackup />, makeServices({ discoverWallets }));
  await act(async () => { await withAttemptJournal(readAttempts); });
  await restoreInAnotherTab([payment(1)]);
  expect(screen.queryByRole('button', find)).toBeNull();
  fireEvent(window, new Event(event));
  await screen.findByRole('button', find);
  await act(async () => { finish(before); await held; });
  expect(screen.getByRole('button', find)).toBeTruthy();
  expect(discoverWallets).not.toHaveBeenCalled();
  expect(readAttempts()).toHaveLength(0);
  expect(document.body.textContent).not.toContain(account);
});

it('keeps the committed snapshot and reports a failed mirror repair until a later resume succeeds', async () => {
  renderWith(<WalletAttempts allowBackup />);
  await act(async () => { await withAttemptJournal(readAttempts); });
  const hash = `0x${'c'.repeat(64)}`;
  const active = [{ ...payment(9), status: 'submitted' as const, hash }];
  await restoreInAnotherTab([], active);
  const refused = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new Error('Mirror unavailable'); });
  fireEvent(window, new Event('focus'));
  const blocked = { name: 'Check journal copies without changing them' };
  await screen.findByRole('button', blocked);
  expect(refused).toHaveBeenCalledOnce();
  expect(document.body.textContent).not.toContain(account);
  expect(document.body.textContent).not.toContain(hash);
  expect(readAttempts()).toEqual([]);
  expect(await journal.diagnoseAttemptJournal()).toMatchObject({ complete: true, snapshotRecords: 1 });
  expect(refused).toHaveBeenCalledOnce();
  refused.mockRestore();
  fireEvent(window, new Event('pageshow'));
  await waitFor(() => { expect(readAttempts()).toEqual(active); });
  expect(screen.queryByRole('button', blocked)).toBeNull();
});

it('reports an empty connected wallet when all guards belong to another account or chain', async () => {
  const another = `0x${'2'.repeat(40)}` as const;
  const guards = Array.from({ length: 128 }, (_, i) => ({
    ...payment(i + 1), ...(i % 2 === 0 ? { account: another } : { chainId: 11155111 }),
  }));
  await restoreInAnotherTab(guards);
  const provider = new MockWallet({ account, chainId });
  const wallet = { account, chainId, wallet: { id: 'fixture', name: 'Test wallet', kind: 'injected' as const, provider } };
  renderWith(<WalletAttempts allowBackup wallet={wallet} />);
  expect(await screen.findByText(/No recorded attempts for this connected account and chain/)).toBeTruthy();
  expect(document.body.textContent).not.toContain(another);
  expect(document.body.textContent).not.toContain(payment(1).key);
  expect(provider.calls).toEqual([]);
  expect(await journal.diagnoseAttemptJournal()).not.toHaveProperty('ownerHasAttempts');
});

it('keeps the history connection after the last active payment is dismissed', async () => {
  const record = await withAttemptJournal((store) => beginAttempt({ account, chainId, key: payment(1).key, kind: 'payment' }, store));
  renderWith(<WalletAttempts allowBackup />);
  expect(await screen.findByRole('button', find)).toBeTruthy();
  await act(async () => { await clearAttemptLocked(record.id, true); });
  expect(readAttempts()).toHaveLength(0);
  expect(await screen.findByRole('button', find)).toBeTruthy();
  expect(document.body.textContent).not.toContain(account);
  expect(document.body.textContent).not.toContain(record.key);
  await expect(withAttemptJournal((store) => beginAttempt(record, store)))
    .rejects.toMatchObject({ translation: { key: DUPLICATE_ATTEMPT_MESSAGE } });
});

it('offers private export after a dismissed-only restore and reload when active history cannot fit all guards', async () => {
  const rows = Array.from({ length: 128 }, (_, i) => payment(i + 1));
  rows[0] = { ...payment(1), account: `0x${'2'.repeat(40)}` };
  rows[1] = { ...payment(2), chainId: 11155111 };
  const encrypted = await sealJournal(passphrase, () => Promise.resolve(`[[],${encodeGuards(rows)}]`));
  const provider = new MockWallet({ account, chainId });
  const discoverWallets = vi.fn(() => Promise.resolve([{ id: 'fixture', name: 'Test wallet', kind: 'injected' as const, provider }]));
  const save = vi.spyOn(common, 'downloadText').mockImplementation(() => undefined);
  const getRpc = vi.fn(() => Promise.resolve(undefined));
  const page = () => renderWith(
    <WalletDisclosureProvider scope="dismissed-payments"><WalletAttempts allowBackup getRpc={getRpc} /></WalletDisclosureProvider>,
    makeServices({ discoverWallets }),
  );
  const first = page();
  await act(async () => { await withAttemptJournal(readAttempts); });
  expect(screen.queryByRole('button', find)).toBeNull();
  await act(async () => { await importAttemptJournal(encrypted, passphrase); await migrateBrowserAttempts(); });
  expect(readAttempts()).toHaveLength(0);
  expect(await screen.findByRole('button', find)).toBeTruthy();
  first.unmount();
  page();
  const user = userEvent.setup();
  await screen.findByRole('button', find);
  expect(discoverWallets).not.toHaveBeenCalled();
  for (const field of [account, payment(3).key, '128']) expect(document.body.textContent).not.toContain(field);
  await user.selectOptions(screen.getByLabelText('Network for wallet history'), String(chainId));
  await user.click(screen.getByRole('button', find));
  await user.click(await screen.findByRole('button', { name: 'Connect Test wallet' }));
  expect(provider.calls).toEqual([]);
  await approveWalletDisclosure(user, 'eth_requestAccounts');
  await user.click(await screen.findByRole('button', { name: 'Back up wallet attempts' }));
  expect(screen.queryByText(/No recorded attempts/)).toBeNull();
  fireEvent.change(screen.getByLabelText('Wallet attempts passphrase'), { target: { value: passphrase } });
  fireEvent.change(screen.getByLabelText('Repeat wallet attempts passphrase'), { target: { value: passphrase } });
  await user.click(screen.getByRole('button', { name: 'Download encrypted attempts' }));
  await screen.findByText(/Download started/, {}, { timeout: 60_000 });
  expect(save).toHaveBeenCalledOnce();
  const plain = await openJournalBackup(save.mock.calls[0]![1], passphrase, MAX_ATTEMPT_JOURNAL_PLAINTEXT_BYTES);
  expect(parseAttemptJournalBackup(plain)).toEqual([[], rows.slice(2)]);
  expect(await withAttemptJournal(readAttempts)).toEqual(rows);
  expect(provider.calls.filter(({ method }) => /^eth_(?:send|sign)/.test(method))).toEqual([]);
  expect(getRpc).not.toHaveBeenCalled();
}, 120_000);
