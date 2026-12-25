import { describe, expect, it } from 'vitest';
import { MemoryCasStore, VIEWING_KEY_FILL, openVault, receiptFor, storeKey } from './reconciliation-receipts.testutil.js';

/**
 * Import preview lifecycle invariants of the encrypted reconciliation vault (synthetic data only).
 * A preview is a capability bound to the vault handle that made it and to that handle's unlock session. It is spent by
 * one successful activation. A stale, foreign or reused preview must be refused without writing anything.
 */
const NO_CURRENT_PREVIEW = /createACurrentImportPreviewBeforeActivation/;

/** An encrypted backup holding one archived receipt, produced by a separate vault in a separate store. */
async function backupWithReceipt(payment: number): Promise<string> {
  const source = await openVault(new MemoryCasStore());
  await source.archiveReceipt(receiptFor(payment), payment);
  return source.exportEncrypted();
}

/** A local vault with one archived receipt, so a refused import has stored state it could (wrongly) change. */
async function seeded() {
  const store = new MemoryCasStore();
  const vault = await openVault(store);
  await vault.archiveReceipt(receiptFor(1), 1);
  return { store, vault };
}

describe('import preview lifecycle', () => {
  it('re-activating one preview twice is refused the second time (preview is single-use)', async () => {
    const { store, vault } = await seeded();
    const preview = await vault.previewImport(await backupWithReceipt(5));
    await vault.activateImport(preview);
    expect((await vault.readState()).receipts).toHaveLength(2);
    const committed = store.data.get(storeKey);
    const writes = store.writes;
    await expect(vault.activateImport(preview)).rejects.toThrow(NO_CURRENT_PREVIEW);
    expect(store.data.get(storeKey)).toBe(committed);
    expect(store.writes).toBe(writes);
  });

  it('a preview from another handle is refused (previews are per handle)', async () => {
    const { store, vault } = await seeded();
    const other = await openVault(store);
    const preview = await other.previewImport(await backupWithReceipt(9));
    const before = store.data.get(storeKey);
    const writes = store.writes;
    await expect(vault.activateImport(preview)).rejects.toThrow(NO_CURRENT_PREVIEW);
    expect(store.data.get(storeKey)).toBe(before);
    expect(store.writes).toBe(writes);
    expect((await vault.readState()).receipts).toHaveLength(1);
  });

  it('a locked-then-unlocked vault invalidates an earlier preview', async () => {
    const { store, vault } = await seeded();
    const preview = await vault.previewImport(await backupWithReceipt(9));
    vault.lock();
    await vault.unlock(new Uint8Array(32).fill(VIEWING_KEY_FILL));
    const before = store.data.get(storeKey);
    const writes = store.writes;
    await expect(vault.activateImport(preview)).rejects.toThrow(NO_CURRENT_PREVIEW);
    expect(store.data.get(storeKey)).toBe(before);
    expect(store.writes).toBe(writes);
    expect((await vault.readState()).receipts).toHaveLength(1);
    // A fresh preview taken after the unlock still activates: the refusal is about the stale preview, not the vault.
    await vault.activateImport(await vault.previewImport(await backupWithReceipt(9)));
    expect((await vault.readState()).receipts).toHaveLength(2);
  });
});
