// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { notifyAppLock } from '../lib/appLock';
import * as journal from '../lib/duplicateAttemptJournal';
import type { WalletSession } from '../lib/wallet';
import { installTestLocks } from '../test/locks';
import { memoryIndexedDb } from '../test/memoryIndexedDb';
import { MockWallet } from '../test/mockWallet';
import * as common from './Common';
import { WalletAttempts } from './WalletAttempts';

const account = '0x1111111111111111111111111111111111111111';
const another = '0x2222222222222222222222222222222222222222';
const chainId = 84532;
const wallet: WalletSession = {
  account, chainId,
  wallet: { id: 'fixture', name: 'Fixture', kind: 'injected', provider: new MockWallet({ account, chainId }) },
};
const pass = 'violet comet maple lantern';
const input = (digit: string) => ({ key: `0x${digit.repeat(64)}`, account, chainId, kind: 'payment' as const });
const click = (name: string): void => { fireEvent.click(screen.getByRole('button', { name })); };
const fill = (name: string, value: string): void => { fireEvent.change(screen.getByLabelText(name), { target: { value } }); };
function deferredText(): { promise: Promise<string>; resolve: (text: string) => void } {
  let resolve!: (text: string) => void;
  const promise = new Promise<string>((finish) => { resolve = finish; });
  return { promise, resolve };
}
const download = (): void => {
  click('Back up wallet attempts');
  fill('Wallet attempts passphrase', pass);
  fill('Repeat wallet attempts passphrase', pass);
  click('Download encrypted attempts');
};
const check = (file: File): void => {
  click('Restore wallet attempts');
  fireEvent.change(screen.getByLabelText('Encrypted wallet attempts file'), { target: { files: [file] } });
  fill('Wallet attempts passphrase', pass);
  // jsdom does not populate the native FileList's required constraint from a synthetic change.
  const form = screen.getByRole('button', { name: 'Check this file' }).closest('form')!;
  fireEvent.submit(form);
};
const encryptedFile = (text: string): File => {
  const file = new File([text], 'ghostpay-wallet-attempts.txt');
  Object.defineProperty(file, 'text', { value: () => Promise.resolve(text) });
  return file;
};
const stored = () => journal.withAttemptJournal(journal.readAttempts);

beforeEach(() => { localStorage.clear(); sessionStorage.clear(); installTestLocks(); });
afterEach(() => { cleanup(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });

it('restores only the exporting account and chain in a fresh profile before a concurrent retry can reach a wallet', async () => {
  const getRpc = vi.fn(() => Promise.resolve(undefined));
  const save = vi.spyOn(common, 'downloadText').mockImplementation(() => undefined);
  const reopen = vi.spyOn(journal, 'openAttemptBackup');
  const active = await journal.withAttemptJournal((store) => journal.beginAttempt(input('a'), store));
  const dismissed = await journal.withAttemptJournal((store) => journal.beginAttempt(input('b'), store));
  await journal.withAttemptJournal((store) => journal.beginAttempt({ ...input('c'), account: another }, store));
  await journal.withAttemptJournal((store) => journal.beginAttempt({ ...input('d'), chainId: 11155111 }, store));
  const view = render(<WalletAttempts wallet={wallet} getRpc={getRpc} allowBackup />);
  await act(async () => { await journal.clearAttemptLocked(dismissed.id, true); });
  download();
  expect(screen.getByLabelText<HTMLInputElement>('Wallet attempts passphrase').value).toBe('');
  await screen.findByText(/Download started. The new file was checked in memory/, {}, { timeout: 60_000 });
  expect(save).toHaveBeenCalledOnce();
  const [name, encrypted] = save.mock.calls[0]!;
  expect(reopen.mock.calls[0]![0]).toBe(encrypted);
  expect(name).toBe('ghostpay-wallet-attempts.txt');
  for (const privateValue of [account, another, active.key, dismissed.key, pass]) expect(encrypted).not.toContain(privateValue);
  view.unmount();

  localStorage.clear();
  vi.stubGlobal('indexedDB', memoryIndexedDb());
  render(<WalletAttempts getRpc={getRpc} allowBackup />);
  expect(screen.queryByRole('button', { name: 'Back up wallet attempts' })).toBeNull();
  const file = new File([encrypted], name);
  const read = deferredText();
  Object.defineProperty(file, 'text', { value: () => read.promise });
  check(file);
  read.resolve(encrypted);
  const merge = await screen.findByRole('button', { name: 'Restore and merge attempts' }, { timeout: 60_000 });
  expect(screen.getByText(/holds 2 records. New here: 2. Already here: 0/)).toBeTruthy();
  expect(journal.readAttempts()).toEqual([]);
  fireEvent.click(merge);
  const dispatch = vi.fn();
  const retry = journal.withAttemptJournal((store) => journal.beginAttempt(input('b'), store), {}, dispatch).catch((e: unknown) => e);
  await screen.findByText(/Wallet attempts restored/, {}, { timeout: 60_000 });
  expect(await retry).toMatchObject({ translation: { key: journal.DUPLICATE_ATTEMPT_MESSAGE } });
  expect(dispatch).not.toHaveBeenCalled();
  expect(getRpc).not.toHaveBeenCalled();
  expect(document.body.textContent).not.toContain(account);
  expect(await journal.withAttemptJournal(journal.readAttempts)).toEqual([active, dismissed]);
}, 140_000);

it('a lock during encryption discards the form and the late download', async () => {
  const save = vi.spyOn(common, 'downloadText').mockImplementation(() => undefined);
  const pending = deferredText();
  vi.spyOn(journal, 'exportAttemptJournal').mockReturnValueOnce(pending.promise);
  render(<WalletAttempts wallet={wallet} allowBackup />);
  download();
  act(() => { notifyAppLock('manual'); });
  expect(screen.queryByLabelText('Wallet attempts passphrase')).toBeNull();
  await act(async () => { pending.resolve('discard'); await pending.promise; });
  expect(save).not.toHaveBeenCalled();
  expect(screen.queryByText(/Download started/)).toBeNull();
});

it('rejects an oversized backup before reading it or creating a guard', async () => {
  const file = new File(['x'.repeat(journal.MAX_ATTEMPT_JOURNAL_FILE_BYTES + 1)], 'oversized.txt');
  const read = vi.fn(() => Promise.resolve('not needed'));
  Object.defineProperty(file, 'text', { value: read });
  render(<WalletAttempts allowBackup />);
  check(file);
  expect(await screen.findByRole('alert')).toBeTruthy();
  expect(read).not.toHaveBeenCalled();
  expect(await journal.withAttemptJournal(journal.readAttempts)).toEqual([]);
});

it('names the combined limit when a good backup and the local attempts do not fit in one journal', async () => {
  const numbered = (n: number) => ({ ...input('0'), key: `0x${n.toString(16).padStart(64, '0')}` });
  const record = (from: number, count: number) => journal.withAttemptJournal((store) => {
    for (let n = from; n < from + count; n++) journal.beginAttempt(numbered(n), store);
  });
  await record(1, 100);
  const encrypted = await journal.exportAttemptJournal(pass, { account, chainId });

  localStorage.clear();
  vi.stubGlobal('indexedDB', memoryIndexedDb());
  await record(1_000, 29);
  const before = await journal.withAttemptJournal(journal.readAttempts);
  expect(before).toHaveLength(29);
  render(<WalletAttempts allowBackup />);
  check(encryptedFile(encrypted));
  const outcome = await screen.findByText(/safety limit when combined|Could not confirm the restore|Wallet attempts restored/, {}, { timeout: 60_000 });
  expect(outcome.textContent).toMatch(/safety limit when combined/);
  expect(await journal.withAttemptJournal(journal.readAttempts)).toEqual(before);
}, 140_000);

it('does not download a new backup that cannot be reopened', async () => {
  const save = vi.spyOn(common, 'downloadText').mockImplementation(() => undefined);
  vi.spyOn(journal, 'exportAttemptJournal').mockResolvedValueOnce('damaged');
  render(<WalletAttempts wallet={wallet} allowBackup />);
  download();
  expect((await screen.findByRole('alert')).textContent).toMatch(/could not be reopened in memory, so no file was downloaded/);
  expect(save).not.toHaveBeenCalled();
});

it('checks a file against the records here without changing them, and offers a merge only when it adds something', async () => {
  const paid = await journal.withAttemptJournal((store) => journal.beginAttempt(input('a'), store));
  const waiting = await journal.withAttemptJournal((store) => journal.beginAttempt(input('b'), store));
  await journal.withAttemptJournal((store) => { journal.finishAttempt(paid, `0x${'1'.repeat(64)}`, store); });
  const before = await stored();
  const added = { ...waiting, id: crypto.randomUUID(), key: input('c').key };
  const conflicting = { ...paid, status: 'submitted' as const, hash: `0x${'2'.repeat(64)}` };
  const open = vi.spyOn(journal, 'openAttemptBackup');
  render(<WalletAttempts allowBackup />);
  click('Restore wallet attempts');
  const submit = (active: readonly journal.WalletAttempt[]): void => {
    open.mockResolvedValueOnce({ active, dismissed: [] });
    fireEvent.change(screen.getByLabelText('Encrypted wallet attempts file'), { target: { files: [encryptedFile('fixture')] } });
    fill('Wallet attempts passphrase', pass);
    fireEvent.submit(screen.getByRole('button', { name: 'Check this file' }).closest('form')!);
  };
  const mergeButton = () => screen.queryByRole('button', { name: 'Restore and merge attempts' });

  submit(before);
  expect(await screen.findByText(/The file covers every record this browser holds/)).toBeTruthy();
  expect(mergeButton()).toBeNull();

  submit([waiting]);
  expect(await screen.findByText(/this file lacks or holds with less detail: 1/)).toBeTruthy();
  expect(mergeButton()).toBeNull();

  submit([conflicting, added]);
  expect(await screen.findByText(/New here: 1. Already here: 0. More detail for records here: 0. Conflicting: 1/)).toBeTruthy();
  expect(screen.getByRole('alert').textContent).toMatch(/cannot be merged. Nothing changed/);
  expect(mergeButton()).toBeNull();

  submit([waiting, added]);
  await waitFor(() => { expect(mergeButton()).toBeTruthy(); });
  expect(await stored()).toEqual(before);
  fill('Wallet attempts passphrase', 'another file');
  expect(mergeButton()).toBeNull();
  expect(await stored()).toEqual(before);
});
