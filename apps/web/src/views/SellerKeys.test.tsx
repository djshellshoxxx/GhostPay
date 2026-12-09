// @vitest-environment jsdom
import { act, fireEvent, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as keySession from '../lib/session';
import { MAX_KEYSTORE_BYTES } from '../lib/keystore';
import { clearSession, generateSession, getSessionBackup, getSessionPublic, hasSession, importSession } from '../lib/session';
import * as keyVault from '../lib/keyVault';
import { MemoryKeyVaultStore, saveEncryptedVault, setKeyVaultStoreForTests, unlockEncryptedVault, type KeyVaultStore } from '../lib/keyVault';
import { SETTINGS_KEY } from '../lib/settings';
import { makeServices, renderApp } from '../test/render';

let vaultStore = new MemoryKeyVaultStore();

beforeEach(() => {
  clearSession();
  vaultStore = new MemoryKeyVaultStore();
  setKeyVaultStoreForTests(vaultStore);
  window.localStorage.clear();
  window.sessionStorage.clear();
  window.history.replaceState(null, '', '/');
});

afterEach(() => { setKeyVaultStoreForTests(undefined); vi.restoreAllMocks(); });

async function open(): Promise<ReturnType<typeof userEvent.setup>> {
  const user = userEvent.setup();
  renderApp(makeServices());
  await user.click(within(screen.getByRole('navigation', { name: 'Main' })).getByRole('button', { name: 'Seller keys' }));
  return user;
}

/**
 * Runs the page's keystore export at scrypt N=2^14 instead of the production 2^17, so a flow that downloads a keystore
 * does not wait on production-cost key stretching (it timed out on a loaded machine); passphrase checks and encryption
 * are otherwise the real ones.
 */
function cheapKeystoreExport(): void {
  const actual = keySession.exportKeystore;
  vi.spyOn(keySession, 'exportKeystore').mockImplementation((passphrase) => actual(passphrase, { N: 1 << 14 }));
}

describe('INV-C07: the backup gate rests on a vault record that is still in this browser', () => {
  const PASSPHRASE = 'violet comet maple lantern';
  const mainNav = (): HTMLElement => screen.getByRole('navigation', { name: 'Main' });

  it.each(['focus', 'visibilitychange'] as const)('closes once the vault copy is gone, on the next %s of the tab', async (signal) => {
    const pub = generateSession();
    await saveEncryptedVault(PASSPHRASE, { N: 1 << 14 });
    expect(getSessionBackup()).toMatchObject({ verified: true });
    const user = await open();
    // Verified by the saved vault: the meta-address is shared without the waiver.
    expect(await screen.findByText(pub.metaAddress)).toBeTruthy();
    // Another tab deletes the vault. This tab holds the stale claim until it is focused or shown again (C-R12).
    await vaultStore.delete((await vaultStore.get())!);
    expect(getSessionBackup()).toMatchObject({ verified: true });
    act(() => { (signal === 'focus' ? window : document).dispatchEvent(new Event(signal)); });
    await waitFor(() => { expect(screen.queryByText(pub.metaAddress)).toBeNull(); });
    expect(getSessionBackup()).toMatchObject({ verified: false, vaultStepUp: true });
    expect(screen.getByText('Back up these seller keys first')).toBeTruthy();
    expect(screen.getByText('These seller keys have no backup')).toBeTruthy();
    // Create invoice is behind the same gate.
    await user.click(within(mainNav()).getByRole('button', { name: 'Create invoice' }));
    expect(await screen.findByLabelText(/To continue without a backup/)).toBeTruthy();
  });

  it('re-reads the vault when it mounts on a stale claim, and stays open while the copy exists', async () => {
    generateSession();
    await saveEncryptedVault(PASSPHRASE, { N: 1 << 14 });
    const reads = vi.spyOn(vaultStore, 'get');
    const settled = (): Promise<void> => act(async () => { await new Promise<void>((resolve) => { setTimeout(resolve, 0); }); });
    const user = userEvent.setup();
    renderApp(makeServices());
    // The copy exists: the gate reads the vault when it mounts and Create invoice opens without the waiver.
    await user.click(within(mainNav()).getByRole('button', { name: 'Create invoice' }));
    await waitFor(() => { expect(reads).toHaveBeenCalled(); });
    await settled();
    expect(screen.queryByLabelText(/To continue without a backup/)).toBeNull();
    // It reads again when the tab's visibility changes, and stays open: an intact copy never closes the gate.
    const before = reads.mock.calls.length;
    act(() => { document.dispatchEvent(new Event('visibilitychange')); });
    await waitFor(() => { expect(reads.mock.calls.length).toBeGreaterThan(before); });
    await settled();
    expect(screen.queryByLabelText(/To continue without a backup/)).toBeNull();
    expect(getSessionBackup()).toMatchObject({ verified: true });
    // Deleted elsewhere while this tab shows another view: the gate reads the vault when it mounts again, and closes.
    await user.click(within(mainNav()).getByRole('button', { name: 'Settings' }));
    await vaultStore.delete((await vaultStore.get())!);
    expect(getSessionBackup()).toMatchObject({ verified: true });
    await user.click(within(mainNav()).getByRole('button', { name: 'Create invoice' }));
    expect(await screen.findByLabelText(/To continue without a backup/)).toBeTruthy();
    expect(getSessionBackup()).toMatchObject({ verified: false, vaultStepUp: true });
  });

  it('an unlock whose record disappears while it is decrypted loads the keys behind the gate and says they have no backup', async () => {
    const original = generateSession();
    await saveEncryptedVault(PASSPHRASE, { N: 1 << 14 });
    clearSession();
    // The record vanishes right after the unlock has read it, before the decrypt finishes.
    let armed = false;
    setKeyVaultStoreForTests({
      get: async () => {
        const value = await vaultStore.get();
        if (armed && value !== undefined) { armed = false; await vaultStore.delete(value); }
        return value;
      },
      putIfEmpty: (ciphertext, stillCurrent) => vaultStore.putIfEmpty(ciphertext, stillCurrent),
      delete: (expected) => vaultStore.delete(expected),
    });
    const user = await open();
    await user.type(await screen.findByLabelText('Vault passphrase'), PASSPHRASE);
    armed = true;
    const seen: (boolean | undefined)[] = [];
    const stop = keySession.subscribeSessionBackup(() => { seen.push(getSessionBackup()?.verified); });
    await user.click(screen.getByRole('button', { name: 'Unlock saved vault' }));
    await waitFor(() => { expect(getSessionPublic()?.metaAddress).toBe(original.metaAddress); }, { timeout: 30_000 });
    stop();
    // Loaded, but never shown as backed up, not even for a moment: the banner and the gate say so, and the meta-address
    // stays behind the gate.
    expect(seen).not.toContain(true);
    expect(getSessionBackup()).toMatchObject({ backedUp: false, verified: false, vaultStepUp: true });
    expect(await screen.findByText('These seller keys have no backup')).toBeTruthy();
    expect(screen.getByText('Back up these seller keys first')).toBeTruthy();
    expect(screen.queryByText(original.metaAddress)).toBeNull();
    // The vault section is read again for every key change: nothing is left to unlock.
    await waitFor(() => { expect(screen.queryByRole('button', { name: 'Unlock saved vault' })).toBeNull(); });
  });
});

describe('Seller keys', () => {
  it('offers explicit encrypted-vault unlock after reload and never stores the passphrase', async () => {
    const original = generateSession();
    const passphrase = 'violet comet maple lantern';
    await saveEncryptedVault(passphrase, { N: 1 << 14 });
    const ciphertext = await vaultStore.get();
    clearSession();
    const user = await open();
    expect(await screen.findByText(/Unlocking replaces the keys currently in memory/)).toBeTruthy();
    await user.type(screen.getByLabelText('Vault passphrase'), passphrase);
    await user.click(screen.getByRole('button', { name: 'Unlock saved vault' }));
    await waitFor(() => { expect(getSessionPublic()?.metaAddress).toBe(original.metaAddress); }, { timeout: 30_000 });
    expect(await vaultStore.get()).toBe(ciphertext);
    expect(await vaultStore.get()).not.toContain(passphrase);
    expect(screen.getByLabelText<HTMLInputElement>('Vault passphrase').value).toBe('');
    // The unlocked keys now need the vault's step-up to be exported; that field must not also match "vault passphrase",
    // which is how the e2e suite finds the unlock field.
    expect(screen.getByLabelText('Passphrase of the vault these keys are tied to')).toBeTruthy();
    expect(screen.getAllByLabelText(/vault passphrase/i)).toHaveLength(1);
  });

  it('keeps a saved vault locked after a wrong passphrase and clears the password field', async () => {
    generateSession();
    await saveEncryptedVault('violet comet maple lantern', { N: 1 << 14 });
    clearSession();
    const user = await open();
    await user.type(await screen.findByLabelText('Vault passphrase'), 'incorrect vault phrase');
    await user.click(screen.getByRole('button', { name: 'Unlock saved vault' }));
    await waitFor(() => { expect(screen.getByRole('alert').textContent).toMatch(/Wrong passphrase/); }, { timeout: 15_000 });
    expect(getSessionPublic()).toBeUndefined();
    expect(screen.getByLabelText<HTMLInputElement>('Vault passphrase').value).toBe('');
    expect(screen.getByRole('button', { name: 'Delete encrypted vault' })).toBeTruthy();
  });

  it('requires a valid matching vault passphrase before saving any ciphertext', async () => {
    const user = await open();
    await user.click(screen.getByRole('button', { name: 'Generate new keys' }));
    const store = vaultStore;
    await user.clear(await screen.findByLabelText('New vault passphrase (14+ characters)'));
    await user.type(screen.getByLabelText('New vault passphrase (14+ characters)'), 'short');
    await user.type(screen.getByLabelText('Repeat vault passphrase'), 'short');
    await user.click(screen.getByRole('button', { name: 'Save encrypted vault in this browser' }));
    expect(screen.getByRole('alert').textContent).toMatch(/at least 14/);
    expect(await store.get()).toBeUndefined();
    await user.clear(screen.getByLabelText('New vault passphrase (14+ characters)'));
    await user.clear(screen.getByLabelText('Repeat vault passphrase'));
    await user.type(screen.getByLabelText('New vault passphrase (14+ characters)'), 'violet comet maple lantern');
    await user.type(screen.getByLabelText('Repeat vault passphrase'), 'different phrase here');
    await user.click(screen.getByRole('button', { name: 'Save encrypted vault in this browser' }));
    expect(screen.getByRole('alert').textContent).toMatch(/differ/);
    expect(await store.get()).toBeUndefined();
  });

  it('supports cancelling or confirming explicit vault deletion', async () => {
    const loaded = generateSession();
    await saveEncryptedVault('violet comet maple lantern', { N: 1 << 14 });
    const user = await open();
    await user.click(await screen.findByRole('button', { name: 'Delete encrypted vault' }));
    expect(screen.getByText(/permanently deletes the saved ciphertext/)).toBeTruthy();
    await user.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(screen.getByRole('button', { name: 'Unlock saved vault' })).toBeTruthy();
    await user.click(screen.getByRole('button', { name: 'Delete encrypted vault' }));
    // L1-02: the confirmation names the vault's meta-address; the vault of the loaded keys needs its passphrase.
    expect(screen.getByText('This vault holds the seller keys of meta-address:')).toBeTruthy();
    expect(screen.getAllByText(loaded.metaAddress).length).toBeGreaterThan(0);
    expect(screen.getByText(/These are the keys loaded now/)).toBeTruthy();
    const confirm = screen.getByRole<HTMLButtonElement>('button', { name: 'Confirm delete encrypted vault' });
    expect(confirm.disabled).toBe(true);
    await user.type(screen.getByLabelText('Passphrase of this vault'), 'incorrect vault phrase');
    await user.click(confirm);
    await waitFor(() => { expect(screen.getByRole('alert').textContent).toMatch(/Wrong passphrase/); }, { timeout: 15_000 });
    expect(await vaultStore.get()).toBeDefined();
    await user.type(screen.getByLabelText('Passphrase of this vault'), 'violet comet maple lantern');
    await user.click(screen.getByRole('button', { name: 'Confirm delete encrypted vault' }));
    expect(await screen.findAllByText('Encrypted vault deleted from this browser.', undefined, { timeout: 15_000 })).toHaveLength(2);
    expect(await vaultStore.get()).toBeUndefined();
    expect(screen.queryByRole('button', { name: 'Unlock saved vault' })).toBeNull();
  });

  it('reports unavailable encrypted browser storage while keeping in-memory key creation available', async () => {
    const unavailable: KeyVaultStore = {
      get: () => Promise.reject(new Error('simulated browser storage failure')),
      putIfEmpty: () => Promise.reject(new Error('simulated browser storage failure')),
      delete: () => Promise.reject(new Error('simulated browser storage failure')),
    };
    setKeyVaultStoreForTests(unavailable);
    const user = await open();
    expect(await screen.findByText(/This browser cannot read the optional vault/)).toBeTruthy();
    await user.click(screen.getByRole('button', { name: 'Generate new keys' }));
    expect(getSessionPublic()).toBeDefined();
  });

  it('generates keys in memory and shows only public data; nothing is written to web storage', async () => {
    const user = await open();
    await user.click(screen.getByRole('button', { name: 'Generate new keys' }));
    const pub = getSessionPublic()!;
    // L1-01: keys that exist only in this tab are not shared before a backup or the typed waiver.
    expect(screen.getByText('These seller keys have no backup')).toBeTruthy();
    expect(screen.getByText('Back up these seller keys first')).toBeTruthy();
    expect(screen.queryByText(pub.metaAddress)).toBeNull();
    expect(document.querySelector('[data-qr-kind="shareable"]')).toBeNull();
    expect(screen.queryByRole('button', { name: 'Copy meta-address' })).toBeNull();
    await user.type(screen.getByLabelText(/To continue without a backup/), 'continue without backup');
    await user.click(screen.getByRole('button', { name: 'Continue without a backup' }));
    expect(screen.getByText(pub.metaAddress)).toBeTruthy();
    expect(document.querySelector('[data-qr-kind="shareable"] svg')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Copy meta-address' })).toBeTruthy();
    expect(screen.getByText(pub.signerPublicKey)).toBeTruthy();
    expect(screen.getByText('These seller keys have no backup')).toBeTruthy();
    // I-1: wiping does not remove local scan state, and the page says so next to the wipe button.
    expect(screen.getByText(/This removes the keys from this tab only/).textContent).toMatch(/clear this site’s data/);
    expect(window.localStorage.length).toBe(0);
    expect(window.sessionStorage.length).toBe(0);
    expect(document.body.innerHTML).not.toMatch(/spendingSecret|viewingSecret/);
  });

  it('imports raw hex keys and clears the inputs', async () => {
    const user = await open();
    await user.click(screen.getByText('Import existing keys (hex)'));
    await user.type(screen.getByLabelText('Spending private key (64 hex characters)'), '11'.repeat(32));
    await user.type(screen.getByLabelText('Viewing private key (64 hex characters)'), '22'.repeat(32));
    await user.click(screen.getByRole('button', { name: 'Load keys' }));
    expect(getSessionPublic()).toBeDefined();
    expect(screen.getByText('Your meta-address (public)')).toBeTruthy();
    // C-R6: the empty signing-key field generated a key that exists only in this tab, as its hint said. C-R10: payments
    // stay sweepable with the typed hex, so only that key is reported unsaved and the meta-address is shared as usual.
    expect(getSessionBackup()).toMatchObject({ backedUp: false, signerOnly: true });
    expect(screen.getByText('The invoice-signing key has no backup')).toBeTruthy();
    expect(screen.queryByText('These seller keys have no backup')).toBeNull();
    expect(screen.queryByText('Back up these seller keys first')).toBeNull();
    expect(screen.getByText(getSessionPublic()!.metaAddress)).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Copy meta-address' })).toBeTruthy();
  });

  it('C-R6, C-R10: says that an empty signing-key field generates a key that only a backup keeps', async () => {
    const user = await open();
    await user.click(screen.getByText('Import existing keys (hex)'));
    const hint = document.getElementById(screen.getByLabelText('Invoice-signing private key (optional)').getAttribute('aria-describedby') ?? '');
    expect(hint?.textContent).toContain('To keep that signer, save the encrypted vault or download and verify a seller keystore.');
    expect(hint?.textContent).toContain('Importing the same two hex keys again produces a different signer.');
    expect(hint?.textContent).not.toMatch(/idle lock wipes/);
  });

  it('C-R10: says that only the generated signing key is lost before keys from a hex import are replaced or wiped', async () => {
    generateSession();
    await saveEncryptedVault('violet comet maple lantern', { N: 1 << 14 });
    clearSession();
    const pub = importSession({ spendingKeyHex: '11'.repeat(32), viewingKeyHex: '22'.repeat(32) });
    const user = await open();
    const sweepable = /Payments to their meta-address stay sweepable with the spending and viewing keys you imported, but the invoice-signing key generated here/;
    await user.type(await screen.findByLabelText('Vault passphrase'), 'violet comet maple lantern');
    await user.click(screen.getByRole('button', { name: 'Unlock saved vault' }));
    const replace = screen.getByText('The signing key loaded now has no backup').closest('.notice');
    expect(replace?.textContent).toMatch(sweepable);
    expect(replace?.textContent).not.toMatch(/never be swept/);
    expect(screen.queryByText('The keys loaded now have no backup')).toBeNull();
    await user.click(screen.getByRole('button', { name: 'Cancel' }));
    await user.click(screen.getByRole('button', { name: 'Wipe keys from memory' }));
    const wipe = (await screen.findByText('Wipe keys whose signing key has no backup?')).closest('.notice');
    expect(wipe?.textContent).toMatch(sweepable);
    expect(wipe?.textContent).not.toMatch(/never be swept/);
    expect(screen.queryByText('Wipe keys that have no backup?')).toBeNull();
    await user.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(getSessionPublic()).toBe(pub);
    await user.click(screen.getByRole('button', { name: 'Wipe keys from memory' }));
    await user.click(await screen.findByRole('button', { name: 'Wipe the unsaved keys' }));
    expect(getSessionPublic()).toBeUndefined();
  });

  it('shows a clear error for a bad key and keeps no session', async () => {
    const user = await open();
    await user.click(screen.getByText('Import existing keys (hex)'));
    await user.type(screen.getByLabelText('Spending private key (64 hex characters)'), 'abc');
    await user.type(screen.getByLabelText('Viewing private key (64 hex characters)'), '22'.repeat(32));
    await user.click(screen.getByRole('button', { name: 'Load keys' }));
    expect(screen.getByRole('alert').textContent).toMatch(/64 hexadecimal/);
    expect(getSessionPublic()).toBeUndefined();
  });

  it('exports an encrypted keystore (validating the passphrase) and wipes keys on request', async () => {
    cheapKeystoreExport();
    const user = await open();
    await user.click(screen.getByRole('button', { name: 'Generate new keys' }));
    const click = vi.fn();
    const created: string[] = [];
    const blobs: Blob[] = [];
    URL.createObjectURL = (b: Blob | MediaSource): string => {
      created.push((b as Blob).type);
      blobs.push(b as Blob);
      return 'blob:test';
    };
    URL.revokeObjectURL = (): void => undefined;
    HTMLAnchorElement.prototype.click = click;
    await user.clear(screen.getByLabelText('Passphrase (at least 14 characters)'));
    await user.type(screen.getByLabelText('Passphrase (at least 14 characters)'), 'short');
    await user.type(screen.getByLabelText('Repeat passphrase'), 'short');
    await user.click(screen.getByRole('button', { name: 'Download encrypted keystore' }));
    expect(screen.getByRole('alert').textContent).toMatch(/at least 14/);
    await user.clear(screen.getByLabelText('Passphrase (at least 14 characters)'));
    await user.type(screen.getByLabelText('Passphrase (at least 14 characters)'), 'a long passphrase');
    await user.clear(screen.getByLabelText('Repeat passphrase'));
    await user.type(screen.getByLabelText('Repeat passphrase'), 'different one!!');
    await user.click(screen.getByRole('button', { name: 'Download encrypted keystore' }));
    expect(screen.getByRole('alert').textContent).toMatch(/differ/);
    await user.clear(screen.getByLabelText('Repeat passphrase'));
    await user.type(screen.getByLabelText('Repeat passphrase'), 'a long passphrase');
    await user.click(screen.getByRole('button', { name: 'Download encrypted keystore' }));
    await waitFor(() => { expect(click).toHaveBeenCalled(); }, { timeout: 30_000 });
    expect(created).toEqual(['application/json']);
    const secretQr = document.querySelector('[data-qr-kind="secret"]');
    expect(secretQr).toBeTruthy();
    expect(secretQr?.querySelector('svg.qr-svg')).toBeNull();
    await user.click(within(secretQr as HTMLElement).getByRole('button', { name: 'Reveal secret QR code' }));
    expect(secretQr?.querySelector('svg.qr-svg')).toBeTruthy();
    // Smaller multi-part codes are a new payload scope: the secret must be revealed again, then shows parts.
    await user.click(screen.getByLabelText('Show as several smaller codes'));
    const parts = document.querySelector('[data-qr-kind="secret"]') as HTMLElement;
    expect(parts.querySelector('svg.qr-svg')).toBeNull();
    await user.click(within(parts).getByRole('button', { name: 'Reveal secret QR code' }));
    expect(within(parts).getAllByText(/Part 1 of \d+/).length).toBeGreaterThan(0);
    expect(window.localStorage.length).toBe(0);
    // GP-PAGES-02-R2: a downloaded file is still unverified, so sharing stays behind the backup gate.
    expect(getSessionBackup()).toMatchObject({ backedUp: true, verified: false });
    expect(screen.queryByText('These seller keys have no backup')).toBeNull();
    expect(screen.getByText('Back up these seller keys first')).toBeTruthy();
    expect(screen.queryByText(getSessionPublic()!.metaAddress)).toBeNull();
    // GP-PAGES-02: a download alone is not proof that the file reached the disk: the banner says so, the checklist and
    // the wipe do not treat the keys as recoverable.
    expect(screen.getByText('This backup is not verified yet')).toBeTruthy();
    await user.click(screen.getByRole('button', { name: 'Wipe keys from memory' }));
    expect(screen.getByText('Wipe keys whose backup is not verified?')).toBeTruthy();
    expect(getSessionPublic()).toBeDefined();
    await user.click(screen.getByRole('button', { name: 'Cancel' }));
    // Verify backup: the exact downloaded file and its passphrase make the copy count.
    const text = await blobs[0]!.text();
    await user.upload(screen.getByLabelText('Downloaded keystore file'), new File([text], 'ghostpay-keystore.json', { type: 'application/json' }));
    await user.type(screen.getByLabelText('Keystore passphrase'), 'a long passphrase');
    const pub = getSessionPublic();
    await user.click(screen.getByRole('button', { name: 'Verify backup' }));
    await waitFor(() => { expect(screen.getAllByText(/^Backup verified: the file decrypts and holds exactly the loaded keys/).length).toBeGreaterThan(0); }, { timeout: 30_000 });
    expect(getSessionBackup()).toMatchObject({ backedUp: true, verified: true });
    expect(screen.queryByText('Back up these seller keys first')).toBeNull();
    expect(screen.getByText(pub!.metaAddress)).toBeTruthy();
    expect(getSessionPublic()).toBe(pub);
    expect(screen.queryByText('This backup is not verified yet')).toBeNull();
    expect(screen.getByLabelText('Keystore passphrase')).toHaveProperty('value', '');
    await user.click(screen.getByRole('button', { name: 'Wipe keys from memory' }));
    expect(getSessionPublic()).toBeUndefined();
    expect(screen.getByRole('button', { name: 'Generate new keys' })).toBeTruthy();
  });

  it('GP-PAGES-02: Verify backup refuses a wrong passphrase, another seller\'s keystore and a damaged file, changing nothing', async () => {
    const PASS = 'a long passphrase';
    generateSession();
    const other = await keySession.exportKeystore(PASS, { N: 1 << 14 });
    const pub = generateSession();
    const mine = await keySession.exportKeystore(PASS, { N: 1 << 14 });
    keySession.markKeystoreDownloaded(keySession.captureSessionGuard());
    const user = await open();
    const attempt = async (name: string, text: string, pass: string): Promise<void> => {
      await user.upload(screen.getByLabelText('Downloaded keystore file'), new File([text], name, { type: 'application/json' }));
      await user.type(screen.getByLabelText('Keystore passphrase'), pass);
      await user.click(screen.getByRole('button', { name: 'Verify backup' }));
      await waitFor(() => { expect(screen.getByRole('alert')).toBeTruthy(); }, { timeout: 30_000 });
    };
    await attempt('mine.json', mine, 'not the passphrase');
    expect(screen.getByRole('alert').textContent).toMatch(/passphrase|decrypt/i);
    await attempt('other.json', other, PASS);
    expect(screen.getByRole('alert').textContent).toMatch(/does not hold the loaded seller keys/);
    const damaged = JSON.parse(mine) as { ciphertext: string };
    damaged.ciphertext = (damaged.ciphertext[0] === '0' ? '1' : '0') + damaged.ciphertext.slice(1);
    await attempt('damaged.json', JSON.stringify(damaged), PASS);
    expect(screen.getByRole('alert')).toBeTruthy();
    expect(getSessionBackup()).toMatchObject({ backedUp: true, verified: false });
    expect(getSessionPublic()).toEqual(pub);
    // Every refusal clears the typed passphrase and leaves the form usable.
    expect(screen.getByLabelText('Keystore passphrase')).toHaveProperty('value', '');
    expect(screen.getByRole('button', { name: 'Download encrypted keystore' })).not.toHaveProperty('disabled', true);
  });

  it('reports the selected file separately from a saved vault and preserves the active vault', async () => {
    const pub = generateSession();
    const pass = 'a long passphrase';
    const opts = { N: 1 << 14 };
    await saveEncryptedVault(pass, opts);
    const saved = await vaultStore.get();
    expect(saved).toBeDefined();
    const mine = await keySession.exportKeystore(pass, opts);
    const user = await open();
    const panel = within(screen.getByRole('region', { name: 'Verify the backup' }));
    const select = async (text: string): Promise<void> => {
      await user.upload(panel.getByLabelText('Downloaded keystore file'), new File([text], 'backup.json', { type: 'application/json' }));
      await user.type(panel.getByLabelText('Keystore passphrase'), pass);
      await user.click(panel.getByRole('button', { name: 'Verify backup' }));
    };
    expect(getSessionBackup()?.verified).toBe(true);
    expect(panel.queryByText(/This backup is verified|Backup verified:/)).toBeNull();
    await select(mine);
    expect(await panel.findByText(/^Backup verified:/, {}, { timeout: 15_000 })).toBeTruthy();
    await select('x'.repeat(MAX_KEYSTORE_BYTES + 1));
    expect(panel.getByRole('alert').textContent).toMatch(/size limit/);
    expect(panel.queryByText(/This backup is verified|Backup verified:/)).toBeNull();
    expect(panel.getByLabelText('Keystore passphrase')).toHaveProperty('value', '');
    expect(getSessionPublic()).toBe(pub);
    expect(await vaultStore.get()).toBe(saved);
    expect(keySession.sessionHasExternalCopy()).toBe(true);
  });

  it('verification supersedes a pending vault unlock: the loaded keys and the saved vault stay unchanged', async () => {
    const pub = generateSession();
    const pass = 'a long passphrase';
    await saveEncryptedVault(pass, { N: 1 << 14 });
    const saved = await vaultStore.get();
    const mine = await keySession.exportKeystore(pass, { N: 1 << 14 });
    const user = await open();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const unlock = keyVault.unlockEncryptedVault;
    const pendingUnlock = vi.spyOn(keyVault, 'unlockEncryptedVault').mockImplementation(async (...args) => {
      await gate;
      return unlock(...args);
    });
    await user.type(screen.getByLabelText('Vault passphrase'), pass);
    await user.click(screen.getByRole('button', { name: 'Unlock saved vault' }));
    await waitFor(() => { expect(pendingUnlock).toHaveBeenCalled(); });
    const panel = within(screen.getByRole('region', { name: 'Verify the backup' }));
    await user.upload(panel.getByLabelText('Downloaded keystore file'), new File([mine], 'backup.json', { type: 'application/json' }));
    await user.type(panel.getByLabelText('Keystore passphrase'), pass);
    await user.click(panel.getByRole('button', { name: 'Verify backup' }));
    try {
      // The newest action owns the form (#314): the unlock was cancelled, the file is checked against the loaded keys.
      expect(pendingUnlock.mock.calls[0]?.[2]?.aborted).toBe(true);
      expect(await panel.findByText(/^Backup verified:/, {}, { timeout: 15_000 })).toBeTruthy();
    } finally {
      release();
    }
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 50)); });
    expect(getSessionPublic()).toBe(pub);
    expect(await vaultStore.get()).toBe(saved);
    expect(keySession.sessionHasExternalCopy()).toBe(true);
  });

  it('GP-PAGES-02: a cancelled verification and a failed vault unlock leave every other form enabled', async () => {
    const PASS = 'a long passphrase';
    generateSession();
    await saveEncryptedVault(PASS, { N: 1 << 14 });
    const mine = await keySession.exportKeystore(PASS, { N: 1 << 14 });
    keySession.markKeystoreDownloaded(keySession.captureSessionGuard());
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const real = keySession.verifyDownloadedBackup;
    vi.spyOn(keySession, 'verifyDownloadedBackup').mockImplementation(async (text, pass, signal) => { await gate; return real(text, pass, signal); });
    const user = await open();
    await user.upload(screen.getByLabelText('Downloaded keystore file'), new File([mine], 'mine.json', { type: 'application/json' }));
    await user.type(screen.getByLabelText('Keystore passphrase'), PASS);
    await user.click(screen.getByRole('button', { name: 'Verify backup' }));
    await waitFor(() => { expect(screen.getByRole('button', { name: 'Cancel verification' })).toBeTruthy(); });
    expect(screen.getByRole('button', { name: 'Verify backup' })).toHaveProperty('disabled', true);
    expect(await screen.findByText(/File read. Checking whether the keys/)).toBeTruthy();
    // The vault unlock form is independent of the pending verification.
    expect(screen.getByRole('button', { name: 'Delete encrypted vault' })).toHaveProperty('disabled', false);
    await user.click(screen.getByRole('button', { name: 'Cancel verification' }));
    release();
    await act(async () => { await Promise.resolve(); });
    expect(screen.queryByRole('button', { name: 'Cancel verification' })).toBeNull();
    expect(screen.queryByText(/File read. Checking whether the keys|Backup verified:/)).toBeNull();
    expect(screen.getByLabelText('Keystore passphrase')).toHaveProperty('value', '');
    // The saved vault is a proven copy, the cancelled download is not: nothing recorded the file as verified.
    expect(keySession.sessionHasExternalCopy()).toBe(false);
    // A failed unlock does not disable Verify backup either.
    await user.type(screen.getByLabelText('Vault passphrase'), 'wrong passphrase here');
    await user.click(screen.getByRole('button', { name: 'Unlock saved vault' }));
    await waitFor(() => { expect(screen.getByRole('alert')).toBeTruthy(); }, { timeout: 30_000 });
    await user.upload(screen.getByLabelText('Downloaded keystore file'), new File([mine], 'mine.json', { type: 'application/json' }));
    await user.type(screen.getByLabelText('Keystore passphrase'), PASS);
    expect(screen.getByRole('button', { name: 'Verify backup' })).toHaveProperty('disabled', false);
    expect(screen.getByRole('button', { name: 'Download encrypted keystore' })).toHaveProperty('disabled', false);
  });

  it('C-R4: asks before wiping keys that have no backup', async () => {
    const user = await open();
    await user.click(screen.getByRole('button', { name: 'Generate new keys' }));
    const pub = getSessionPublic();
    await user.click(screen.getByRole('button', { name: 'Wipe keys from memory' }));
    expect(getSessionPublic()).toBe(pub);
    expect(screen.getByText('Wipe keys that have no backup?')).toBeTruthy();
    await user.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(screen.queryByText('Wipe keys that have no backup?')).toBeNull();
    expect(getSessionPublic()).toBe(pub);
    await user.click(screen.getByRole('button', { name: 'Wipe keys from memory' }));
    await user.click(screen.getByRole('button', { name: 'Wipe the unsaved keys' }));
    expect(getSessionPublic()).toBeUndefined();
    expect(screen.getAllByText('Keys wiped from memory.').length).toBeGreaterThan(0);
    // New keys start without the earlier request: the first click asks again.
    await user.click(screen.getByRole('button', { name: 'Generate new keys' }));
    expect(screen.queryByText('Wipe keys that have no backup?')).toBeNull();
  });

  it('L1-06: pre-fills a generated keystore passphrase in clear and accepts it once typed again', async () => {
    cheapKeystoreExport();
    const user = await open();
    await user.click(screen.getByRole('button', { name: 'Generate new keys' }));
    const field = screen.getByLabelText<HTMLInputElement>('Passphrase (at least 14 characters)');
    const first = field.value;
    expect(first).toMatch(/^[a-z]{4,8}(?:-[a-z]{4,8}){5}$/);
    expect(field.type).toBe('text');
    expect(screen.getAllByText(/Suggested: 6 random words picked on this device \(60 bits\)/).length).toBeGreaterThan(0);
    const vaultField = screen.getByLabelText<HTMLInputElement>('New vault passphrase (14+ characters)');
    expect(vaultField.value).toMatch(/^[a-z]{4,8}(?:-[a-z]{4,8}){5}$/);
    expect(vaultField.value).not.toBe(first);
    await user.type(screen.getByLabelText('Repeat passphrase'), 'typed');
    await user.click(screen.getByRole('button', { name: 'Suggest another keystore passphrase' }));
    expect(field.value).not.toBe(first);
    expect(screen.getByLabelText<HTMLInputElement>('Repeat passphrase').value).toBe('');
    // Editing turns it into the user's own passphrase, which is not shown.
    await user.type(field, 'x');
    expect(field.type).toBe('password');
    await user.click(screen.getByRole('button', { name: 'Suggest another keystore passphrase' }));
    const click = vi.fn();
    URL.createObjectURL = (): string => 'blob:test';
    URL.revokeObjectURL = (): void => undefined;
    HTMLAnchorElement.prototype.click = click;
    await user.type(screen.getByLabelText('Repeat passphrase'), field.value);
    await user.click(screen.getByRole('button', { name: 'Download encrypted keystore' }));
    await waitFor(() => { expect(click).toHaveBeenCalled(); }, { timeout: 30_000 });
    expect(getSessionBackup()?.backedUp).toBe(true);
  });

  it('reports a blocked keystore download as a failure, re-enables the form and leaves the backup unverified', async () => {
    cheapKeystoreExport();
    const user = await open();
    await user.click(screen.getByRole('button', { name: 'Generate new keys' }));
    const field = screen.getByLabelText<HTMLInputElement>('Passphrase (at least 14 characters)');
    // A URL unique to this test: earlier tests' successful downloads leave delayed revocations that call whatever
    // URL.revokeObjectURL is installed when their timers fire, so counting every revocation would race with them.
    const revoked: string[] = [];
    URL.createObjectURL = (): string => 'blob:blocked-keystore';
    URL.revokeObjectURL = (url: string): void => { revoked.push(url); };
    vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => { throw new Error('download blocked'); });
    await user.type(screen.getByLabelText('Repeat passphrase'), field.value);
    const download = screen.getByRole('button', { name: 'Download encrypted keystore' });
    await user.click(download);
    await waitFor(() => { expect(revoked.filter((url) => url === 'blob:blocked-keystore')).toEqual(['blob:blocked-keystore']); }, { timeout: 30_000 });
    await waitFor(() => { expect((download as HTMLButtonElement).disabled).toBe(false); });
    expect(screen.queryByText(/Encrypted keystore downloaded\./)).toBeNull();
    expect(getSessionBackup()?.backedUp).not.toBe(true);
  });

  it('L1-01: asks before unlocking a saved vault over keys that have no backup', async () => {
    const saved = importSession({ spendingKeyHex: '11'.repeat(32), viewingKeyHex: '22'.repeat(32), signingKeyHex: '33'.repeat(32) });
    await saveEncryptedVault('violet comet maple lantern', { N: 1 << 14 });
    clearSession();
    const unsaved = generateSession();
    const user = await open();
    await user.type(await screen.findByLabelText('Vault passphrase'), 'violet comet maple lantern');
    await user.click(screen.getByRole('button', { name: 'Unlock saved vault' }));
    expect(screen.getByText('The keys loaded now have no backup')).toBeTruthy();
    expect(getSessionPublic()).toBe(unsaved);
    await user.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(screen.queryByText('The keys loaded now have no backup')).toBeNull();
    expect(getSessionPublic()).toBe(unsaved);
    await user.click(screen.getByRole('button', { name: 'Unlock saved vault' }));
    await user.click(screen.getByRole('button', { name: 'Replace the unsaved keys' }));
    await waitFor(() => { expect(getSessionPublic()?.metaAddress).toBe(saved.metaAddress); }, { timeout: 30_000 });
    expect(getSessionBackup()).toMatchObject({ backedUp: true, vaultStepUp: true });
  });

  it('C-R2: shows the no-backup banner once the vault the keys were unlocked from was deleted in another tab', async () => {
    generateSession();
    await saveEncryptedVault('violet comet maple lantern', { N: 1 << 14 });
    const record = (await vaultStore.get())!;
    clearSession();
    await unlockEncryptedVault('violet comet maple lantern');
    expect(getSessionBackup()?.backedUp).toBe(true);
    await vaultStore.delete(record);
    await open();
    expect(await screen.findByText('These seller keys have no backup')).toBeTruthy();
    expect(screen.getByText('Back up these seller keys first')).toBeTruthy();
    expect(getSessionBackup()).toMatchObject({ backedUp: false, vaultStepUp: true });
  });

  it('C-R9: wipes keys whose vault is still saved, and asks first once another tab deleted it while the page was open', async () => {
    generateSession();
    await saveEncryptedVault('violet comet maple lantern', { N: 1 << 14 });
    const record = (await vaultStore.get())!;
    const user = await open();
    expect(await screen.findByRole('button', { name: 'Unlock saved vault' })).toBeTruthy();
    await user.click(screen.getByRole('button', { name: 'Wipe keys from memory' }));
    await waitFor(() => { expect(getSessionPublic()).toBeUndefined(); });
    expect(screen.queryByText('Wipe keys that have no backup?')).toBeNull();

    await act(async () => { await unlockEncryptedVault('violet comet maple lantern'); });
    const pub = getSessionPublic();
    expect(await screen.findByRole('button', { name: 'Wipe keys from memory' })).toBeTruthy();
    expect(getSessionBackup()?.backedUp).toBe(true);
    await vaultStore.delete(record);                    // another tab: the keys in memory are now the only copy
    await user.click(screen.getByRole('button', { name: 'Wipe keys from memory' }));
    expect(await screen.findByText('Wipe keys that have no backup?')).toBeTruthy();
    expect(getSessionPublic()).toBe(pub);
    expect(screen.getByText('These seller keys have no backup')).toBeTruthy();
    await user.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(getSessionPublic()).toBe(pub);
  });

  it('C-R12: asks before an unlock replaces keys whose vault another tab replaced while the page was open', async () => {
    // The vault another tab will save: different keys under another passphrase.
    generateSession();
    await saveEncryptedVault('amber harbor cobalt meadow', { N: 1 << 14 });
    const other = (await vaultStore.get())!;
    await vaultStore.delete(other);
    clearSession();
    generateSession();
    await saveEncryptedVault('violet comet maple lantern', { N: 1 << 14 });
    const record = (await vaultStore.get())!;
    const pub = getSessionPublic();
    const user = await open();
    expect(await screen.findByRole('button', { name: 'Unlock saved vault' })).toBeTruthy();
    expect(getSessionBackup()?.backedUp).toBe(true);
    await vaultStore.delete(record);                    // another tab deletes the loaded keys' only copy ...
    await vaultStore.putIfEmpty(other, () => undefined); // ... and saves a vault holding other keys
    await user.type(screen.getByLabelText('Vault passphrase'), 'amber harbor cobalt meadow');
    await user.click(screen.getByRole('button', { name: 'Unlock saved vault' }));
    expect(await screen.findByText('The keys loaded now have no backup')).toBeTruthy();
    expect(getSessionPublic()).toBe(pub);
    expect(getSessionBackup()?.backedUp).toBe(false);
    await user.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(getSessionPublic()).toBe(pub);
  });

  it('C-R12: the unlock itself refuses to replace keys whose vault copy is gone unless the user confirmed', async () => {
    generateSession();
    await saveEncryptedVault('amber harbor cobalt meadow', { N: 1 << 14 });
    const other = (await vaultStore.get())!;
    await vaultStore.delete(other);
    clearSession();
    generateSession();
    await saveEncryptedVault('violet comet maple lantern', { N: 1 << 14 });
    const record = (await vaultStore.get())!;
    const pub = getSessionPublic();
    await vaultStore.delete(record);
    await vaultStore.putIfEmpty(other, () => undefined);
    await expect(unlockEncryptedVault('amber harbor cobalt meadow')).rejects.toThrow(/no backup/);
    expect(getSessionPublic()).toBe(pub);
    await unlockEncryptedVault('amber harbor cobalt meadow', undefined, undefined, { replaceUnsavedKeys: true });
    expect(getSessionPublic()).not.toBe(pub);
  });

  it('C-R9: drops a wipe request when the keys change while their vault is looked up', async () => {
    generateSession();
    await saveEncryptedVault('violet comet maple lantern', { N: 1 << 14 });
    const user = await open();
    expect(await screen.findByRole('button', { name: 'Unlock saved vault' })).toBeTruthy();
    const durable = vaultStore;
    const held: (() => void)[] = [];
    setKeyVaultStoreForTests({
      get: async () => { await new Promise<void>((resolve) => { held.push(resolve); }); return durable.get(); },
      putIfEmpty: (...args: Parameters<KeyVaultStore['putIfEmpty']>) => durable.putIfEmpty(...args),
      delete: (...args: Parameters<KeyVaultStore['delete']>) => durable.delete(...args),
    });
    await user.click(screen.getByRole('button', { name: 'Wipe keys from memory' }));
    expect(held).toHaveLength(1);
    act(() => { generateSession(); });                 // new keys, with no backup, while the vault is read
    const replacement = getSessionPublic();
    await act(async () => { for (const release of held.splice(0)) release(); await new Promise((resolve) => setTimeout(resolve, 0)); });
    expect(getSessionPublic()).toBe(replacement);
    expect(screen.queryByText('Wipe keys that have no backup?')).toBeNull();
    expect(screen.queryByText('Keys wiped from memory.')).toBeNull();
  });

  it('L1-02: exporting keys tied to a vault needs that vault\'s passphrase', async () => {
    importSession({ spendingKeyHex: '11'.repeat(32), viewingKeyHex: '22'.repeat(32), signingKeyHex: '33'.repeat(32) });
    await saveEncryptedVault('violet comet maple lantern', { N: 1 << 14 });
    cheapKeystoreExport();
    const click = vi.fn();
    URL.createObjectURL = (): string => 'blob:test';
    URL.revokeObjectURL = (): void => undefined;
    HTMLAnchorElement.prototype.click = click;
    const user = await open();
    await user.type(await screen.findByLabelText('Passphrase of the vault these keys are tied to'), 'attacker chosen phrase 42!');
    await user.clear(screen.getByLabelText('Passphrase (at least 14 characters)'));
    await user.type(screen.getByLabelText('Passphrase (at least 14 characters)'), 'attacker chosen phrase 42!');
    await user.type(screen.getByLabelText('Repeat passphrase'), 'attacker chosen phrase 42!');
    await user.click(screen.getByRole('button', { name: 'Download encrypted keystore' }));
    await waitFor(() => { expect(screen.getByRole('alert').textContent).toMatch(/Wrong passphrase/); }, { timeout: 15_000 });
    expect(click).not.toHaveBeenCalled();
    expect(screen.getByLabelText<HTMLInputElement>('Passphrase of the vault these keys are tied to').value).toBe('');
    await user.type(screen.getByLabelText('Passphrase of the vault these keys are tied to'), 'violet comet maple lantern');
    await user.click(screen.getByRole('button', { name: 'Download encrypted keystore' }));
    await waitFor(() => { expect(click).toHaveBeenCalled(); }, { timeout: 30_000 });
  });

  it('imports a keystore file with the right passphrase and rejects the wrong one', async () => {
    const user = await open();
    await user.click(screen.getByRole('button', { name: 'Generate new keys' }));
    const original = getSessionPublic()!;
    const { exportKeystore } = await import('../lib/session');
    const text = await exportKeystore('a long passphrase', { N: 1 << 14 });
    await user.click(screen.getByRole('button', { name: 'Wipe keys from memory' }));
    // The keystore was made here, not downloaded: the keys still count as unsaved (C-R4).
    await user.click(screen.getByRole('button', { name: 'Wipe the unsaved keys' }));
    await user.click(screen.getByText('Import an encrypted keystore'));
    const input = screen.getByLabelText('Keystore file');
    await user.click(screen.getByRole('button', { name: 'Decrypt and load' }));
    expect(screen.getByRole('alert').textContent).toMatch(/Choose a keystore file/);
    await user.upload(input, new File([text], 'ks.json', { type: 'application/json' }));
    await user.type(screen.getByLabelText('Passphrase'), 'wrong wrong wrong');
    await user.click(screen.getByRole('button', { name: 'Decrypt and load' }));
    await waitFor(() => { expect(screen.getByRole('alert').textContent).toMatch(/Wrong passphrase/); }, { timeout: 15_000 });
    await user.clear(screen.getByLabelText('Passphrase'));
    await user.type(screen.getByLabelText('Passphrase'), 'a long passphrase');
    await user.click(screen.getByRole('button', { name: 'Decrypt and load' }));
    await waitFor(() => { expect(getSessionPublic()?.metaAddress).toBe(original.metaAddress); }, { timeout: 15_000 });
  });

  it('rejects oversized keystore files without reading them', async () => {
    const user = await open();
    await user.click(screen.getByText('Import an encrypted keystore'));
    await user.upload(screen.getByLabelText('Keystore file'), new File(['x'.repeat(9000)], 'big.json', { type: 'application/json' }));
    await user.type(screen.getByLabelText('Passphrase'), 'whatever pass');
    await user.click(screen.getByRole('button', { name: 'Decrypt and load' }));
    expect(screen.getByRole('alert').textContent).toMatch(/not a GhostPay keystore/);
  });
});


it('imports only an encrypted keystore QR and waits for explicit decryption', async () => {
  generateSession();
  const original = getSessionPublic();
  const { exportKeystore } = await import('../lib/session');
  const text = await exportKeystore('a long passphrase', { N: 1 << 14 });
  clearSession();
  const user = await open();
  await user.click(screen.getByText('Import an encrypted keystore'));
  // The public pairing importer on the same page has its own paste box; scope to the keystore disclosure.
  const keystoreBox = within(screen.getByText('Import an encrypted keystore').closest('details')!);
  fireEvent.change(keystoreBox.getByLabelText('Or paste QR text'), { target: { value: text } });
  await user.click(keystoreBox.getByRole('button', { name: 'Use pasted text' }));
  expect(getSessionPublic()).toBeUndefined();
  await user.type(screen.getByLabelText('Passphrase'), 'a long passphrase');
  const actualImport = keySession.importKeystore;
  let importPromise: ReturnType<typeof actualImport> | undefined;
  const observedImport = vi.spyOn(keySession, 'importKeystore').mockImplementation((...args) => {
    importPromise = actualImport(...args);
    return importPromise;
  });
  try {
    expect(observedImport).not.toHaveBeenCalled();
    expect(getSessionPublic()).toBeUndefined();
    await user.click(screen.getByRole('button', { name: 'Decrypt and load' }));
    expect(observedImport).toHaveBeenCalledOnce();
    expect(importPromise).toBeDefined();
    // Await the real scrypt/AES-GCM operation instead of imposing an unrelated
    // one-second polling deadline on the explicit-consent behavior under test.
    await act(async () => { await importPromise; });
    expect(getSessionPublic()?.metaAddress).toBe(original?.metaAddress);
    expect(screen.queryByLabelText('Passphrase')).toBeNull();
  } finally { observedImport.mockRestore(); }
});

it('does not install keys if the encrypted import disclosure closes during file reading', async () => {
  generateSession();
  const { exportKeystore } = await import('../lib/session');
  const text = await exportKeystore('a long passphrase', { N: 1 << 14 });
  clearSession();
  const user = await open();
  await user.click(screen.getByText('Import an encrypted keystore'));
  let finish!: (value: string) => void;
  const file = new File([text], 'keys.json', { type: 'application/json' });
  Object.defineProperty(file, 'text', { value: () => new Promise<string>((resolve) => { finish = resolve; }) });
  await user.upload(screen.getByLabelText('Keystore file'), file);
  await user.type(screen.getByLabelText('Passphrase'), 'a long passphrase');
  await user.click(screen.getByRole('button', { name: 'Decrypt and load' }));
  await user.click(screen.getByText('Import an encrypted keystore'));
  act(() => { finish(text); });
  expect(getSessionPublic()).toBeUndefined();
  expect(screen.getByLabelText<HTMLInputElement>('Passphrase').value).toBe('');
});

describe('encrypted vault save lifetime', () => {
  const PASSPHRASE = 'violet comet maple lantern';
  const SAVED = 'Encrypted seller vault saved in this browser. The passphrase was cleared.';

  async function startSave(store: KeyVaultStore): Promise<ReturnType<typeof userEvent.setup>> {
    setKeyVaultStoreForTests(store);
    const user = await open();
    await user.click(screen.getByRole('button', { name: 'Generate new keys' }));
    await user.clear(await screen.findByLabelText('New vault passphrase (14+ characters)'));
    await user.type(screen.getByLabelText('New vault passphrase (14+ characters)'), PASSPHRASE);
    await user.type(screen.getByLabelText('Repeat vault passphrase'), PASSPHRASE);
    await user.click(screen.getByRole('button', { name: 'Save encrypted vault in this browser' }));
    return user;
  }

  it('does not commit or report a save whose keys were wiped while the PUT was pending', async () => {
    const durable = new MemoryKeyVaultStore();
    let reachedPut!: () => void;
    let releasePut!: () => void;
    const putStarted = new Promise<void>((resolve) => { reachedPut = resolve; });
    const putGate = new Promise<void>((resolve) => { releasePut = resolve; });
    const store: KeyVaultStore = {
      get: () => durable.get(),
      putIfEmpty: async (...args: Parameters<KeyVaultStore['putIfEmpty']>) => { reachedPut(); await putGate; return durable.putIfEmpty(...args); },
      delete: (...args: Parameters<KeyVaultStore['delete']>) => durable.delete(...args),
    };
    const user = await startSave(store);
    await act(async () => { await putStarted; });
    await user.click(screen.getByRole('button', { name: 'Wipe keys from memory' }));
    await user.click(screen.getByRole('button', { name: 'Wipe the unsaved keys' }));
    await act(async () => { releasePut(); await Promise.resolve(); });
    await waitFor(() => { expect(screen.getByRole('alert').textContent).toMatch(/changed during this action/); }, { timeout: 15_000 });
    expect(await durable.get()).toBeUndefined();
    expect(screen.queryByText(SAVED)).toBeNull();
    expect(getSessionPublic()).toBeUndefined();
  });

  it('reports a durable commit honestly when the keys change after the write landed', async () => {
    const durable = new MemoryKeyVaultStore();
    let committed!: () => void;
    let finish!: () => void;
    const commitSeen = new Promise<void>((resolve) => { committed = resolve; });
    const finishGate = new Promise<void>((resolve) => { finish = resolve; });
    const store: KeyVaultStore = {
      get: () => durable.get(),
      putIfEmpty: async (...args: Parameters<KeyVaultStore['putIfEmpty']>) => { await durable.putIfEmpty(...args); committed(); await finishGate; },
      delete: (...args: Parameters<KeyVaultStore['delete']>) => durable.delete(...args),
    };
    const user = await startSave(store);
    await act(async () => { await commitSeen; });
    const ciphertext = await durable.get();
    expect(ciphertext).toBeDefined();
    // The save has not returned yet, so the keys still count as unsaved (C-R4).
    await user.click(screen.getByRole('button', { name: 'Wipe keys from memory' }));
    await user.click(screen.getByRole('button', { name: 'Wipe the unsaved keys' }));
    await act(async () => { finish(); await Promise.resolve(); });
    await waitFor(() => { expect(screen.getByRole('alert').textContent).toMatch(/saved for the seller keys that were loaded when you started/); }, { timeout: 15_000 });
    expect(await durable.get()).toBe(ciphertext);
    expect(screen.queryByText(SAVED)).toBeNull();
    expect(await screen.findByRole('button', { name: 'Unlock saved vault' })).toBeTruthy();
  });
});

describe('encrypted vault delete confirmation', () => {
  const PASSPHRASE = 'violet comet maple lantern';
  const CONFIRM = 'Confirm delete encrypted vault';
  const DELETED = 'Encrypted vault deleted from this browser.';

  /** Saves vault A for one key set and returns valid ciphertext B for a different key set. */
  async function savedAWithReplacementB(): Promise<{ a: string; b: string }> {
    generateSession();
    const { exportKeystore } = await import('../lib/session');
    const b = await exportKeystore(PASSPHRASE, { N: 1 << 14 });
    clearSession();
    generateSession();
    await saveEncryptedVault(PASSPHRASE, { N: 1 << 14 });
    clearSession();
    const a = (await vaultStore.get())!;
    expect(a).not.toBe(b);
    return { a, b };
  }

  /** Simulates another tab replacing the shared record. */
  async function replaceStored(from: string, to: string | undefined): Promise<void> {
    await act(async () => {
      await vaultStore.delete(from);
      if (to !== undefined) await vaultStore.putIfEmpty(to);
    });
  }

  async function openConfirmation(): Promise<ReturnType<typeof userEvent.setup>> {
    const user = await open();
    await user.click(await screen.findByRole('button', { name: 'Delete encrypted vault' }));
    const confirm = await screen.findByRole<HTMLButtonElement>('button', { name: CONFIRM });
    expect(confirm.disabled).toBe(true);
    await user.type(screen.getByLabelText(/This vault may be the only copy/), CONFIRM);
    expect(confirm.disabled).toBe(false);
    return user;
  }

  it('preserves the locked vault on an accidental confirm and resets typed consent when reopened', async () => {
    const { a } = await savedAWithReplacementB();
    const user = await open();
    const begin = () => user.click(screen.getByRole('button', { name: 'Delete encrypted vault' }));
    await begin();
    const input = await screen.findByLabelText(/This vault may be the only copy/);
    await user.type(input, 'delete');
    await user.click(screen.getByRole('button', { name: CONFIRM }));
    expect(await vaultStore.get()).toBe(a);
    await user.clear(input);
    await user.type(input, CONFIRM);
    await user.click(screen.getByRole('button', { name: 'Cancel' }));
    await begin();
    expect((await screen.findByLabelText<HTMLInputElement>(/This vault may be the only copy/)).value).toBe('');
    expect(screen.getByRole<HTMLButtonElement>('button', { name: CONFIRM }).disabled).toBe(true);
    expect(await vaultStore.get()).toBe(a);
  });

  it('Cancel keeps vault A byte-for-byte', async () => {
    const { a } = await savedAWithReplacementB();
    const user = await openConfirmation();
    await user.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(await vaultStore.get()).toBe(a);
    expect(screen.getByRole('button', { name: 'Unlock saved vault' })).toBeTruthy();
  });

  it('a stale confirmation cannot delete replacement vault B (A -> B)', async () => {
    const { a, b } = await savedAWithReplacementB();
    const user = await openConfirmation();
    await replaceStored(a, b);
    await user.click(screen.getByRole('button', { name: CONFIRM }));
    await waitFor(() => { expect(screen.getByRole('alert').textContent).toMatch(/vault changed/i); });
    expect(await vaultStore.get()).toBe(b);
    expect(screen.queryByRole('button', { name: CONFIRM })).toBeNull();
    expect(screen.queryByText(DELETED)).toBeNull();
    expect(screen.getByRole('button', { name: 'Unlock saved vault' })).toBeTruthy();
  });

  it('a stale confirmation rejects when the vault was removed and B saved meanwhile (A -> empty -> B)', async () => {
    const { a, b } = await savedAWithReplacementB();
    const user = await openConfirmation();
    await replaceStored(a, undefined);
    expect(await vaultStore.get()).toBeUndefined();
    await act(async () => { await vaultStore.putIfEmpty(b); });
    await user.click(screen.getByRole('button', { name: CONFIRM }));
    await waitFor(() => { expect(screen.getByRole('alert').textContent).toMatch(/vault changed/i); });
    expect(await vaultStore.get()).toBe(b);
    expect(screen.queryByText(DELETED)).toBeNull();
  });

  it('rejects when B lands between the Confirm click and the delete transaction', async () => {
    const { a, b } = await savedAWithReplacementB();
    const durable = vaultStore;
    let reachedDelete!: () => void;
    let releaseDelete!: () => void;
    const deleteStarted = new Promise<void>((resolve) => { reachedDelete = resolve; });
    const deleteGate = new Promise<void>((resolve) => { releaseDelete = resolve; });
    setKeyVaultStoreForTests({
      get: () => durable.get(),
      putIfEmpty: (...args: Parameters<KeyVaultStore['putIfEmpty']>) => durable.putIfEmpty(...args),
      delete: async (...args: Parameters<KeyVaultStore['delete']>) => { reachedDelete(); await deleteGate; return durable.delete(...args); },
    });
    const user = await openConfirmation();
    await user.click(screen.getByRole('button', { name: CONFIRM }));
    await act(async () => { await deleteStarted; });
    await replaceStored(a, b);
    await act(async () => { releaseDelete(); await Promise.resolve(); });
    await waitFor(() => { expect(screen.getByRole('alert').textContent).toMatch(/vault changed/i); });
    expect(await durable.get()).toBe(b);
    expect(screen.queryByText(DELETED)).toBeNull();
  });

  it('an unchanged confirmation deletes A, and a repeated click cannot delete a later B', async () => {
    const { a, b } = await savedAWithReplacementB();
    const durable = vaultStore;
    const gates: (() => void)[] = [];
    const deletes: (string | undefined)[] = [];
    setKeyVaultStoreForTests({
      get: () => durable.get(),
      putIfEmpty: (...args: Parameters<KeyVaultStore['putIfEmpty']>) => durable.putIfEmpty(...args),
      delete: async (...args: Parameters<KeyVaultStore['delete']>) => {
        deletes.push(args[0]);
        await new Promise<void>((resolve) => { gates.push(resolve); });
        return durable.delete(...args);
      },
    });
    await openConfirmation();
    const confirm = screen.getByRole('button', { name: CONFIRM });
    fireEvent.click(confirm);
    fireEvent.click(confirm);
    await waitFor(() => { expect(gates.length).toBeGreaterThan(0); });
    await act(async () => { gates.shift()?.(); await Promise.resolve(); });
    expect(await screen.findAllByText(DELETED)).toHaveLength(2);
    expect(await durable.get()).toBeUndefined();
    await act(async () => { await durable.putIfEmpty(b); });
    await act(async () => { for (const release of gates.splice(0)) release(); await Promise.resolve(); });
    expect(await durable.get()).toBe(b);
    expect(deletes.every((expected) => expected === a)).toBe(true);
  });

  it('shows a visible error when browser storage fails during delete', async () => {
    const { a } = await savedAWithReplacementB();
    const durable = vaultStore;
    setKeyVaultStoreForTests({
      get: () => durable.get(),
      putIfEmpty: (...args: Parameters<KeyVaultStore['putIfEmpty']>) => durable.putIfEmpty(...args),
      delete: () => Promise.reject(new Error('simulated browser storage failure')),
    });
    const user = await openConfirmation();
    await user.click(screen.getByRole('button', { name: CONFIRM }));
    await waitFor(() => { expect(screen.getByRole('alert')).toBeTruthy(); });
    expect(screen.queryByText(DELETED)).toBeNull();
    expect(await durable.get()).toBe(a);
  });
});

describe('G2-05: typed key hex and passphrases do not outlive their use', () => {
  const SPEND = 'Spending private key (64 hex characters)';
  const VIEW = 'Viewing private key (64 hex characters)';
  const SIGN = 'Invoice-signing private key (optional)';
  /** react-dom mirrors a controlled input's value into its value attribute, so both must be empty. */
  const expectEmpty = (field: HTMLInputElement): void => {
    expect(field.value).toBe('');
    expect(field.getAttribute('value') ?? '').toBe('');
  };

  it('a failed hex import clears the typed keys and their value attributes', async () => {
    const user = await open();
    await user.click(screen.getByText('Import existing keys (hex)'));
    await user.type(screen.getByLabelText(SPEND), 'abc');
    await user.type(screen.getByLabelText(VIEW), '22'.repeat(32));
    await user.type(screen.getByLabelText(SIGN), '33'.repeat(32));
    expect(screen.getByLabelText(VIEW).getAttribute('value')).toBe('22'.repeat(32));
    await user.click(screen.getByRole('button', { name: 'Load keys' }));
    expect(screen.getByRole('alert').textContent).toMatch(/64 hexadecimal/);
    for (const label of [SPEND, VIEW, SIGN]) expectEmpty(screen.getByLabelText<HTMLInputElement>(label));
  });

  it('typed hex keys are gone once other keys were loaded and wiped', async () => {
    const user = await open();
    await user.click(screen.getByText('Import existing keys (hex)'));
    await user.type(screen.getByLabelText(VIEW), '22'.repeat(32));
    await user.click(screen.getByRole('button', { name: 'Generate new keys' }));
    await user.click(screen.getByRole('button', { name: 'Wipe keys from memory' }));
    await user.click(screen.getByRole('button', { name: 'Wipe the unsaved keys' }));
    expectEmpty(screen.getByLabelText<HTMLInputElement>(VIEW));
  });

  it('the idle lock clears them without keys, and while unsaved keys stay loaded', async () => {
    window.localStorage.setItem(SETTINGS_KEY, JSON.stringify({ lockTimeoutMin: 1 }));
    vi.useFakeTimers();
    try {
      renderApp(makeServices());
      fireEvent.click(within(screen.getByRole('navigation', { name: 'Main' })).getByRole('button', { name: 'Seller keys' }));
      fireEvent.change(screen.getByLabelText(SPEND), { target: { value: '11'.repeat(32) } });
      fireEvent.change(screen.getByLabelText('Passphrase'), { target: { value: 'my keystore phrase' } });
      expect(screen.getByLabelText(SPEND).getAttribute('value')).toBe('11'.repeat(32));
      await act(async () => { await vi.advanceTimersByTimeAsync(61_000); });
      expectEmpty(screen.getByLabelText<HTMLInputElement>(SPEND));
      expectEmpty(screen.getByLabelText<HTMLInputElement>('Passphrase'));

      fireEvent.click(screen.getByRole('button', { name: 'Generate new keys' }));
      await act(async () => { await vi.advanceTimersByTimeAsync(0); });
      const own = { keystore: 'my own keystore passphrase', vault: 'my own vault passphrase' };
      fireEvent.change(screen.getByLabelText('Passphrase (at least 14 characters)'), { target: { value: own.keystore } });
      fireEvent.change(screen.getByLabelText('New vault passphrase (14+ characters)'), { target: { value: own.vault } });
      fireEvent.pointerDown(window);                    // activity re-arms the idle timer
      await act(async () => { await vi.advanceTimersByTimeAsync(61_000); });
      expect(hasSession()).toBe(true);                  // no backup, so the idle lock keeps the keys (L1-01)
      for (const [label, typed] of [['Passphrase (at least 14 characters)', own.keystore], ['New vault passphrase (14+ characters)', own.vault]] as const) {
        const field = screen.getByLabelText<HTMLInputElement>(label);
        expect(field.value).not.toBe(typed);
        expect(field.getAttribute('value')).not.toBe(typed);
      }
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('G2-06: vault passphrases are not offered to the browser password manager', () => {
  const PASS = 'violet comet maple lantern';
  /** No credential autocomplete token and the field's own non-credential name. */
  const expectNotCredential = (label: string, name: string): void => {
    const field = screen.getByLabelText<HTMLInputElement>(label);
    expect(field.getAttribute('autocomplete')).toBe('off');
    expect(field.getAttribute('name')).toBe(name);
  };
  const hintOf = (label: string): string => document.getElementById(screen.getByLabelText(label).getAttribute('aria-describedby') ?? '')?.textContent ?? '';

  it('uses autocomplete="off" and distinct non-credential names on every vault and step-up field, and says not to save', async () => {
    importSession({ spendingKeyHex: '11'.repeat(32), viewingKeyHex: '22'.repeat(32), signingKeyHex: '33'.repeat(32) });
    await saveEncryptedVault(PASS, { N: 1 << 14 });
    const user = await open();
    expectNotCredential('Vault passphrase', 'ghostpay-vault-unlock');
    expect(hintOf('Vault passphrase')).toMatch(/Do not let your browser or password manager save this passphrase/);
    expect(screen.getByText(/Unlocking replaces the keys currently in memory/).textContent).toMatch(/GhostPay never stores your passphrase\.$/);
    expectNotCredential('Passphrase of the vault these keys are tied to', 'ghostpay-step-up-export');
    await user.click(screen.getByRole('button', { name: 'Delete encrypted vault' }));
    expectNotCredential('Passphrase of this vault', 'ghostpay-vault-delete');
    await user.type(screen.getByLabelText('Passphrase of this vault'), PASS);
    await user.click(screen.getByRole('button', { name: 'Confirm delete encrypted vault' }));
    // The keys stay tied to the deleted vault, so saving a new one needs its passphrase as well (L1-02).
    expect(await screen.findByLabelText('New vault passphrase (14+ characters)', undefined, { timeout: 15_000 })).toBeTruthy();
    expectNotCredential('New vault passphrase (14+ characters)', 'ghostpay-vault-new');
    expectNotCredential('Repeat vault passphrase', 'ghostpay-vault-new-again');
    expect(hintOf('New vault passphrase (14+ characters)')).toMatch(/Do not let your browser or password manager save this passphrase/);
    const stepUps = screen.getAllByLabelText<HTMLInputElement>('Passphrase of the vault these keys are tied to');
    expect(stepUps.map((field) => [field.getAttribute('autocomplete'), field.getAttribute('name')])).toEqual([['off', 'ghostpay-step-up-export'], ['off', 'ghostpay-step-up-vault-save']]);
    expect(document.querySelectorAll('input[autocomplete="current-password"], input[autocomplete="new-password"][name^="ghostpay-vault"]')).toHaveLength(0);
  });
});
