import { verifyReceipt, type SignedReceipt } from '@ghostpay/invoice-schema';
import { describe, expect, it } from 'vitest';
import { seededRng } from './memory.testutil.js';
import {
  MemoryCasStore, emptyDocument, encryptDocument, openVault, paymentOf, receiptFor, storeKey, type Vault,
} from './reconciliation-receipts.testutil.js';

/**
 * Deterministic stress of the seller receipt archive at its 500-receipt capacity: `ATTEMPTS` archive attempts from three
 * tabs with reissues, duplicates and injected write failures, then reloads and chained backup/restore cycles into fresh profiles,
 * and lock/unlock races. Seed: `RECEIPT_STRESS_SEED` (default 0x12f00d).
 */
const SEED = Number(process.env.RECEIPT_STRESS_SEED ?? 0x12f00d);
// Every attempt decrypts and validates (and most re-encrypt) a vault of up to 500 receipts, so 2,000 attempts take
// minutes. The default preloads most receipts through one encrypted import and archives the rest one by one; full
// qualification archives all of them: RECEIPT_STRESS_FULL=1 (2,000 attempts, preload 0).
const FULL = process.env.RECEIPT_STRESS_FULL === '1';
const ATTEMPTS = Number(process.env.RECEIPT_STRESS_ATTEMPTS ?? (FULL ? 2_000 : 120));
const RELOADS = FULL ? 25 : 5;
const RESTORES = FULL ? 10 : 2;
const CAPACITY = 500;
const PRELOAD = FULL ? 0 : 420;

describe('receipt archive stress', () => {
  it(`stays consistent at capacity under ${ATTEMPTS} mixed attempts, reloads and restores (seed ${SEED})`, async () => {
    const random = seededRng(SEED);
    const pick = (n: number): number => (random(4).reduce((a, b) => a * 256 + b, 0) >>> 0) % n;
    const originals = Array.from({ length: CAPACITY + 20 }, (_, i) => receiptFor(i + 1));
    const store = new MemoryCasStore();
    const tabs: Vault[] = await Promise.all([openVault(store), openVault(store), openVault(store)]);
    const expected = new Map<string, SignedReceipt>();
    if (PRELOAD > 0) {
      const preload = originals.slice(0, PRELOAD).map((receipt, i) => ({ receipt, archivedAt: i + 1 }));
      await tabs[0]!.activateImport(await tabs[0]!.previewImport(encryptDocument(emptyDocument({ receipts: preload }))));
      for (const { receipt } of preload) expected.set(paymentOf(receipt), receipt);
    }
    let attempts = 0;
    let capacityRefusals = 0;
    for (let i = PRELOAD; i < originals.length; i++) {
      // Each new payment is followed by random duplicate, reissue and failing attempts on earlier ones.
      const receipt = originals[i]!;
      const failing = pick(10) === 0;
      if (failing) store.failures.push(pick(2) === 0 ? 'quota' : 'abort');
      attempts++;
      const ok = await tabs[pick(3)]!.archiveReceipt(receipt, i + 1).then(() => true, (error: unknown) => {
        if (!failing && /receiptCapacity/.test(String(error))) capacityRefusals++;
        return false;
      });
      store.failures.length = 0;
      if (ok) expected.set(paymentOf(receipt), receipt);
      else if (failing && expected.size < CAPACITY) {
        attempts++;
        await tabs[pick(3)]!.archiveReceipt(receipt, i + 1);
        expected.set(paymentOf(receipt), receipt);
      }
      for (let extra = 0; extra < 3 && attempts < ATTEMPTS; extra++) {
        attempts++;
        const earlier = originals[pick(i + 1)]!;
        const archived = expected.get(paymentOf(earlier))?.signature === earlier.signature;
        if (pick(2) === 0) {
          // An exact duplicate of an archived receipt is idempotent; one never archived (over capacity) stays refused.
          const duplicate = tabs[pick(3)]!.archiveReceipt(earlier, 1);
          if (archived) await expect(duplicate).resolves.toBeUndefined();
          else await expect(duplicate).rejects.toThrow(/receiptCapacity/);
        } else {
          // A reissue (later issue time, same payment) never becomes a second receipt.
          const reissue = receiptFor(Number(BigInt(earlier.txHash) - 0x10000n), earlier.issuedAt + 60);
          await expect(tabs[pick(3)]!.archiveReceipt(reissue, 1)).rejects.toThrow(archived ? /duplicateArchivedReceipt/ : /receiptCapacity/);
        }
      }
    }
    expect(expected.size).toBe(CAPACITY);
    expect(capacityRefusals).toBeGreaterThan(0);
    expect(attempts).toBeGreaterThanOrEqual(Math.min(ATTEMPTS, CAPACITY + 20 - PRELOAD));

    const settled = (await tabs[0]!.readState()).receipts;
    expect(settled).toHaveLength(CAPACITY);
    expect(new Set(settled.map((e) => paymentOf(e.receipt))).size).toBe(CAPACITY);
    expect(settled.every((e) => expected.get(paymentOf(e.receipt))?.signature === e.receipt.signature)).toBe(true);
    expect(settled.every((e) => verifyReceipt(e.receipt))).toBe(true);

    // Reloads observe the identical committed state.
    for (let reload = 0; reload < RELOADS; reload++) expect((await (await openVault(store)).readState()).receipts).toEqual(settled);

    // Backup and restore into fresh profiles, chained: no loss, no growth.
    let backup = store.data.get(storeKey)!;
    for (let cycle = 0; cycle < RESTORES; cycle++) {
      const fresh = new MemoryCasStore();
      const vault = await openVault(fresh);
      await vault.activateImport(await vault.previewImport(backup));
      await vault.activateImport(await vault.previewImport(backup));
      expect((await vault.readState()).receipts).toEqual(settled);
      backup = await vault.exportEncrypted();
    }
    const exported = JSON.parse(await tabs[1]!.exportReceipts()) as unknown[];
    expect(exported).toHaveLength(CAPACITY);
  }, 600_000);

  it('repeated lock races and session switches never commit a stale archive', async () => {
    const random = seededRng(SEED ^ 0xa5a5);
    const store = new MemoryCasStore();
    let session = 0;
    let committed = 0;
    for (let cycle = 0; cycle < 60; cycle++) {
      const mine = session;
      const vault = await openVault(store, { guard: () => { if (session !== mine) throw new Error('stale session'); } });
      const race = random(1)[0]! % 3;
      if (race === 0) store.beforeSwap = () => { vault.lock(); };
      else if (race === 1) store.beforeSwap = () => { session++; };
      const before = store.data.get(storeKey);
      const ok = await vault.archiveReceipt(receiptFor(cycle + 1), cycle + 1).then(() => true, () => false);
      store.beforeSwap = undefined;
      expect(ok).toBe(race === 2);
      if (ok) committed++;
      else expect(store.data.get(storeKey)).toBe(before);
    }
    expect((await (await openVault(store)).readState()).receipts).toHaveLength(committed);
  }, 120_000);
});
