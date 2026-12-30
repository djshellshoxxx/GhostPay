// @vitest-environment jsdom
import { File as BrowserFile } from 'node:buffer';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { loadDeployment } from '@ghostpay/chain-adapters';
import { BACKUP_INVENTORY_LIMITS, buildInventoryEntry, createBackupInventory, sealBackupInventory } from '@ghostpay/ux-vault/portable';
import { utf8ToBytes } from '@noble/hashes/utils.js';
import { afterEach, expect, it, vi } from 'vitest';
import keys from '../../../../test-vectors/seller-keystore-v1.json';
import baseSepolia from '../../e2e/fixtures/84532.json';
import { notifyAppLock } from '../lib/appLock';
import { ATTEMPT_JOURNAL_KEY } from '../lib/duplicateAttemptJournal';
import * as manifests from '../lib/manifest';
import * as coordinator from '../lib/recoveryCoordinator';
import * as portable from '../lib/portableSeller';
import { clearSession, getSessionPublic, importKeystore } from '../lib/session';
import { SWEEP_JOURNAL_KEY } from '../lib/sweepAttemptJournal';
import { memoryIndexedDb } from '../test/memoryIndexedDb';
import * as common from './Common';
import { PortableSeller } from './PortableSeller';

const passphrase = 'cobalt harbor maple velvet grove';
const keystoreText = keys.files.valid.text;
const deployments = [{
  chainId: 84532, announcer: '0x55649e01b5df198d18d95b5cc5051630cfd45564',
  router: '0x1111111111111111111111111111111111111111', deploymentBlock: 0,
}];
const json = coordinator.exportPortableRecoveryBundle({ keystoreText, deployments }).bundleJson;
afterEach(() => { cleanup(); vi.restoreAllMocks(); });

async function choose(file: BrowserFile, load?: (text: string, password: string) => void): Promise<void> {
  render(<PortableSeller importing={false} cancel={vi.fn()} {...(load && { load })} />);
  fireEvent.click(screen.getByText('Portable seller recovery'));
  const input = await screen.findByLabelText('Recovery bundle file');
  fireEvent.change(input, { target: { files: [file] } });
}

function useSignedFixture(): void {
  const manifest = loadDeployment(JSON.stringify(baseSepolia), 84532);
  vi.spyOn(manifests, 'loadBundledManifest').mockImplementation(id =>
    id === manifest.chainId ? { status: 'loaded', trust: 'signed', manifest } : { status: 'absent' });
}

it('saves a selected keystore file with its BOM and loads the seller in a fresh session', async () => {
  useSignedFixture();
  const download = vi.spyOn(common, 'downloadText').mockImplementation(() => undefined);
  const payload = '\uFEFF' + keystoreText;
  const file = new File([payload], 'ghostpay-keystore.json');
  const bundle = await portable.packageSellerFiles([file], passphrase, false, new AbortController().signal);
  let loaded: ReturnType<typeof importKeystore> | undefined;
  await choose(new BrowserFile([bundle], 'bundle.json'), (text, password) => { loaded = importKeystore(text, password); });
  fireEvent.change(await screen.findByLabelText('Inventory passphrase'), { target: { value: passphrase } });
  // Observe the real verification, including full-cost decryption under V8 coverage.
  const preview = vi.spyOn(portable, 'previewSellerBundle');
  fireEvent.click(screen.getByRole('button', { name: 'Verify inventory and preview' }));
  expect(preview).toHaveBeenCalledOnce();
  await act(async () => { await preview.mock.results[0]!.value; });
  const password = await screen.findByLabelText('Original keystore passphrase', {}, { timeout: 10_000 });
  const guidance = screen.getByRole('note').textContent;
  expect(guidance).toContain('Save any history and wallet attempts before loading keys');
  expect(guidance).toContain('Only seller keys load into this tab');
  expect(guidance).toContain('clears the preview and its download buttons');
  expect.soft(guidance).toMatch(/English labels.*translated/);
  expect(guidance).toMatch(/Scan and receive.*Local payment reconciliation/);
  expect(guidance).toMatch(/On each network, uncheck .*Resume from checkpoint.*if shown.*Set .*Start block.* to 0, then rescan/);
  expect(guidance).toMatch(/Pay.*Restore wallet attempts/);
  expect(guidance).toContain('Check your wallet before retrying a payment');
  fireEvent.click(screen.getByRole('button', { name: 'Save encrypted keystore' }));
  expect(download).toHaveBeenCalledWith(file.name, payload, 'application/json');
  expect(getSessionPublic()).toBeUndefined();
  try {
    fireEvent.change(password, { target: { value: keys.passphrase } });
    fireEvent.click(screen.getByRole('button', { name: 'Load seller keys into this tab' }));
    await act(async () => { await loaded; });
    expect(screen.queryByRole('button', { name: 'Save encrypted keystore' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Download encrypted inventory' })).toBeNull();
    expect(screen.getByLabelText('Recovery bundle file')).toBeTruthy();
    expect(getSessionPublic()).toMatchObject({ metaAddress: keys.seller.metaAddress, signerPublicKey: keys.seller.signer });
  } finally { clearSession(); }
}, 120_000);

it('declines an inventory-free file before asking for a credential, without requiring any deployment', async () => {
  await choose(new BrowserFile([json], 'private.json'));
  expect(await screen.findByText(/Choose a supported testnet bundle/)).toBeTruthy();
  expect(screen.queryByLabelText('Inventory passphrase')).toBeNull();
  expect(screen.getByText<HTMLButtonElement>('Create bundle').disabled).toBe(true);
  expect(document.body.textContent).not.toContain('private.json');
});

it('withholds a temporary bundle when payment records become unreadable during verification', async () => {
  useSignedFixture();
  const inspect = coordinator.inspectRecoveryBundle;
  vi.spyOn(coordinator, 'inspectRecoveryBundle').mockImplementationOnce(async (...args) => {
    const checked = await inspect(...args);
    localStorage.setItem(ATTEMPT_JOURNAL_KEY, 'unreadable');
    return checked;
  });
  const save = vi.spyOn(common, 'downloadText').mockImplementation(() => undefined);
  try {
    render(<PortableSeller importing={false} cancel={vi.fn()} />);
    fireEvent.click(screen.getByText('Portable seller recovery'));
    fireEvent.click(await screen.findByRole('button', { name: 'Create bundle' }));
    fireEvent.click(screen.getByLabelText('Tor or temporary session'));
    const file = new File([keystoreText], 'ghostpay-keystore.json');
    fireEvent.change(screen.getByLabelText(/Add original downloads/), { target: { files: [file] } });
    for (const label of ['Inventory passphrase', 'Repeat inventory passphrase']) {
      fireEvent.change(screen.getByLabelText(label), { target: { value: passphrase } });
    }
    const pack = vi.spyOn(portable, 'packageSellerFiles');
    fireEvent.click(screen.getByRole('button', { name: 'Download recovery bundle' }));
    expect(pack).toHaveBeenCalledOnce();
    await act(async () => {
      await expect(pack.mock.results[0]!.value).rejects.toMatchObject({
        translation: { key: 'backupInventory.journalRequired' },
      });
    });
    const outcome = await screen.findByText(/Unresolved wallet attempts exist or cannot be read|Download started/, {}, { timeout: 30_000 });
    expect(outcome.textContent).toContain('Unresolved wallet attempts');
    expect(save).not.toHaveBeenCalled();
  } finally { localStorage.removeItem(ATTEMPT_JOURNAL_KEY); }
}, 120_000);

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
    const { bundleJson } = coordinator.exportPortableRecoveryBundle({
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
  const intro = screen.getByText(/Keep the original files and passphrases outside the browser/).textContent;
  expect(intro).toContain('Create or check a bundle on this device');
  expect(intro).toMatch(/Closing this panel clears the preview.*reopen the bundle and verify the inventory/);
  expect(screen.queryByText(/before loading keys/)).toBeNull();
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

// GP-1229-S6-SWEEPBACKUP: the portable bundle has no place for a sweep record file, so refusing would be a dead end.
const pendingSweep = JSON.stringify([{
  chainId: 84532, owner: `0x${'1'.repeat(40)}`, nonce: 3, expectedHash: `0x${'a'.repeat(64)}`, status: 'submitted',
}]);

it.each([
  ['a pending sweep', pendingSweep, true],
  ['an unreadable sweep journal', '{not json', true],
  ['no sweep records', undefined, false],
])('builds a temporary-session bundle with %s and says when sweep records are left out', async (_, stored, warns) => {
  useSignedFixture();
  vi.stubGlobal('indexedDB', memoryIndexedDb());
  if (stored !== undefined) localStorage.setItem(SWEEP_JOURNAL_KEY, stored);
  const download = vi.spyOn(common, 'downloadText').mockImplementation(() => undefined);
  const pack = vi.spyOn(portable, 'packageSellerFiles');
  try {
    render(<PortableSeller importing={false} cancel={vi.fn()} />);
    fireEvent.click(screen.getByText('Portable seller recovery'));
    fireEvent.click(await screen.findByRole('button', { name: 'Create bundle' }));
    fireEvent.change(screen.getByLabelText(/Add original downloads/), {
      target: { files: [new BrowserFile([keystoreText], 'ghostpay-keystore.json')] },
    });
    fireEvent.click(screen.getByLabelText('Tor or temporary session'));
    fireEvent.change(screen.getByLabelText('Inventory passphrase'), { target: { value: passphrase } });
    fireEvent.change(screen.getByLabelText('Repeat inventory passphrase'), { target: { value: passphrase } });
    fireEvent.click(screen.getByRole('button', { name: 'Download recovery bundle' }));
    await act(async () => { await pack.mock.results[0]!.value; });
    expect(await screen.findByText(/^Download started/)).toBeTruthy();
    expect(download).toHaveBeenCalledOnce();
    expect(screen.queryByText(/This bundle does not include sweep records/) !== null).toBe(warns);
    // The stored records are only read.
    expect(localStorage.getItem(SWEEP_JOURNAL_KEY)).toBe(stored ?? null);
  } finally {
    localStorage.clear();
    vi.unstubAllGlobals();
  }
}, 120_000);
