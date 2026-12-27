// @vitest-environment jsdom
import { File as BrowserFile } from 'node:buffer';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { BACKUP_INVENTORY_LIMITS, buildInventoryEntry, createBackupInventory, sealBackupInventory } from '@ghostpay/ux-vault/portable';
import { utf8ToBytes } from '@noble/hashes/utils.js';
import { afterEach, expect, it, vi } from 'vitest';
import keys from '../../../../test-vectors/seller-keystore-v1.json';
import { notifyAppLock } from '../lib/appLock';
import { exportPortableRecoveryBundle } from '../lib/recoveryCoordinator';
import * as portable from '../lib/portableSeller';
import { PortableSeller } from './PortableSeller';

const passphrase = 'cobalt harbor maple velvet grove';
const keystoreText = keys.files.valid.text;
const deployments = [{
  chainId: 84532, announcer: '0x55649e01b5df198d18d95b5cc5051630cfd45564',
  router: '0x1111111111111111111111111111111111111111', deploymentBlock: 0,
}];
const json = exportPortableRecoveryBundle({ keystoreText, deployments }).bundleJson;
afterEach(() => { cleanup(); vi.restoreAllMocks(); });

async function choose(file: BrowserFile): Promise<void> {
  render(<PortableSeller importing={false} cancel={vi.fn()} />);
  fireEvent.click(screen.getByText('Portable seller recovery'));
  const input = await screen.findByLabelText('Recovery bundle file');
  fireEvent.change(input, { target: { files: [file] } });
}

it('declines an inventory-free file before asking for a credential, without requiring any deployment', async () => {
  await choose(new BrowserFile([json], 'private.json'));
  expect(await screen.findByText(/Choose a supported testnet bundle/)).toBeTruthy();
  expect(screen.queryByLabelText('Inventory passphrase')).toBeNull();
  expect(screen.getByText<HTMLButtonElement>('Create bundle').disabled).toBe(true);
  expect(document.body.textContent).not.toContain('private.json');
});

it('retires an in-flight file read and wipes its bytes on app lock', async () => {
  const file = new BrowserFile([json], 'bundle.json');
  const bytes = await file.arrayBuffer();
  let resolve!: (bytes: ArrayBuffer) => void;
  const read = new Promise<ArrayBuffer>(done => { resolve = done; });
  vi.spyOn(file, 'arrayBuffer').mockReturnValueOnce(read);
  await choose(file);
  await act(async () => { notifyAppLock('manual'); resolve(bytes); await read; });
  expect(new Uint8Array(bytes).every(b => b === 0)).toBe(true);
  expect(screen.queryByLabelText('Inventory passphrase')).toBeNull();
  expect(screen.queryByRole('alert')).toBeNull();
});

it('requires exact inventory coverage and refuses an added journal or a missing file even after authentication', async () => {
  const entry = buildInventoryEntry({
    id: '001', kind: 'seller-keystore-v1', filename: 'ghostpay-keystore.json',
    bytes: utf8ToBytes(keystoreText), metaAddress: keys.seller.metaAddress,
  });
  const payload = 'GhostPay.wallet-attempts.v1.scrypt-131072-8-1.aes-256-gcm.' + 'da'.repeat(70);
  const journal = buildInventoryEntry({
    id: '002', kind: 'payment-journal-v1', filename: 'ghostpay-wallet-attempts.txt', bytes: utf8ToBytes(payload),
  });
  for (const included of [false, true]) {
    const inventory = createBackupInventory({
      sessionProfile: 'standard', createdAt: new Date(), entries: included ? [entry, journal] : [entry],
    });
    const backupInventoryText = await sealBackupInventory(inventory, { passphrase, N: 1 << 14 });
    const { bundleJson } = exportPortableRecoveryBundle({
      keystoreText, deployments, backupInventoryText, payerAttemptJournals: included ? [] : [{ payload }],
    });
    await expect(portable.previewSellerBundle(bundleJson, passphrase)).rejects.toThrow('Incomplete inventory');
  }
}, 60_000);

it('drops the partial selection and passphrase when an added file batch exceeds the inventory limit', async () => {
  vi.spyOn(portable, 'recoveryDeployments').mockReturnValue(deployments);
  render(<PortableSeller importing={false} cancel={vi.fn()} />);
  fireEvent.click(screen.getByText('Portable seller recovery'));
  fireEvent.click(await screen.findByRole('button', { name: 'Create bundle' }));
  const temporary = screen.getByLabelText<HTMLInputElement>('Tor or temporary session');
  fireEvent.click(temporary);
  const input = screen.getByLabelText(/Add original downloads/);
  const file = new BrowserFile([keystoreText], 'ghostpay-keystore.json');
  fireEvent.change(input, { target: { files: [file] } });
  expect(screen.getByText('Selected files 1')).toBeTruthy();
  const pass = screen.getByLabelText<HTMLInputElement>('Inventory passphrase');
  fireEvent.change(pass, { target: { value: passphrase } });
  const batch = Array.from({ length: BACKUP_INVENTORY_LIMITS.maxEntries }, () => file);
  fireEvent.change(input, { target: { files: batch } });
  expect(screen.getByText(/Too many files/)).toBeTruthy();
  expect(screen.queryByText('Selected files 1')).toBeNull();
  expect(pass.value).toBe('');
  expect(temporary.checked).toBe(true);
  expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Download recovery bundle' }).disabled).toBe(true);
});
