import { verifyReceipt } from '@ghostpay/invoice-schema';
import { describe, expect, it } from 'vitest';
import {
  MemoryCasStore, emptyDocument, encryptDocument, foreignSigningKey, malleated, openVault, paymentOf, receiptFor, scope, storeKey,
} from './reconciliation-receipts.testutil.js';

/**
 * Seller receipt archive durability invariants (synthetic data only). Each block names the invariant it executes.
 * The archive is local evidence that a receipt was issued; it never proves or changes payment settlement.
 */
describe('receipt archive: durable commit and reload', () => {
  it('a committed receipt survives a fresh vault instance (reload) and stays ciphertext at rest', async () => {
    const store = new MemoryCasStore();
    const receipt = receiptFor(1);
    await (await openVault(store)).archiveReceipt(receipt, 5);
    const reloaded = await openVault(store);
    expect((await reloaded.readState()).receipts).toEqual([{ receipt, archivedAt: 5 }]);
    const raw = store.data.get(storeKey)!;
    for (const secret of [receipt.signature, receipt.txHash.slice(2), receipt.stealthAddress.slice(2), receipt.invoiceDigest.slice(2)])
      expect(raw).not.toContain(secret);
  });

  it('defaults the archive time to the injected clock', async () => {
    const vault = await openVault(new MemoryCasStore(), { now: () => 42_000 });
    await vault.archiveReceipt(receiptFor(1));
    expect((await vault.readState()).receipts[0]!.archivedAt).toBe(42_000);
  });

  it('a failed write reports failure and leaves no partial record; a retry then commits', async () => {
    const store = new MemoryCasStore();
    const vault = await openVault(store);
    await vault.archiveReceipt(receiptFor(1), 1);
    const before = store.data.get(storeKey);
    for (const failure of ['quota', 'abort'] as const) {
      store.failures.push(failure);
      await expect(vault.archiveReceipt(receiptFor(2), 2)).rejects.toThrow();
      expect(store.data.get(storeKey)).toBe(before);
    }
    await vault.archiveReceipt(receiptFor(2), 2);
    expect((await (await openVault(store)).readState()).receipts.map((r) => r.archivedAt)).toEqual([1, 2]);
  });

  it('a lost commit acknowledgement is safe to retry: no duplicate identity', async () => {
    const store = new MemoryCasStore();
    const vault = await openVault(store);
    store.failures.push('throw-after-commit');
    await expect(vault.archiveReceipt(receiptFor(1), 1)).rejects.toThrow();
    await vault.archiveReceipt(receiptFor(1), 9);
    expect((await vault.readState()).receipts).toEqual([{ receipt: receiptFor(1), archivedAt: 1 }]);
  });

  it('archiving an already archived receipt is idempotent and performs no write', async () => {
    const store = new MemoryCasStore();
    const vault = await openVault(store);
    const receipt = receiptFor(1);
    await vault.archiveReceipt(receipt, 1);
    const writes = store.writes;
    const stored = store.data.get(storeKey);
    // A full origin must not turn a durable receipt into a reported archive failure.
    store.failures.push('quota', 'quota', 'quota', 'quota');
    await expect(vault.archiveReceipt(receipt, 2)).resolves.toBeUndefined();
    expect(store.writes).toBe(writes);
    expect(store.data.get(storeKey)).toBe(stored);
  });
});

describe('receipt archive: one authoritative receipt per payment', () => {
  it('refuses a second, different receipt for an already archived payment and keeps the first', async () => {
    const store = new MemoryCasStore();
    const vault = await openVault(store);
    const first = receiptFor(1, 1_700_000_000);
    const reissued = receiptFor(1, 1_700_000_060);
    const otherInvoice = receiptFor(1, 1_700_000_000, { invoice: 0xfff });
    expect(reissued.signature).not.toBe(first.signature);
    await vault.archiveReceipt(first, 1);
    const stored = store.data.get(storeKey);
    await expect(vault.archiveReceipt(reissued, 2)).rejects.toThrow(/duplicateArchivedReceipt/);
    await expect(vault.archiveReceipt(otherInvoice, 3)).rejects.toThrow(/duplicateArchivedReceipt/);
    expect(store.data.get(storeKey)).toBe(stored);
    expect((await vault.readState()).receipts).toEqual([{ receipt: first, archivedAt: 1 }]);
  });

  it('still archives distinct payments, including another asset in the same transaction', async () => {
    const vault = await openVault(new MemoryCasStore());
    await vault.archiveReceipt(receiptFor(1), 1);
    await vault.archiveReceipt(receiptFor(2), 2);
    await vault.archiveReceipt(receiptFor(1, 1_700_000_000, { asset: `0x${'1'.repeat(40)}` }), 3);
    expect((await vault.readState()).receipts).toHaveLength(3);
  });

  it('rejects a high-s malleated twin of a receipt before any write', async () => {
    const store = new MemoryCasStore();
    const vault = await openVault(store);
    const receipt = receiptFor(1);
    await vault.archiveReceipt(receipt, 1);
    const writes = store.writes;
    await expect(vault.archiveReceipt(malleated(receipt), 2)).rejects.toThrow(/onlyAValidSignedReceiptCanBeArchived/);
    expect(store.writes).toBe(writes);
  });

  it('allows the payment to be archived again only after its receipt was deleted', async () => {
    const vault = await openVault(new MemoryCasStore());
    await vault.archiveReceipt(receiptFor(1, 1_700_000_000), 1);
    await vault.removeReceipt(receiptFor(1, 1_700_000_000).signature);
    await vault.archiveReceipt(receiptFor(1, 1_700_000_060), 2);
    expect((await vault.readState()).receipts.map((r) => r.receipt.issuedAt)).toEqual([1_700_000_060]);
  });

  it('opens a vault written before this rule even if it already holds two receipts for one payment', async () => {
    const store = new MemoryCasStore();
    const legacy = [{ receipt: receiptFor(1, 1_700_000_000), archivedAt: 1 }, { receipt: receiptFor(1, 1_700_000_060), archivedAt: 2 }];
    store.data.set(storeKey, encryptDocument(emptyDocument({ receipts: legacy })));
    const vault = await openVault(store);
    expect((await vault.readState()).receipts).toEqual(legacy);
    // Nothing is silently dropped; the seller decides which copy to delete.
    await vault.archiveReceipt(receiptFor(2), 3);
    expect((await vault.readState()).receipts).toHaveLength(3);
  });
});

describe('receipt archive: cross-tab and session isolation', () => {
  it('checks the original scope shape and reads its fields once', async () => {
    let reads = 0;
    const vaultScope = { ...scope, get chainId() { reads++; return scope.chainId; } };
    await openVault(new MemoryCasStore(), { vaultScope });
    expect(reads).toBe(1);
    Object.setPrototypeOf(vaultScope, {});
    await expect(openVault(new MemoryCasStore(), { vaultScope })).rejects.toThrow(/invalidReconciliationScope/);
    expect(reads).toBe(1);
  });

  it('concurrent tabs archiving different receipts both commit; the same receipt commits once', async () => {
    const store = new MemoryCasStore();
    const [a, b] = await Promise.all([openVault(store), openVault(store)]);
    await Promise.all([a.archiveReceipt(receiptFor(1), 1), b.archiveReceipt(receiptFor(2), 2)]);
    await Promise.all([a.archiveReceipt(receiptFor(3), 3), b.archiveReceipt(receiptFor(3), 4)]);
    const receipts = (await (await openVault(store)).readState()).receipts;
    expect(receipts.map((r) => r.receipt.signature).sort()).toEqual([receiptFor(1), receiptFor(2), receiptFor(3)].map((r) => r.signature).sort());
  });

  it('a tab that loses the race to a conflicting reissue fails instead of storing both', async () => {
    const store = new MemoryCasStore();
    const [a, b] = await Promise.all([openVault(store), openVault(store)]);
    store.beforeSwap = () => b.archiveReceipt(receiptFor(1, 1_700_000_060), 2);
    await expect(a.archiveReceipt(receiptFor(1, 1_700_000_000), 1)).rejects.toThrow(/duplicateArchivedReceipt/);
    expect(store.writes).toBeGreaterThan(store.commits); // the losing compare-and-swap really happened
    expect((await a.readState()).receipts.map((r) => r.receipt.issuedAt)).toEqual([1_700_000_060]);
  });

  it('a session change before the commit writes nothing (stale tab cannot mutate a new session)', async () => {
    const store = new MemoryCasStore();
    let active = true;
    const vault = await openVault(store, { guard: () => { if (!active) throw new Error('stale session'); } });
    store.beforeSwap = () => { active = false; };
    await expect(vault.archiveReceipt(receiptFor(1), 1)).rejects.toThrow(/stale session/);
    expect(store.data.has(storeKey)).toBe(false);
  });

  it('a lock during an archive makes it fail without a write', async () => {
    const store = new MemoryCasStore();
    const vault = await openVault(store);
    store.beforeSwap = () => vault.lock();
    await expect(vault.archiveReceipt(receiptFor(1), 1)).rejects.toThrow();
    expect(store.data.has(storeKey)).toBe(false);
  });

  it('another seller or chain scope cannot read or import the archive', async () => {
    const store = new MemoryCasStore();
    await (await openVault(store)).archiveReceipt(receiptFor(1), 1);
    const backup = store.data.get(storeKey)!;
    const otherSeller = await openVault(new MemoryCasStore(), { vaultScope: { ...scope, sellerKeyId: 'b'.repeat(64) } });
    await expect(otherSeller.previewImport(backup)).rejects.toThrow(/AnotherSellerOrChainScope/);
    const otherChain = await openVault(new MemoryCasStore(), { vaultScope: { ...scope, chainId: 1 } });
    await expect(otherChain.previewImport(backup)).rejects.toThrow(/AnotherSellerOrChainScope/);
    const wrongKey = await openVault(new MemoryCasStore(), { keyFill: 8 });
    await expect(wrongKey.previewImport(backup)).rejects.toThrow(/couldNotDecrypt/);
  });
});

describe('receipt archive: tamper and corruption', () => {
  it('tampered ciphertext is rejected and never overwritten by a later archive', async () => {
    const store = new MemoryCasStore();
    await (await openVault(store)).archiveReceipt(receiptFor(1), 1);
    const raw = JSON.parse(store.data.get(storeKey)!) as { ciphertext: string };
    const flipped = `${raw.ciphertext.slice(0, 10)}${raw.ciphertext[10] === '0' ? '1' : '0'}${raw.ciphertext.slice(11)}`;
    const tampered = JSON.stringify({ ...raw, ciphertext: flipped });
    store.data.set(storeKey, tampered);
    const vault = await openVault(store);
    await expect(vault.readState()).rejects.toThrow(/couldNotDecrypt/);
    await expect(vault.archiveReceipt(receiptFor(2), 2)).rejects.toThrow(/couldNotDecrypt/);
    await expect(vault.clearReceipts()).rejects.toThrow(/couldNotDecrypt/);
    expect(store.data.get(storeKey)).toBe(tampered);
  });

  it('truncated or malformed storage is rejected without replacement', async () => {
    const store = new MemoryCasStore();
    await (await openVault(store)).archiveReceipt(receiptFor(1), 1);
    const raw = store.data.get(storeKey)!;
    for (const corrupt of [raw.slice(0, raw.length - 7), raw.slice(0, 40), '', '{}', 'null']) {
      store.data.set(storeKey, corrupt);
      const vault = await openVault(store);
      await expect(vault.archiveReceipt(receiptFor(2), 2)).rejects.toThrow();
      expect(store.data.get(storeKey)).toBe(corrupt);
    }
  });
});

describe('receipt archive: backup, import and recovery', () => {
  it('round-trips an encrypted backup into a fresh browser profile', async () => {
    const source = await openVault(new MemoryCasStore());
    for (let i = 1; i <= 5; i++) await source.archiveReceipt(receiptFor(i), i);
    const backup = await source.exportEncrypted();
    const fresh = new MemoryCasStore();
    const target = await openVault(fresh);
    const preview = await target.previewImport(backup);
    expect(preview.receiptCount).toBe(5);
    await target.activateImport(preview);
    expect((await (await openVault(fresh)).readState()).receipts).toEqual((await source.readState()).receipts);
  });

  it('repeated and duplicate imports are idempotent', async () => {
    const source = await openVault(new MemoryCasStore());
    await source.archiveReceipt(receiptFor(1), 1);
    const backup = await source.exportEncrypted();
    const target = await openVault(new MemoryCasStore());
    for (let i = 0; i < 3; i++) await target.activateImport(await target.previewImport(backup));
    expect((await target.readState()).receipts).toHaveLength(1);
  });

  it('rejects a backup whose receipt signature does not verify; local data is unchanged', async () => {
    const store = new MemoryCasStore();
    const vault = await openVault(store);
    await vault.archiveReceipt(receiptFor(1), 1);
    const before = store.data.get(storeKey);
    const good = receiptFor(2);
    const forged = { ...good, signature: `${good.signature.slice(0, 127)}${good.signature.endsWith('0') ? '1' : '0'}` };
    expect(verifyReceipt(forged)).toBe(false);
    const altered = { ...good, amountMinorUnits: '999999' };
    for (const receipt of [forged, altered, malleated(receiptFor(1))]) {
      const backup = encryptDocument(emptyDocument({ receipts: [{ receipt, archivedAt: 2 }] }));
      await expect(vault.previewImport(backup)).rejects.toThrow(/invalidArchivedReceipt/);
    }
    expect(store.data.get(storeKey)).toBe(before);
    expect((await vault.readState()).receipts).toHaveLength(1);
  });

  it('a verified backup previews and activates its receipts', async () => {
    const store = new MemoryCasStore();
    const vault = await openVault(store);
    const backup = encryptDocument(emptyDocument({ receipts: [{ receipt: receiptFor(2), archivedAt: 2 }] }));
    const preview = await vault.previewImport(backup);
    await vault.activateImport(preview);
    expect((await vault.readState()).receipts).toHaveLength(1);
  });

  it('an import never replaces a local receipt with a conflicting one for the same payment', async () => {
    const store = new MemoryCasStore();
    const vault = await openVault(store);
    const local = receiptFor(1, 1_700_000_000);
    await vault.archiveReceipt(local, 1);
    const backup = encryptDocument(emptyDocument({
      receipts: [{ receipt: receiptFor(1, 1_700_000_060), archivedAt: 2 }, { receipt: receiptFor(3), archivedAt: 3 }],
    }));
    const preview = await vault.previewImport(backup);
    expect(preview).toMatchObject({ receiptCount: 2, receiptSkippedCount: 1 });
    await vault.activateImport(preview);
    const receipts = (await vault.readState()).receipts;
    expect(receipts).toEqual([{ receipt: local, archivedAt: 1 }, { receipt: receiptFor(3), archivedAt: 3 }]);
    expect(new Set(receipts.map((r) => paymentOf(r.receipt))).size).toBe(receipts.length);
  });

  it('a backup written before one-receipt-per-payment restores whole into a fresh profile', async () => {
    const legacy = [{ receipt: receiptFor(1, 1_700_000_000), archivedAt: 1 }, { receipt: receiptFor(1, 1_700_000_060), archivedAt: 2 }];
    const vault = await openVault(new MemoryCasStore());
    const preview = await vault.previewImport(encryptDocument(emptyDocument({ receipts: legacy })));
    expect(preview).toMatchObject({ receiptCount: 2, receiptSkippedCount: 0 });
    await vault.activateImport(preview);
    expect((await vault.readState()).receipts).toEqual(legacy);
    const again = await vault.previewImport(encryptDocument(emptyDocument({ receipts: legacy })));
    expect(again.receiptSkippedCount).toBe(2);
  });

  it('an interrupted import leaves the previous archive intact and can be retried', async () => {
    const store = new MemoryCasStore();
    const vault = await openVault(store);
    await vault.archiveReceipt(receiptFor(1), 1);
    const before = store.data.get(storeKey);
    const backup = encryptDocument(emptyDocument({ receipts: [{ receipt: receiptFor(2), archivedAt: 2 }] }));
    store.failures.push('abort');
    await expect(vault.activateImport(await vault.previewImport(backup))).rejects.toThrow();
    expect(store.data.get(storeKey)).toBe(before);
    await vault.activateImport(await vault.previewImport(backup));
    expect((await vault.readState()).receipts).toHaveLength(2);
  });

  it('an import that would exceed capacity is refused whole', async () => {
    const store = new MemoryCasStore();
    const vault = await openVault(store);
    await vault.archiveReceipt(receiptFor(0), 1);
    const many = Array.from({ length: 500 }, (_, i) => ({ receipt: receiptFor(i + 1), archivedAt: i + 1 }));
    const backup = encryptDocument(emptyDocument({ receipts: many }));
    const before = store.data.get(storeKey);
    await expect(vault.activateImport(await vault.previewImport(backup))).rejects.toThrow(/WouldExceed/);
    expect(store.data.get(storeKey)).toBe(before);
  });

  it('an imported receipt signed by a foreign key cannot block the seller from archiving that payment', async () => {
    const store = new MemoryCasStore();
    const vault = await openVault(store);
    const foreign = receiptFor(1, 1_700_000_000, { key: foreignSigningKey });
    const seller = receiptFor(1, 1_700_000_000);
    expect(foreign.txHash).toBe(seller.txHash);
    expect(foreign.stealthAddress).toBe(seller.stealthAddress);
    expect(foreign.asset).toBe(seller.asset);
    expect(foreign.signerPublicKey).not.toBe(seller.signerPublicKey);

    const backup = encryptDocument(emptyDocument({ receipts: [{ receipt: foreign, archivedAt: 1 }] }));
    await vault.activateImport(await vault.previewImport(backup));
    await expect(vault.archiveReceipt(seller, 2)).resolves.toBeUndefined();
    expect((await vault.readState()).receipts).toEqual([
      { receipt: foreign, archivedAt: 1 },
      { receipt: seller, archivedAt: 2 },
    ]);
    await expect(vault.archiveReceipt(receiptFor(1, 1_700_000_060), 3)).rejects.toThrow(/duplicateArchivedReceipt/);
  });

  it('plaintext export contains exactly the archived, verifying receipts', async () => {
    const vault = await openVault(new MemoryCasStore());
    await vault.archiveReceipt(receiptFor(1), 1);
    await vault.archiveReceipt(receiptFor(2), 2);
    const exported = JSON.parse(await vault.exportReceipts()) as unknown[];
    expect(exported).toEqual([receiptFor(1), receiptFor(2)]);
    expect(exported.every((r) => verifyReceipt(r))).toBe(true);
  });

  it('snapshots receipt once so a flipping getter cannot archive unverified fields', async () => {
    const vault = await openVault(new MemoryCasStore());
    const valid = receiptFor(1);
    let reads = 0;
    const tricky = { ...valid };
    Object.defineProperty(tricky, 'amountMinorUnits', {
      enumerable: true,
      configurable: true,
      get() {
        return ++reads === 1 ? valid.amountMinorUnits : '999999';
      },
    });
    await vault.archiveReceipt(tricky, 1);
    expect(reads).toBe(1);
    expect((await vault.readState()).receipts).toEqual([{ receipt: valid, archivedAt: 1 }]);
  });
});
