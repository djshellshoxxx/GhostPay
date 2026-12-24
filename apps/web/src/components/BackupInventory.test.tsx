// @vitest-environment jsdom
import { File as BrowserFile } from 'node:buffer';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { hexToBytes } from '@noble/hashes/utils.js';
import tags from '../../../../test-vectors/tags.json';
import { BACKUP_INVENTORY_FILENAME } from '@ghostpay/ux-vault/portable';
import { notifyAppLock } from '../lib/appLock';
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
