// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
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
const restore = (file: File): void => {
  click('Restore wallet attempts');
  fireEvent.change(screen.getByLabelText('Encrypted wallet attempts file'), { target: { files: [file] } });
  fill('Wallet attempts passphrase', pass);
  // jsdom does not populate the native FileList's required constraint from a synthetic change.
  const form = screen.getByRole('button', { name: 'Restore and merge attempts' }).closest('form')!;
  fireEvent.submit(form);
};

beforeEach(() => { localStorage.clear(); sessionStorage.clear(); installTestLocks(); });
afterEach(() => { cleanup(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });

it('restores only the exporting account and chain in a fresh profile before a concurrent retry can reach a wallet', async () => {
  const getRpc = vi.fn(() => Promise.resolve(undefined));
  const save = vi.spyOn(common, 'downloadText').mockImplementation(() => undefined);
  const active = await journal.withAttemptJournal((store) => journal.beginAttempt(input('a'), store));
  const dismissed = await journal.withAttemptJournal((store) => journal.beginAttempt(input('b'), store));
  await journal.withAttemptJournal((store) => journal.beginAttempt({ ...input('c'), account: another }, store));
  await journal.withAttemptJournal((store) => journal.beginAttempt({ ...input('d'), chainId: 11155111 }, store));
  const view = render(<WalletAttempts wallet={wallet} getRpc={getRpc} allowBackup />);
  await act(async () => { await journal.clearAttemptLocked(dismissed.id, true); });
  download();
  expect(screen.getByLabelText<HTMLInputElement>('Wallet attempts passphrase').value).toBe('');
  await screen.findByText(/Download started/, {}, { timeout: 60_000 });
  expect(save).toHaveBeenCalledOnce();
  const [name, encrypted] = save.mock.calls[0]!;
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
  restore(file);
  const dispatch = vi.fn();
  const retry = journal.withAttemptJournal((store) => journal.beginAttempt(input('b'), store), {}, dispatch).catch((e: unknown) => e);
  read.resolve(encrypted);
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
  restore(file);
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
  const file = new File([encrypted], 'ghostpay-wallet-attempts.txt');
  Object.defineProperty(file, 'text', { value: () => Promise.resolve(encrypted) });
  restore(file);
  const outcome = await screen.findByText(/safety limit when combined|Could not confirm the restore|Wallet attempts restored/, {}, { timeout: 60_000 });
  expect(outcome.textContent).toMatch(/safety limit when combined/);
  expect(await journal.withAttemptJournal(journal.readAttempts)).toEqual(before);
}, 140_000);
