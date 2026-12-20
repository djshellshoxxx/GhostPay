// @vitest-environment jsdom
import { File as BrowserFile } from 'node:buffer';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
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
  const compare = (artifact: BrowserFile): void => {
    fields('Encrypted inventory file', [new BrowserFile([sealed], name)]);
    fields('Saved backup files', [artifact]);
    fill('Inventory passphrase', pass);
    submit('Compare saved files');
  };
  compare(file);
  await screen.findByText(/All selected files match/, {}, { timeout: 60_000 });
  expect(getSessionPublic()).toBeUndefined();
  compare(new BrowserFile([text + ' '], file.name));
  expect(screen.queryByText(/All selected files match/)).toBeNull();
  await screen.findByText(/Files differ/, {}, { timeout: 60_000 });
  expect(save).toHaveBeenCalledOnce();
  expect(getSessionPublic()).toBeUndefined();
  for (const value of [seller.metaAddress, seller.signerPublicKey, pass, text, sealed]) {
    expect(document.body.innerHTML).not.toContain(value);
  }
}, 120_000);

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
  expect(document.body.innerHTML).not.toContain(privateName);
  expect(save).not.toHaveBeenCalled();
});
