import { createHash } from 'node:crypto';
import { hexToBytes, utf8ToBytes } from '@noble/hashes/utils.js';
import {
  buildInventoryEntry, createBackupInventory, openBackupInventory, sealBackupInventory, type BackupInventoryEntry,
} from '@ghostpay/ux-vault/portable';
import { describe, expect, it, vi } from 'vitest';
import keys from '../../../../test-vectors/seller-keystore-v1.json';
import stealth from '../../../../test-vectors/stealth-export.json';
import tags from '../../../../test-vectors/tags.json';
import history from '../../../../test-vectors/reconciliation.json';
import { decryptBackupInventory, verifyBackupInventory } from '../../../../tools/offline-recovery/crypto-core';
import {
  compareBackupFiles, createFailureMessage, createSavedInventory, inspectFailureMessage, inspectSavedInventory,
  type PaymentJournalProbe,
} from './backupInventory';
import { sealJournal } from './attemptJournalPortable';
import { MAX_KEYSTORE_BYTES } from './keystore';
import { clearSession, getSessionBackup, getSessionPublic, importSession } from './session';

const passphrase = 'cobalt lantern cedar harbor';
const seller = new File([keys.files.valid.text], 'ghostpay-keystore.json');
const other = new File([keys.files.otherSeller.text], seller.name);
const master = new File([stealth.files.master.text], 'ghostpay-stealth-master.json');
const tagFile = new File([hexToBytes(tags.valid[0]!.archiveHex)], 'ghostpay-tags.gpa');
const publicFile = new File([stealth.files.public.text], 'ghostpay-stealth-public.json');
const historyFile = new File([history.valid[0]!.envelope], 'ghostpay-reconciliation-encrypted.json');
const signal = new AbortController().signal;

/** Every kind of export and its inventory, sealed once: each seal or open derives a key, which is slow on a busy runner. */
let everyExport: Promise<{ readonly files: readonly File[]; readonly sealed: string }> | undefined;
const sealedExports = () => (everyExport ??= (async () => {
  const journal = await sealJournal(passphrase, () => Promise.resolve('[[],[]]'));
  const files = [seller, master, publicFile, tagFile,
    new File([stealth.files.single.text], 'ghostpay-stealth-keypair.json'),
    new File([stealth.files.archive.text], 'ghostpay-stealth-keypairs.json'),
    new File([journal], 'ghostpay-wallet-attempts.txt')];
  return { files, sealed: await createSavedInventory(files, 'tor-ephemeral', passphrase, signal) };
})());

describe('inventory of separately saved browser exports', () => {
  it('opens the browser writer in both the portable codec and the independent offline reader', async () => {
    const { files, sealed } = await sealedExports();
    expect(sealed).not.toContain(seller.name);
    expect(sealed).not.toContain(keys.seller.metaAddress);
    expect(sealed).not.toContain(passphrase);
    const opened = await openBackupInventory(sealed, passphrase);
    expect(opened.header.kdf.N).toBe(131_072);
    expect(opened.document.entries.map((entry) => entry.kind)).toEqual([
      'seller-keystore-v1', 'stealth-master-v1', 'stealth-public-v1', 'tag-archive-v1',
      'stealth-keypair-v1', 'stealth-keypair-v1', 'payment-journal-v1',
    ]);
    const independent = await decryptBackupInventory(sealed, passphrase);
    const bytes = await Promise.all(files.map(async (file) => ({ filename: file.name, bytes: new Uint8Array(await file.arrayBuffer()) })));
    expect(verifyBackupInventory(independent, bytes).ok).toBe(true);
    expect(verifyBackupInventory(independent, bytes.slice(1)).ok).toBe(false);
  }, 120_000);

  it('accepts exactly the saved files, in any order, and only with the right passphrase', async () => {
    const { files, sealed } = await sealedExports();
    const inventory = new File([sealed], 'ghostpay-backup-inventory.json');
    const complete = { ok: true, status: 'complete', blockers: [], counts: { matched: 7, missing: 0, tampered: 0, extra: 0 } };
    await expect(compareBackupFiles(inventory, [...files].reverse(), passphrase, signal)).resolves.toEqual(complete);
    await expect(compareBackupFiles(inventory, files.slice(1), passphrase, signal)).resolves.toEqual({
      ok: false, status: 'incomplete', blockers: ['missing-required-artifact'], counts: { matched: 6, missing: 1, tampered: 0, extra: 0 },
    });
    await expect(compareBackupFiles(inventory, [other, ...files.slice(1)], passphrase, signal)).resolves.toEqual({
      ok: false, status: 'tampered', blockers: ['tampered-artifact'], counts: { matched: 6, missing: 0, tampered: 1, extra: 0 },
    });
    await expect(compareBackupFiles(inventory, [...files, historyFile], passphrase, signal)).resolves.toEqual({
      ok: false, status: 'incomplete', blockers: ['extra-file'], counts: { matched: 7, missing: 0, tampered: 0, extra: 1 },
    });
    await expect(compareBackupFiles(inventory, files, 'wrong', signal)).rejects.toThrow();
  }, 120_000);

  it('keeps the exact bytes of a saved seller keystore with its permitted single leading mark', async () => {
    const text = keys.files.valid.text;
    const marked = new File(['\uFEFF' + text], seller.name);
    const sealed = await createSavedInventory([marked], 'tor-ephemeral', passphrase, signal);
    const independent = await decryptBackupInventory(sealed, passphrase);
    expect(independent.entries[0]).toMatchObject({
      byteLength: marked.size,
      sha256: '0x' + createHash('sha256').update(new Uint8Array(await marked.arrayBuffer())).digest('hex'),
    });
    const check = async (file: File): Promise<boolean> => verifyBackupInventory(independent, [
      { filename: file.name, bytes: new Uint8Array(await file.arrayBuffer()) },
    ]).ok;
    expect(await check(marked)).toBe(true);
    expect(await check(seller)).toBe(false);
    for (const edited of ['\uFEFF\uFEFF' + text, '\uFEFF' + text.padEnd(MAX_KEYSTORE_BYTES)]) {
      await expect(createSavedInventory([new File([edited], seller.name)], 'standard', passphrase, signal)).rejects.toThrow();
    }
  }, 60_000);

  it('checks actual names, envelope headers, seller scope and temporary-session key requirements before sealing', async () => {
    const invalid = [
      [], [seller, seller], [seller, other], [other, master],
      [new File(['not a keystore'], seller.name)], [new File([stealth.files.single.text], seller.name)],
      [new File([keys.files.valid.text], 'ghostpay-stealth-master.json')],
      [new File([keys.files.valid.text], 'private.json')], [new File(['bad'], 'ghostpay-wallet-attempts.txt')],
      [new File([keys.files.valid.text], 'ghostpay-stealth-private-key.txt')],
      [new File([utf8ToBytes('\uFEFF' + stealth.files.master.text)], master.name)],
    ];
    for (const files of invalid) await expect(createSavedInventory(files, 'standard', passphrase, signal)).rejects.toThrow();
    await expect(createSavedInventory([tagFile], 'tor-ephemeral', passphrase, signal)).rejects.toThrow();
    const historyOnly = await createSavedInventory([historyFile], 'standard', passphrase, signal);
    expect((await openBackupInventory(historyOnly, passphrase)).document.entries[0]).toMatchObject({
      kind: 'reconciliation-vault-v1', chainId: history.scope.chainId,
    });
  });

  it('rejects matching bytes from a different history owner or a previous invoice signer', async () => {
    const saved = async (file: File) => new File(
      [await createSavedInventory([file], 'standard', passphrase, signal)], 'ghostpay-backup-inventory.json',
    );
    const historyInventory = await saved(historyFile);
    const keyInventory = await saved(seller);
    const paymentKeys = { spendingKeyHex: keys.seller.spendingPrivateKey, viewingKeyHex: keys.seller.viewingPrivateKey };
    try {
      // Recovering payment keys alone can leave the same address with a new invoice signer.
      const loaded = importSession({ ...paymentKeys, signingKeyHex: keys.otherSeller.signingPrivateKey });
      expect(loaded.metaAddress).toBe(keys.seller.metaAddress);
      expect(loaded.signerPublicKey).not.toBe(keys.seller.signer);
      const before = getSessionBackup();
      for (const [inventory, file] of [[historyInventory, historyFile], [keyInventory, seller]] as const) {
        const result = await compareBackupFiles(inventory, [file], passphrase, signal);
        expect.soft(result).toEqual({
          ok: false, status: 'mismatched', blockers: ['meta-address-mismatch'],
          counts: { matched: 1, missing: 0, tampered: 0, extra: 0 },
        });
      }
      expect(getSessionPublic()).toBe(loaded);
      expect(getSessionBackup()).toEqual(before);
      const changed = new File(['damaged'], historyFile.name);
      await expect(compareBackupFiles(historyInventory, [changed], passphrase, signal))
        .resolves.toMatchObject({ status: 'tampered', blockers: ['tampered-artifact'] });
      importSession({ ...paymentKeys, signingKeyHex: keys.seller.signingPrivateKey });
      await expect(compareBackupFiles(keyInventory, [seller], passphrase, signal))
        .resolves.toMatchObject({ ok: true, status: 'complete' });
    } finally { clearSession(); }
  }, 120_000);

  it('checks optional inventory labels against matching file headers without a loaded seller', async () => {
    expect(getSessionPublic()).toBeUndefined();
    const compare = async (file: File, labels: Pick<BackupInventoryEntry, 'kind' | 'metaAddress' | 'chainId'>) => {
      const entry = buildInventoryEntry({
        id: '001', filename: file.name, bytes: new Uint8Array(await file.arrayBuffer()), ...labels,
      });
      const doc = createBackupInventory({ entries: [entry], sessionProfile: 'standard', createdAt: new Date() });
      const sealed = await sealBackupInventory(doc, { passphrase, N: 1 << 14 });
      return compareBackupFiles(new File([sealed], 'ghostpay-backup-inventory.json'), [file], passphrase, signal);
    };
    const mismatch = {
      ok: false, status: 'mismatched', blockers: ['meta-address-mismatch'],
      counts: { matched: 1, missing: 0, tampered: 0, extra: 0 },
    };
    const metaAddress = keys.otherSeller.metaAddress;
    expect.soft(await compare(seller, { kind: 'seller-keystore-v1', metaAddress })).toEqual(mismatch);
    expect.soft(await compare(master, { kind: 'stealth-master-v1', metaAddress })).toEqual(mismatch);
    expect.soft(await compare(historyFile, { kind: 'reconciliation-vault-v1', metaAddress })).toEqual(mismatch);
    expect.soft(await compare(historyFile, { kind: 'reconciliation-vault-v1', chainId: 11155111 }))
      .toEqual({ ...mismatch, blockers: ['chain-mismatch'] });
    expect(await compare(historyFile, { kind: 'reconciliation-vault-v1', chainId: history.scope.chainId }))
      .toMatchObject({ ok: true, status: 'complete', blockers: [] });
    const paymentKeys = new File([stealth.files.single.text], 'ghostpay-stealth-keypair.json');
    for (const [file, kind] of [[publicFile, 'stealth-public-v1'], [paymentKeys, 'stealth-keypair-v1']] as const) {
      expect.soft(await compare(file, { kind, chainId: 84532 }))
        .toEqual({ ...mismatch, blockers: ['chain-mismatch'] });
      expect(await compare(file, { kind, chainId: 11155111 })).toMatchObject({ ok: true, status: 'complete' });
    }
    for (const [file, kind] of [[seller, 'seller-keystore-v1'], [historyFile, 'reconciliation-vault-v1']] as const) {
      expect(await compare(file, { kind })).toMatchObject({ ok: true, status: 'complete', blockers: [] });
    }
    expect(getSessionPublic()).toBeUndefined();
  });

  it('bounds reads and releases each file before reading the next, even if the operation is cancelled', async () => {
    const controller = new AbortController();
    const owned = utf8ToBytes(keys.files.valid.text);
    const first = new File([owned], seller.name);
    const second = new File([stealth.files.master.text], master.name);
    const next = vi.spyOn(second, 'arrayBuffer');
    vi.spyOn(first, 'arrayBuffer').mockImplementation(() => {
      controller.abort();
      return Promise.resolve(owned.buffer);
    });
    await expect(createSavedInventory([first, second], 'standard', passphrase, controller.signal)).rejects.toThrow();
    expect(owned.every((byte) => byte === 0)).toBe(true);
    const oversized = new File(['data'], seller.name);
    Object.defineProperty(oversized, 'size', { value: 20_971_521 });
    const read = vi.spyOn(oversized, 'arrayBuffer');
    await expect(createSavedInventory([oversized], 'standard', passphrase, signal)).rejects.toThrow();
    await expect(createSavedInventory(Array<File>(257).fill(second), 'standard', passphrase, signal)).rejects.toThrow();
    await expect(compareBackupFiles(oversized, [second], passphrase, signal)).rejects.toThrow();
    expect(read).not.toHaveBeenCalled();
    expect(next).not.toHaveBeenCalled();
  });
});

describe('payment journal blocker, structured verification result and failure messages', () => {
  const journalState = (readable: boolean, unresolved: boolean): PaymentJournalProbe => () => Promise.resolve({ readable, unresolved });
  const wallet = async (): Promise<File> =>
    new File([await sealJournal(passphrase, () => Promise.resolve('[[],[]]'))], 'ghostpay-wallet-attempts.txt');
  const sealed = async (files: readonly File[], profile: 'standard' | 'tor-ephemeral' = 'standard'): Promise<File> =>
    new File([await createSavedInventory(files, profile, passphrase, signal, journalState(true, false))], 'ghostpay-backup-inventory.json');

  it('does not count another file as a payment journal just because the inventory authenticates its bytes', async () => {
    const file = new File([stealth.files.public.text], 'ghostpay-wallet-attempts.txt');
    const entry = buildInventoryEntry({
      id: '001', kind: 'payment-journal-v1', filename: file.name, bytes: new Uint8Array(await file.arrayBuffer()),
    });
    const doc = createBackupInventory({ entries: [entry], sessionProfile: 'standard', createdAt: new Date() });
    const inventory = new File([await sealBackupInventory(doc, { passphrase, N: 1 << 14 })], 'ghostpay-backup-inventory.json');
    const check = (selected: File) => compareBackupFiles(inventory, [selected], passphrase, signal, journalState(true, true));
    await expect(check(new File(['changed'], file.name))).resolves.toMatchObject({
      ok: false, status: 'tampered', blockers: ['tampered-artifact', 'missing-payment-journal'],
    });
    await expect(check(file)).rejects.toThrow(/invalid journal backup/i);
  });

  it('reports missing-payment-journal only when unresolved payments exist and no matching journal file is selected', async () => {
    const journal = await wallet();
    const withJournal = await sealed([seller, journal]);
    const withoutJournal = await sealed([seller]);
    const counts = (matched: number, missing = 0) => ({ matched, missing, tampered: 0, extra: 0 });
    // An inventory without a payment journal entry cannot cover unresolved payments.
    await expect(compareBackupFiles(withoutJournal, [seller], passphrase, signal, journalState(true, true))).resolves.toEqual({
      ok: false, status: 'incomplete', blockers: ['missing-payment-journal'], counts: counts(1),
    });
    // Nothing unresolved: the same files match.
    await expect(compareBackupFiles(withoutJournal, [seller], passphrase, signal, journalState(true, false))).resolves.toEqual({
      ok: true, status: 'complete', blockers: [], counts: counts(1),
    });
    // The journal entry is present and its file matches.
    await expect(compareBackupFiles(withJournal, [journal, seller], passphrase, signal, journalState(true, true))).resolves.toEqual({
      ok: true, status: 'complete', blockers: [], counts: counts(2),
    });
    // The journal entry exists but its file was not selected.
    await expect(compareBackupFiles(withJournal, [seller], passphrase, signal, journalState(true, true))).resolves.toEqual({
      ok: false, status: 'incomplete', blockers: ['missing-required-artifact', 'missing-payment-journal'], counts: counts(1, 1),
    });
  }, 120_000);

  it('never treats an unreadable journal as clear and never returns file names, digests or notes', async () => {
    const journal = await wallet();
    const inventory = await sealed([seller, journal]);
    const files = [seller, journal];
    const unreadable = { ok: false, status: 'incomplete', blockers: ['journal-unreadable'], counts: { matched: 2, missing: 0, tampered: 0, extra: 0 } };
    await expect(compareBackupFiles(inventory, files, passphrase, signal, journalState(false, false))).resolves.toEqual(unreadable);
    // A probe that itself fails is the same blocker, not a silent pass.
    await expect(compareBackupFiles(inventory, files, passphrase, signal, () => Promise.reject(new Error('private-journal-detail'))))
      .resolves.toEqual(unreadable);
    const result = await compareBackupFiles(inventory, [...files, historyFile], passphrase, signal, journalState(false, true));
    const text = JSON.stringify(result);
    expect(result.blockers).toEqual(['journal-unreadable', 'extra-file']);
    for (const secret of [seller.name, journal.name, historyFile.name, 'private-journal-detail']) expect(text).not.toContain(secret);
    expect(text).not.toMatch(/[0-9a-f]{64}/);
    expect(Object.keys(result).sort()).toEqual(['blockers', 'counts', 'ok', 'status']);
  }, 120_000);

  it('refuses to seal a temporary-session inventory over unresolved or unreadable attempts without a journal file', async () => {
    const journal = await wallet();
    const refuse = async (files: readonly File[], profile: 'standard' | 'tor-ephemeral', state: PaymentJournalProbe): Promise<unknown> => {
      try {
        await createSavedInventory(files, profile, passphrase, signal, state);
      } catch (error) { return createFailureMessage(error); }
      return undefined;
    };
    const required = { key: 'backupInventory.journalRequired' };
    expect(await refuse([seller], 'tor-ephemeral', journalState(true, true))).toEqual(required);
    expect(await refuse([seller], 'tor-ephemeral', journalState(false, false))).toEqual(required);
    expect(await refuse([seller], 'tor-ephemeral', () => Promise.reject(new Error('detail')))).toEqual(required);
    // Allowed: a journal file is included, nothing is unresolved, or this is not a temporary session.
    expect(await refuse([seller, journal], 'tor-ephemeral', journalState(true, true))).toBeUndefined();
    expect(await refuse([seller], 'tor-ephemeral', journalState(true, false))).toBeUndefined();
    expect(await refuse([seller], 'standard', journalState(true, true))).toBeUndefined();
    expect(createFailureMessage(new Error('disk'))).toEqual({ key: 'backupInventory.createFailed' });
  }, 120_000);

  it('withholds a temporary inventory when a payment appears during sealing', async () => {
    const probe = vi.fn<PaymentJournalProbe>()
      .mockResolvedValueOnce({ readable: true, unresolved: false })
      .mockResolvedValue({ readable: true, unresolved: true });
    const result = await createSavedInventory([seller], 'tor-ephemeral', passphrase, signal, probe)
      .then(() => 'exported', (error: unknown) => createFailureMessage(error).key);
    expect(result).toBe('backupInventory.journalRequired');
  });

  it('names a newer version or an oversized file when the inventory header is refused, and keeps the generic text otherwise', async () => {
    const failure = async (file: File): Promise<unknown> => {
      try {
        await inspectSavedInventory(file, signal);
      } catch (error) { return inspectFailureMessage(error); }
      return undefined;
    };
    const newer = { key: 'error.stealthExport.unsupportedVersion' };
    expect(await failure(new File(['{"format":"ghostpay-backup-inventory-v2"}'], 'a.json'))).toEqual(newer);
    expect(await failure(new File(['{"format":"ghostpay-backup-inventory-v1","version":2}'], 'a.json'))).toEqual(newer);
    const oversized = new File(['{}'], 'a.json');
    Object.defineProperty(oversized, 'size', { value: 262_145 });
    const read = vi.spyOn(oversized, 'arrayBuffer');
    expect(await failure(oversized)).toEqual({ key: 'error.stealthExport.tooLarge' });
    expect(read).not.toHaveBeenCalled();
    const invalid = { key: 'backupInventory.invalidHeader' };
    for (const text of ['not json', '{"format":"other"}', '{"format":"ghostpay-backup-inventory-v1"}']) {
      expect(await failure(new File([text], 'a.json'))).toEqual(invalid);
    }
    expect(await failure(new File([], 'a.json'))).toEqual(invalid);
    expect(inspectFailureMessage(new Error('error.stealthExport.unsupportedVersion'))).toEqual(invalid);
    expect(inspectFailureMessage('error.stealthExport.tooLarge')).toEqual(invalid);
  });
});
