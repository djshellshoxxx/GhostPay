import { createHash } from 'node:crypto';
import { hexToBytes, utf8ToBytes } from '@noble/hashes/utils.js';
import { openBackupInventory } from '@ghostpay/ux-vault/portable';
import { describe, expect, it, vi } from 'vitest';
import keys from '../../../../test-vectors/seller-keystore-v1.json';
import stealth from '../../../../test-vectors/stealth-export.json';
import tags from '../../../../test-vectors/tags.json';
import history from '../../../../test-vectors/reconciliation.json';
import { decryptBackupInventory, verifyBackupInventory } from '../../../../tools/offline-recovery/crypto-core';
import { compareBackupFiles, createSavedInventory } from './backupInventory';
import { sealJournal } from './attemptJournalPortable';
import { MAX_KEYSTORE_BYTES } from './keystore';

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
    await expect(compareBackupFiles(inventory, [...files].reverse(), passphrase, signal)).resolves.toBe(true);
    await expect(compareBackupFiles(inventory, files.slice(1), passphrase, signal)).resolves.toBe(false);
    await expect(compareBackupFiles(inventory, [other, ...files.slice(1)], passphrase, signal)).resolves.toBe(false);
    await expect(compareBackupFiles(inventory, [...files, historyFile], passphrase, signal)).resolves.toBe(false);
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
