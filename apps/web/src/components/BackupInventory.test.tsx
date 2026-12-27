// @vitest-environment jsdom
import { File as BrowserFile } from 'node:buffer';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { hexToBytes } from '@noble/hashes/utils.js';
import keys from '../../../../test-vectors/seller-keystore-v1.json';
import stealth from '../../../../test-vectors/stealth-export.json';
import tags from '../../../../test-vectors/tags.json';
import { BACKUP_INVENTORY_FILENAME } from '@ghostpay/ux-vault/portable';
import { notifyAppLock } from '../lib/appLock';
import { ATTEMPT_JOURNAL_KEY, type WalletAttempt } from '../lib/duplicateAttemptJournal';
import {
  captureSessionVersionGuard, clearSession, exportKeystore, generateSession, getSessionBackup, getSessionPublic, markKeystoreDownloaded,
} from '../lib/session';
import * as inventory from '../lib/backupInventory';
import * as common from './Common';
import { BackupInventory } from './BackupInventory';

const pass = 'helium yellow grove ocean lavender';
const fields = (label: string, files: readonly BrowserFile[]): void => {
  fireEvent.change(screen.getByLabelText(label), { target: { files } });
};
const fill = (label: string, value: string): void => { fireEvent.change(screen.getByLabelText(label), { target: { value } }); };
const submit = (name: string): void => { fireEvent.submit(screen.getByRole('button', { name }).closest('form')!); };
async function open(): Promise<void> {
  render(<BackupInventory />);
  fireEvent.click(screen.getByText('Encrypted backup inventory'));
  await screen.findByLabelText('Saved backup files');
}
function create(file: BrowserFile): void {
  fields('Saved backup files', [file]);
  fill('Inventory passphrase', pass);
  fill('Repeat inventory passphrase', pass);
  fireEvent.click(screen.getByLabelText('Tor or temporary session'));
  submit('Download encrypted inventory');
}
afterEach(() => { cleanup(); clearSession(); vi.restoreAllMocks(); });

it('compares actual files in a fresh session without verifying or replacing the only loaded keys', async () => {
  const save = vi.spyOn(common, 'downloadText').mockImplementation(() => undefined);
  const seller = generateSession();
  const text = await exportKeystore(pass, { N: 1 << 14 });
  markKeystoreDownloaded(captureSessionVersionGuard());
  const file = new BrowserFile([text], 'ghostpay-keystore.json');
  await open();
  create(file);
  expect(screen.getByLabelText<HTMLInputElement>('Inventory passphrase').value).toBe('');
  await screen.findByText(/Inventory download started/, {}, { timeout: 60_000 });
  expect(save).toHaveBeenCalledOnce();
  const [name, sealed] = save.mock.calls[0]!;
  expect(name).toBe(BACKUP_INVENTORY_FILENAME);
  expect(JSON.parse(sealed)).toMatchObject({ sessionProfile: 'tor-ephemeral', count: 1 });
  expect(getSessionBackup()).toMatchObject({ verified: false, backedUp: true });
  expect(getSessionPublic()).toBe(seller);
  cleanup();
  clearSession();
  await open();
  fireEvent.click(screen.getByRole('button', { name: 'Check saved inventory' }));
  // Cancel while a valid header is still being read. Neither the bytes nor the passphrase prompt may survive.
  const delayed = new BrowserFile([sealed], name);
  const lateBytes = await delayed.arrayBuffer();
  let resolve!: (bytes: ArrayBuffer) => void;
  const read = new Promise<ArrayBuffer>((done) => { resolve = done; });
  vi.spyOn(delayed, 'arrayBuffer').mockReturnValueOnce(read);
  fields('Encrypted inventory file', [delayed]);
  fireEvent.click(screen.getByRole('button', { name: 'Clear selection' }));
  await act(async () => { resolve(lateBytes); await read; });
  expect(new Uint8Array(lateBytes).every((byte) => byte === 0)).toBe(true);
  expect(screen.queryByLabelText('Inventory passphrase')).toBeNull();
  expect(screen.queryByRole('alert')).toBeNull();
  const compare = async (artifact: BrowserFile): Promise<void> => {
    fields('Encrypted inventory file', [new BrowserFile([sealed], name)]);
    await screen.findByLabelText('Inventory passphrase');
    fields('Saved backup files', [artifact]);
    fill('Inventory passphrase', pass);
    submit('Compare saved files');
  };
  await compare(file);
  await screen.findByText(/All selected files match/, {}, { timeout: 60_000 });
  expect(getSessionPublic()).toBeUndefined();
  await compare(new BrowserFile([text + ' '], file.name));
  expect(screen.queryByText(/All selected files match/)).toBeNull();
  await screen.findByText(/Files differ/, {}, { timeout: 60_000 });
  expect(save).toHaveBeenCalledOnce();
  expect(getSessionPublic()).toBeUndefined();
  for (const value of [seller.metaAddress, seller.signerPublicKey, pass, text, sealed]) {
    expect(document.body.innerHTML).not.toContain(value);
  }
}, 120_000);

it('adds distinct files with the same fixed name only when requested and clears selections on submit', async () => {
  const save = vi.spyOn(common, 'downloadText').mockImplementation(() => undefined);
  const files = tags.valid.slice(0, 2).map(({ archiveHex }) => new BrowserFile([hexToBytes(archiveHex)], 'ghostpay-tags.gpa'));
  await open();
  const add = 'Add files from another folder';
  expect(screen.queryByLabelText(add)).toBeNull();
  fields('Saved backup files', [files[0]!]);
  fields(add, [files[1]!]);
  expect(screen.getByText('Selected files 2')).toBeTruthy();
  fields('Saved backup files', [files[1]!]);
  expect(screen.getByText('Selected files 1')).toBeTruthy();
  fields(add, [files[0]!]);
  fill('Inventory passphrase', pass);
  fill('Repeat inventory passphrase', pass);
  submit('Download encrypted inventory');
  expect(screen.queryByLabelText(add)).toBeNull();
  await screen.findByText(/Inventory download started/, {}, { timeout: 60_000 });
  const [name, sealed] = save.mock.calls[0]!;
  expect(JSON.parse(sealed)).toMatchObject({ sessionProfile: 'standard', count: 2 });
  fireEvent.click(screen.getByRole('button', { name: 'Check saved inventory' }));
  fields('Encrypted inventory file', [new BrowserFile([sealed], name)]);
  await screen.findByLabelText('Inventory passphrase');
  fields('Saved backup files', [files[0]!]);
  fields(add, [files[1]!]);
  fill('Inventory passphrase', pass);
  submit('Compare saved files');
  expect(screen.queryByLabelText(add)).toBeNull();
  await screen.findByText(/All selected files match/, {}, { timeout: 60_000 });
  expect(document.body.innerHTML).not.toContain(files[0]!.name);
  expect(save).toHaveBeenCalledOnce();
}, 120_000);

it('asks for no passphrase when a saved inventory cannot be recognized', async () => {
  await open();
  fireEvent.click(screen.getByRole('button', { name: 'Check saved inventory' }));
  expect(screen.queryByLabelText('Inventory passphrase')).toBeNull();
  fields('Encrypted inventory file', [new BrowserFile(['{"format":"ghostpay-backup-inventory-v2"}'], 'my-private-name.json')]);
  await screen.findByRole('alert');
  expect(screen.queryByLabelText('Inventory passphrase')).toBeNull();
  expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Compare saved files' }).disabled).toBe(true);
  expect(document.body.innerHTML).not.toContain('my-private-name.json');
});

it('refuses a cumulative over-limit selection without hashing a partial set', async () => {
  const file = new BrowserFile(['text'], 'private-file-1.json');
  const read = vi.spyOn(file, 'arrayBuffer');
  await open();
  fields('Saved backup files', Array<BrowserFile>(256).fill(file));
  fields('Add files from another folder', [file]);
  expect(screen.queryByText(/Selected files/)).toBeNull();
  expect(screen.getByText(/Too many files/)).toBeTruthy();
  expect(read).not.toHaveBeenCalled();
  expect(document.body.innerHTML).not.toContain(file.name);
});

it.each(['lock', 'close', 'clear', 'replace', 'unmount'])('rejects a delayed download after %s', async (reason) => {
  const save = vi.spyOn(common, 'downloadText').mockImplementation(() => undefined);
  let finish!: (text: string) => void;
  const pending = new Promise<string>((done) => { finish = done; });
  const write = vi.spyOn(inventory, 'createSavedInventory').mockReturnValue(pending);
  await open();
  create(new BrowserFile(['test'], 'ghostpay-keystore.json'));
  expect(write).toHaveBeenCalledOnce();
  if (reason === 'lock') act(() => { notifyAppLock('manual'); });
  if (reason === 'close') fireEvent.click(screen.getByText('Encrypted backup inventory'));
  if (reason === 'clear') fireEvent.click(screen.getByRole('button', { name: 'Clear selection' }));
  if (reason === 'replace') act(() => { generateSession(); });
  if (reason === 'unmount') cleanup();
  await act(async () => { finish('stale'); await pending; });
  expect(save).not.toHaveBeenCalled();
  expect(screen.queryByText(/Inventory download started/)).toBeNull();
});

it('clears a partial credential on lock and never echoes a filename or an error from disk', async () => {
  const save = vi.spyOn(common, 'downloadText').mockImplementation(() => undefined);
  const privateName = 'personal-name-71.txt';
  await open();
  fill('Inventory passphrase', pass);
  act(() => { notifyAppLock('idle'); });
  expect(screen.getByLabelText<HTMLInputElement>('Inventory passphrase').value).toBe('');
  const file = new BrowserFile(['text'], privateName);
  vi.spyOn(file, 'arrayBuffer').mockRejectedValue(new Error(privateName));
  create(file);
  await screen.findByText(/Could not create the inventory/);
  expect(screen.queryByText(/Selected files/)).toBeNull();
  expect(document.body.innerHTML).not.toContain(privateName);
  expect(save).not.toHaveBeenCalled();
});

const signal = new AbortController().signal;
afterEach(() => { localStorage.clear(); });
const saved = (name: string, text: string): BrowserFile => new BrowserFile([text], name);
// The component tests use a Node file because jsdom's lacks `arrayBuffer`; the library only reads name, size and bytes.
const clear = { readable: true, unresolved: false } as const;
const seal = (files: readonly BrowserFile[], profile: 'standard' | 'tor-ephemeral'): Promise<string> =>
  inventory.createSavedInventory(files as unknown as File[], profile, pass, signal, () => Promise.resolve(clear));
const attempt = (kind: WalletAttempt['kind']): WalletAttempt => ({
  id: '00000000-0000-4000-8000-000000000001', key: `0x${'1'.padStart(64, '0')}`, chainId: 84532, account: `0x${'1'.repeat(40)}`,
  kind, createdAt: 1_700_000_000_000, status: 'submitted', hash: `0x${'b'.repeat(64)}`,
});

async function compareWith(sealed: string, artifacts: readonly BrowserFile[]): Promise<void> {
  fireEvent.click(screen.getByRole('button', { name: 'Check saved inventory' }));
  fields('Encrypted inventory file', [new BrowserFile([sealed], BACKUP_INVENTORY_FILENAME)]);
  await screen.findByLabelText('Inventory passphrase');
  fields('Saved backup files', artifacts);
  fill('Inventory passphrase', pass);
  submit('Compare saved files');
}

it('renders one distinct reason for each blocker, under the same lead-in sentence', async () => {
  const master = saved('ghostpay-stealth-master.json', stealth.files.master.text);
  const publicRecord = saved('ghostpay-stealth-public.json', stealth.files.public.text);
  const tag = new BrowserFile([hexToBytes(tags.valid[0]!.archiveHex)], 'ghostpay-tags.gpa');
  const sealed = await seal([master, publicRecord], 'standard');
  const seller = saved('ghostpay-keystore.json', keys.files.valid.text);
  const temporary = await seal([seller], 'tor-ephemeral');
  const lead = /^Files differ from the inventory/;
  await open();

  await compareWith(sealed, [master, saved(publicRecord.name, stealth.files.public.text + ' ')]);
  await screen.findByText(lead, {}, { timeout: 60_000 });
  expect(screen.getByText('A selected file has the name of a saved file but different contents.')).toBeTruthy();
  expect(screen.queryByText(/not in the inventory/)).toBeNull();

  await compareWith(sealed, [publicRecord]);
  await screen.findByText('A required file from the inventory was not selected.', {}, { timeout: 60_000 });
  expect(screen.getByText(lead)).toBeTruthy();

  await compareWith(sealed, [master, publicRecord, tag]);
  await screen.findByText('A selected file is not in the inventory.', {}, { timeout: 60_000 });
  expect(screen.getByText(lead)).toBeTruthy();

  await compareWith(temporary, [tag]);
  await screen.findByText(/No matching seller keystore or master backup was selected/, {}, { timeout: 60_000 });
  expect(screen.getByText('A required file from the inventory was not selected.')).toBeTruthy();
  expect(screen.getByText('A selected file is not in the inventory.')).toBeTruthy();
  expect(document.body.innerHTML).not.toContain(tag.name);
  expect(document.body.innerHTML).not.toContain(seller.name);
}, 180_000);

it('flags unresolved payments with no journal file, and an unreadable journal, separately from file differences', async () => {
  const master = saved('ghostpay-stealth-master.json', stealth.files.master.text);
  const sealed = await seal([master], 'standard');
  await open();
  // Approvals are not payments.
  localStorage.setItem(ATTEMPT_JOURNAL_KEY, JSON.stringify([attempt('approval')]));
  await compareWith(sealed, [master]);
  await screen.findByText(/All selected files match/, {}, { timeout: 60_000 });

  localStorage.setItem(ATTEMPT_JOURNAL_KEY, JSON.stringify([attempt('payment')]));
  await compareWith(sealed, [master]);
  await screen.findByText(/no matching wallet attempts file is in the inventory/, {}, { timeout: 60_000 });
  expect(screen.queryByText(/All selected files match/)).toBeNull();
  expect(screen.queryByText(/^Files differ from the inventory/)).toBeNull();
  expect(screen.getByText(/^The selected files match, but/)).toBeTruthy();
  expect(document.body.innerHTML).not.toContain('b'.repeat(64));

  localStorage.setItem(ATTEMPT_JOURNAL_KEY, '[{"account":');
  await compareWith(sealed, [master]);
  await screen.findByText(/wallet attempt journal cannot be read/, {}, { timeout: 60_000 });
  expect(screen.queryByText(/All selected files match/)).toBeNull();
  expect(screen.queryByText(/no matching wallet attempts file/)).toBeNull();
}, 180_000);

it('refuses to seal a temporary-session inventory over unresolved attempts and explains why', async () => {
  const save = vi.spyOn(common, 'downloadText').mockImplementation(() => undefined);
  localStorage.setItem(ATTEMPT_JOURNAL_KEY, JSON.stringify([attempt('payment')]));
  await open();
  create(saved('ghostpay-keystore.json', keys.files.valid.text));
  await screen.findByText(/Unresolved wallet attempts exist or cannot be read/, {}, { timeout: 60_000 });
  expect(screen.queryByText(/Could not create the inventory/)).toBeNull();
  expect(save).not.toHaveBeenCalled();
});

it('names a newer inventory version or an oversized file instead of a generic header error', async () => {
  await open();
  fireEvent.click(screen.getByRole('button', { name: 'Check saved inventory' }));
  fields('Encrypted inventory file', [new BrowserFile(['{"format":"ghostpay-backup-inventory-v2"}'], 'my-private-name.json')]);
  expect((await screen.findByRole('alert')).textContent).toContain('This export was made by a newer GhostPay and cannot be read.');
  expect(screen.queryByText(/Choose a valid GhostPay v1 encrypted inventory/)).toBeNull();
  const large = new BrowserFile(['{}'], 'my-private-name.json');
  Object.defineProperty(large, 'size', { value: 262_145 });
  fields('Encrypted inventory file', [large]);
  await screen.findByText(/larger than the stealth key export limit/);
  expect(screen.queryByText(/newer GhostPay/)).toBeNull();
  fields('Encrypted inventory file', [new BrowserFile(['not json'], 'my-private-name.json')]);
  await screen.findByText(/Choose a valid GhostPay v1 encrypted inventory/);
  expect(document.body.innerHTML).not.toContain('my-private-name.json');
});
