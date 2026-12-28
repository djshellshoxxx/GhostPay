// @vitest-environment jsdom
import { act, fireEvent, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { encodeGuards } from '../lib/attemptJournalGuards';
import { openJournalBackup, sealJournal } from '../lib/attemptJournalPortable';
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
