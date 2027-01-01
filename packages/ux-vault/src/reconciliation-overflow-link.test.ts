// Regressions for tombstone overflow cutoff preservation and invalidated backup links during mergeImport.
// Synthetic fixtures only: no real keys, funds, or network access.
import { createDecipheriv, hkdfSync } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import type { ReconciliationRecord, RegisteredInvoice } from './portable.js';
import {
  emptyDocument,
  encryptDocument,
  hex64,
  MemoryCasStore,
  openVault,
  scope,
  storeKey,
  VIEWING_KEY_FILL,
} from './reconciliation-receipts.testutil.js';

const AT = 1_700_000_000_000;
const MAX_TIME_MS = 8_640_000_000_000_000;
const STEALTH = `0x${'66'.repeat(20)}`;

function decryptStored(envelopeText: string): Record<string, unknown> {
  const envelope = JSON.parse(envelopeText) as {
    readonly format: string;
    readonly version: number;
    readonly sellerKeyId: string;
    readonly chainId: number;
    readonly salt: string;
    readonly iv: string;
    readonly ciphertext: string;
  };
  const { ciphertext, ...header } = envelope;
  const key = Buffer.from(
    hkdfSync(
      'sha256',
      Buffer.alloc(32, VIEWING_KEY_FILL),
      Buffer.from(envelope.salt, 'hex'),
      `GhostPay/reconciliation/v1/aes-gcm|${envelope.sellerKeyId}:${String(envelope.chainId)}`,
      32,
    ),
  );
  const sealed = Buffer.from(ciphertext, 'hex');
  const decipher = createDecipheriv('aes-256-gcm', key, Buffer.from(envelope.iv, 'hex'));
  decipher.setAAD(Buffer.from(JSON.stringify(header), 'utf8'));
  decipher.setAuthTag(sealed.subarray(sealed.length - 16));
  const plaintext = Buffer.concat([decipher.update(sealed.subarray(0, sealed.length - 16)), decipher.final()]).toString('utf8');
  return JSON.parse(plaintext) as Record<string, unknown>;
}

const makeInvoice = (n: number): RegisteredInvoice => ({
  version: 1,
  invoiceDigest: hex64(0xc000 + n),
  nonce: n.toString(16).padStart(32, '0'),
  chainId: scope.chainId,
  asset: 'native',
  expectedNetMinorUnits: '100',
  createdAt: 1_000,
  expiresAt: 2_000,
  registeredAt: AT,
});

function makeRecord(n: number, blockNumber: string, overrides: Partial<ReconciliationRecord> = {}): ReconciliationRecord {
  const txHash = hex64(n);
  const blockHash = hex64(0xd000 + n);
  return {
    version: 1,
    ...scope,
    transactionHash: txHash,
    blockNumber,
    blockHash,
    blockTimestamp: '1500',
    logIndex: 0,
    stealthAddress: STEALTH,
    asset: 'native',
    amountMinorUnits: '100',
    viewTagMatched: true,
    recordedAt: AT,
    evidenceStatus: 'verified-at-scan',
    evidenceSource: 'verified-router-scan',
    id: `${scope.sellerKeyId}:${String(scope.chainId)}:${txHash}:${STEALTH}:${blockHash}:0`,
    ...overrides,
  };
}

const dummyTombstone = (i: number): string => {
  const txHash = hex64(0x100000 + i);
  const blockHash = hex64(0x200000 + i);
  return `${scope.sellerKeyId}:${String(scope.chainId)}:${txHash}:${STEALTH}:${blockHash}:0`;
};

const cappedTombstones = (count: number): string[] => Array.from({ length: count }, (_, i) => dummyTombstone(i));

describe('reconciliation-portable tombstone overflow and mergeImport link safety', () => {
  it('widens the cutoff when observeInvoicePayments overflows tombstones so clear + restore cannot resurrect a reorged payment', async () => {
    const paid = makeRecord(1, '500', { recordedAt: AT });
    const store = new MemoryCasStore();
    store.data.set(
      storeKey,
      encryptDocument(
        emptyDocument({
          records: [{ ...paid, provenance: 'live-scan' }],
          tombstones: cappedTombstones(2000),
          invalidatedFrom: '1000',
          invalidatedAt: AT,
          saturated: false,
        }),
      ),
    );
    const vault = await openVault(store, { now: () => AT });
    await vault.observeInvoicePayments([], undefined, {
      from: 0n,
      through: 600n,
      deep: true,
      canonicalHash: () => Promise.resolve(hex64(0x9999)),
    });
    const [afterReorg] = await vault.read();
    expect(afterReorg?.evidenceStatus).toBe('invalidated-after-reorg');
    const exportedAfterReorg = await vault.exportEncrypted();

    // Importing the saturated vault into another vault holding the same record must keep it invalidated.
    const peerStore = new MemoryCasStore();
    peerStore.data.set(storeKey, encryptDocument(emptyDocument({ records: [{ ...paid, provenance: 'live-scan' }] })));
    const peer = await openVault(peerStore, { now: () => AT });
    await peer.activateImport(await peer.previewImport(exportedAfterReorg));
    expect((await peer.read())[0]?.evidenceStatus).toBe('invalidated-after-reorg');

    // Clearing local records and restoring an older backup holding the reorged payment must not resurrect it.
    await vault.clearRecords();
    const olderBackup = encryptDocument(emptyDocument({ records: [{ ...paid, provenance: 'live-scan' }] }));
    await vault.activateImport(await vault.previewImport(olderBackup));
    expect((await vault.read())[0]?.evidenceStatus).toBe('invalidated-after-reorg');
  });

  it('widens the cutoff when mergeImport drops tombstones beyond the cap', async () => {
    const reorged = makeRecord(2, '500', { recordedAt: AT });
    const incomingStore = new MemoryCasStore();
    incomingStore.data.set(
      storeKey,
      encryptDocument(
        emptyDocument({
          records: [{ ...reorged, evidenceStatus: 'invalidated-after-reorg', provenance: 'live-scan' }],
          tombstones: [reorged.id],
          invalidatedFrom: null,
          invalidatedAt: null,
          saturated: false,
        }),
      ),
    );
    const incoming = await openVault(incomingStore, { now: () => AT });
    const incomingBackup = await incoming.exportEncrypted();

    const localStore = new MemoryCasStore();
    localStore.data.set(
      storeKey,
      encryptDocument(
        emptyDocument({
          records: [],
          tombstones: cappedTombstones(2000),
          invalidatedFrom: '1000',
          invalidatedAt: AT,
          saturated: false,
        }),
      ),
    );
    const local = await openVault(localStore, { now: () => AT });
    await local.activateImport(await local.previewImport(incomingBackup));
    await local.clearRecords();

    const staleBackup = encryptDocument(emptyDocument({ records: [{ ...reorged, provenance: 'live-scan' }] }));
    await local.activateImport(await local.previewImport(staleBackup));
    expect((await local.read())[0]?.evidenceStatus).toBe('invalidated-after-reorg');
  });

  it('sets mergeImport overflow cutoff to at least now when uncovered tombstone recordedAt is earlier than now', async () => {
    const olderReorged = makeRecord(90, '500', { recordedAt: AT - 500 });
    const incomingBackup = encryptDocument(
      emptyDocument({
        records: [{ ...olderReorged, evidenceStatus: 'invalidated-after-reorg', provenance: 'live-scan' }],
        tombstones: [olderReorged.id],
        invalidatedFrom: null,
        invalidatedAt: null,
        saturated: false,
      }),
    );
    const localStore = new MemoryCasStore();
    localStore.data.set(
      storeKey,
      encryptDocument(
        emptyDocument({
          records: [],
          tombstones: cappedTombstones(2000),
          invalidatedFrom: '1000',
          invalidatedAt: AT - 1000,
          saturated: false,
        }),
      ),
    );
    const local = await openVault(localStore, { now: () => AT });
    await local.activateImport(await local.previewImport(incomingBackup));
    const storedDoc = decryptStored(localStore.data.get(storeKey)!);
    expect(storedDoc['invalidatedFrom']).toBe('500');
    expect(storedDoc['invalidatedAt']).toBe(AT);

    // An import observed between recordedAt + 1 (AT - 499) and now (AT) must still be invalidated.
    await local.clearRecords();
    const laterObservation = makeRecord(91, '500', { recordedAt: AT - 100 });
    await local.activateImport(
      await local.previewImport(encryptDocument(emptyDocument({ records: [{ ...laterObservation, provenance: 'live-scan' }] }))),
    );
    expect((await local.read())[0]?.evidenceStatus).toBe('invalidated-after-reorg');
  });

  it('does not let an invalidated backup record unlock heldHere and double-link one invoice', async () => {
    const inv = makeInvoice(1);
    const r1 = makeRecord(10, '100');
    const r2 = makeRecord(11, '101');
    const localStore = new MemoryCasStore();
    localStore.data.set(
      storeKey,
      encryptDocument(
        emptyDocument({
          invoices: [inv],
          records: [
            { ...r1, provenance: 'live-scan' },
            { ...r2, provenance: 'live-scan', invoiceDigest: inv.invoiceDigest },
          ],
        }),
      ),
    );
    const local = await openVault(localStore, { now: () => AT });
    const backup = encryptDocument(
      emptyDocument({
        invoices: [inv],
        records: [
          { ...r1, provenance: 'live-scan', invoiceDigest: inv.invoiceDigest },
          { ...r2, provenance: 'live-scan', evidenceStatus: 'invalidated-after-reorg', invoiceDigest: inv.invoiceDigest },
        ],
      }),
    );
    await local.activateImport(await local.previewImport(backup));
    const after = await local.read();
    const linkedActive = after.filter((r) => r.evidenceStatus !== 'invalidated-after-reorg' && r.invoiceDigest === inv.invoiceDigest);
    expect(linkedActive.map((r) => r.id)).toEqual([r2.id]);
  });

  it('widens the cutoff when invalidateFrom overflows tombstones so evicted records with recordedAt >= now cannot resurrect', async () => {
    const staleInDoc = makeRecord(21, '500', { recordedAt: AT });
    const observed = makeRecord(22, '500', { recordedAt: AT + 500 });
    const store = new MemoryCasStore();
    store.data.set(
      storeKey,
      encryptDocument(
        emptyDocument({
          records: [{ ...staleInDoc, provenance: 'live-scan' }],
          tombstones: cappedTombstones(2000),
          invalidatedFrom: '1000',
          invalidatedAt: AT,
          saturated: false,
        }),
      ),
    );
    const vault = await openVault(store, { now: () => AT });
    await expect(
      vault.invalidateFrom(400n, [observed], () => Promise.resolve(hex64(0x9999))),
    ).rejects.toThrow('error.reconciliationVault.reorgInvalidationWasSavedButItsHistoryReachedTheSafety');

    const backup = encryptDocument(emptyDocument({ records: [{ ...observed, provenance: 'live-scan' }] }));
    await vault.activateImport(await vault.previewImport(backup));
    expect((await vault.read()).find((r) => r.id === observed.id)?.evidenceStatus).toBe('invalidated-after-reorg');

    await vault.clearRecords();
    const olderBackup = encryptDocument(emptyDocument({ records: [{ ...staleInDoc, provenance: 'live-scan' }] }));
    await vault.activateImport(await vault.previewImport(olderBackup));
    expect((await vault.read()).find((r) => r.id === staleInDoc.id)?.evidenceStatus).toBe('invalidated-after-reorg');
  });

  it('clamps observeInvoicePayments overflow cutoff to null at MAX_TIME_MS and keeps MAX_TIME_MS at the boundary', async () => {
    const atMax = makeRecord(41, '500', { recordedAt: MAX_TIME_MS });
    const maxStore = new MemoryCasStore();
    maxStore.data.set(
      storeKey,
      encryptDocument(
        emptyDocument({
          records: [{ ...atMax, provenance: 'live-scan' }],
          tombstones: cappedTombstones(2000),
          invalidatedFrom: '1000',
          invalidatedAt: AT,
          saturated: false,
        }),
      ),
    );
    const maxVault = await openVault(maxStore, { now: () => AT });
    await maxVault.observeInvoicePayments([], undefined, {
      from: 0n,
      through: 600n,
      deep: true,
      canonicalHash: () => Promise.resolve(hex64(0x9999)),
    });
    const maxDoc = decryptStored(maxStore.data.get(storeKey)!);
    expect(maxDoc['invalidatedFrom']).toBe('500');
    expect(maxDoc['invalidatedAt']).toBeNull();
    await maxVault.clearRecords();
    await maxVault.activateImport(
      await maxVault.previewImport(encryptDocument(emptyDocument({ records: [{ ...atMax, provenance: 'live-scan' }] }))),
    );
    expect((await maxVault.read())[0]?.evidenceStatus).toBe('invalidated-after-reorg');

    const beforeMax = makeRecord(42, '500', { recordedAt: MAX_TIME_MS - 1 });
    const boundaryStore = new MemoryCasStore();
    boundaryStore.data.set(
      storeKey,
      encryptDocument(
        emptyDocument({
          records: [{ ...beforeMax, provenance: 'live-scan' }],
          tombstones: cappedTombstones(2000),
          invalidatedFrom: '1000',
          invalidatedAt: AT,
          saturated: false,
        }),
      ),
    );
    const boundaryVault = await openVault(boundaryStore, { now: () => AT });
    await boundaryVault.observeInvoicePayments([], undefined, {
      from: 0n,
      through: 600n,
      deep: true,
      canonicalHash: () => Promise.resolve(hex64(0x9999)),
    });
    const boundaryDoc = decryptStored(boundaryStore.data.get(storeKey)!);
    expect(boundaryDoc['invalidatedFrom']).toBe('500');
    expect(boundaryDoc['invalidatedAt']).toBe(MAX_TIME_MS);
    await boundaryVault.clearRecords();
    await boundaryVault.activateImport(
      await boundaryVault.previewImport(encryptDocument(emptyDocument({ records: [{ ...beforeMax, provenance: 'live-scan' }] }))),
    );
    expect((await boundaryVault.read())[0]?.evidenceStatus).toBe('invalidated-after-reorg');
  });

  it('clamps mergeImport overflow cutoff to null at MAX_TIME_MS and keeps MAX_TIME_MS at the boundary', async () => {
    for (const [idSeed, recordedAt, expectedCutoffAt] of [
      [43, MAX_TIME_MS, null],
      [44, MAX_TIME_MS - 1, MAX_TIME_MS],
    ] as const) {
      const reorged = makeRecord(idSeed, '500', { recordedAt });
      const incomingBackup = encryptDocument(
        emptyDocument({
          records: [{ ...reorged, evidenceStatus: 'invalidated-after-reorg', provenance: 'live-scan' }],
          tombstones: [reorged.id],
          invalidatedFrom: null,
          invalidatedAt: null,
          saturated: false,
        }),
      );
      const localStore = new MemoryCasStore();
      localStore.data.set(
        storeKey,
        encryptDocument(
          emptyDocument({
            records: [],
            tombstones: cappedTombstones(2000),
            invalidatedFrom: '1000',
            invalidatedAt: AT,
            saturated: false,
          }),
        ),
      );
      const local = await openVault(localStore, { now: () => AT });
      await local.activateImport(await local.previewImport(incomingBackup));
      const storedDoc = decryptStored(localStore.data.get(storeKey)!);
      expect(storedDoc['invalidatedFrom']).toBe('500');
      expect(storedDoc['invalidatedAt']).toBe(expectedCutoffAt);
      await local.clearRecords();
      await local.activateImport(
        await local.previewImport(encryptDocument(emptyDocument({ records: [{ ...reorged, provenance: 'live-scan' }] }))),
      );
      expect((await local.read())[0]?.evidenceStatus).toBe('invalidated-after-reorg');
    }
  });

  it('clamps invalidateFrom overflow cutoff to null at MAX_TIME_MS and keeps MAX_TIME_MS at the boundary', async () => {
    for (const [seedOffset, recordedAt, expectedCutoffAt] of [
      [45, MAX_TIME_MS, null],
      [47, MAX_TIME_MS - 1, MAX_TIME_MS],
    ] as const) {
      const staleInDoc = makeRecord(seedOffset, '500', { recordedAt: AT });
      const observed = makeRecord(seedOffset + 1, '500', { recordedAt });
      const store = new MemoryCasStore();
      store.data.set(
        storeKey,
        encryptDocument(
          emptyDocument({
            records: [{ ...staleInDoc, provenance: 'live-scan' }],
            tombstones: cappedTombstones(2000),
            invalidatedFrom: '1000',
            invalidatedAt: AT,
            saturated: false,
          }),
        ),
      );
      const vault = await openVault(store, { now: () => AT });
      await expect(
        vault.invalidateFrom(400n, [observed], () => Promise.resolve(hex64(0x9999))),
      ).rejects.toThrow('error.reconciliationVault.reorgInvalidationWasSavedButItsHistoryReachedTheSafety');
      const storedDoc = decryptStored(store.data.get(storeKey)!);
      expect(storedDoc['invalidatedFrom']).toBe('400');
      expect(storedDoc['invalidatedAt']).toBe(expectedCutoffAt);
      await vault.clearRecords();
      await vault.activateImport(
        await vault.previewImport(encryptDocument(emptyDocument({ records: [{ ...observed, provenance: 'live-scan' }] }))),
      );
      expect((await vault.read()).find((r) => r.id === observed.id)?.evidenceStatus).toBe('invalidated-after-reorg');
    }
  });

  it('clamps overflow cutoff to null when now() exceeds MAX_TIME_MS', async () => {
    const paid = makeRecord(49, '500', { recordedAt: AT });
    const observeStore = new MemoryCasStore();
    observeStore.data.set(
      storeKey,
      encryptDocument(
        emptyDocument({
          records: [{ ...paid, provenance: 'live-scan' }],
          tombstones: cappedTombstones(2000),
          invalidatedFrom: '1000',
          invalidatedAt: AT,
          saturated: false,
        }),
      ),
    );
    const observeVault = await openVault(observeStore, { now: () => MAX_TIME_MS + 1 });
    await observeVault.observeInvoicePayments([], undefined, {
      from: 0n,
      through: 600n,
      deep: true,
      canonicalHash: () => Promise.resolve(hex64(0x9999)),
    });
    expect(decryptStored(observeStore.data.get(storeKey)!)['invalidatedAt']).toBeNull();
    await observeVault.clearRecords();
    await observeVault.activateImport(
      await observeVault.previewImport(encryptDocument(emptyDocument({ records: [{ ...paid, provenance: 'live-scan' }] }))),
    );
    expect((await observeVault.read())[0]?.evidenceStatus).toBe('invalidated-after-reorg');

    const staleInDoc = makeRecord(53, '500', { recordedAt: AT });
    const observed = makeRecord(54, '500', { recordedAt: AT + 500 });
    const invStore = new MemoryCasStore();
    invStore.data.set(
      storeKey,
      encryptDocument(
        emptyDocument({
          records: [{ ...staleInDoc, provenance: 'live-scan' }],
          tombstones: cappedTombstones(2000),
          invalidatedFrom: '1000',
          invalidatedAt: AT,
          saturated: false,
        }),
      ),
    );
    const invVault = await openVault(invStore, { now: () => MAX_TIME_MS + 1 });
    await expect(
      invVault.invalidateFrom(400n, [observed], () => Promise.resolve(hex64(0x9999))),
    ).rejects.toThrow('error.reconciliationVault.reorgInvalidationWasSavedButItsHistoryReachedTheSafety');
    expect(decryptStored(invStore.data.get(storeKey)!)['invalidatedAt']).toBeNull();
    await invVault.clearRecords();
    await invVault.activateImport(
      await invVault.previewImport(encryptDocument(emptyDocument({ records: [{ ...observed, provenance: 'live-scan' }] }))),
    );
    expect((await invVault.read()).find((r) => r.id === observed.id)?.evidenceStatus).toBe('invalidated-after-reorg');
  });

  it.each([
    [0, 1],
    [1, 0],
  ] as const)('ignores conflicting imported lateAcceptedAt decisions for the same invoice regardless of order (%i, %i)', async (first, second) => {
    const inv = makeInvoice(50);
    const r1 = makeRecord(51, '100', { blockTimestamp: '2500' });
    const r2 = makeRecord(52, '101', { blockTimestamp: '2600' });
    const localStore = new MemoryCasStore();
    localStore.data.set(
      storeKey,
      encryptDocument(
        emptyDocument({
          invoices: [inv],
          records: [
            { ...r1, provenance: 'live-scan' },
            { ...r2, provenance: 'live-scan' },
          ],
        }),
      ),
    );
    const local = await openVault(localStore, { now: () => AT });
    const importedPair = [
      { ...r1, provenance: 'live-scan', invoiceDigest: inv.invoiceDigest, lateAcceptedAt: AT - 10 },
      { ...r2, provenance: 'live-scan', invoiceDigest: inv.invoiceDigest, lateAcceptedAt: AT - 5 },
    ] as const;
    const backup = encryptDocument(
      emptyDocument({
        invoices: [inv],
        records: [importedPair[first], importedPair[second]],
      }),
    );
    await local.activateImport(await local.previewImport(backup));
    const after = await local.read();
    expect(after.every((r) => r.invoiceDigest === undefined && r.lateAcceptedAt === undefined)).toBe(true);
  });

  it.each([
    [0, 1],
    [1, 0],
  ] as const)('withholds conflicting lateAcceptedAt decisions when restoring into an empty vault (%i, %i)', async (first, second) => {
    const inv = makeInvoice(60);
    const r1 = makeRecord(61, '100', { blockTimestamp: '2500' });
    const r2 = makeRecord(62, '101', { blockTimestamp: '2600' });
    const pair = [
      { ...r1, provenance: 'live-scan', invoiceDigest: inv.invoiceDigest, lateAcceptedAt: AT - 10 },
      { ...r2, provenance: 'live-scan', invoiceDigest: inv.invoiceDigest, lateAcceptedAt: AT - 5 },
    ] as const;
    const backup = encryptDocument(emptyDocument({ invoices: [inv], records: [pair[first], pair[second]] }));
    const vault = await openVault(new MemoryCasStore(), { now: () => AT });
    const preview = await vault.previewImport(backup);
    expect(preview.withheldLateDecisionCount).toBe(2);
    await vault.activateImport(preview);
    expect((await vault.read()).every((r) => r.lateAcceptedAt === undefined)).toBe(true);

    const live = [
      { ...r1, evidenceStatus: 'verified-at-scan' as const, evidenceSource: 'verified-router-scan' as const },
      { ...r2, evidenceStatus: 'verified-at-scan' as const, evidenceSource: 'verified-router-scan' as const },
    ] as const;
    await vault.observeInvoicePayments([live[first], live[second]]);
    expect((await vault.read()).every((r) => r.lateAcceptedAt === undefined)).toBe(true);
  });

  it('withholds a conflicting lateAcceptedAt decision on an unlinked backup record when local already decided', async () => {
    const inv = makeInvoice(70);
    const r1 = makeRecord(71, '100', { blockTimestamp: '2500' });
    const r2 = makeRecord(72, '101', { blockTimestamp: '2600' });
    const store = new MemoryCasStore();
    store.data.set(
      storeKey,
      encryptDocument(
        emptyDocument({
          invoices: [inv],
          records: [{ ...r1, provenance: 'live-scan', invoiceDigest: inv.invoiceDigest, lateAcceptedAt: AT - 20 }],
        }),
      ),
    );
    const vault = await openVault(store, { now: () => AT });
    const backup = encryptDocument(
      emptyDocument({
        invoices: [inv],
        records: [{ ...r2, provenance: 'live-scan', invoiceDigest: inv.invoiceDigest, lateAcceptedAt: AT - 10 }],
      }),
    );
    const preview = await vault.previewImport(backup);
    expect(preview.withheldLateDecisionCount).toBe(1);
    await vault.activateImport(preview);
    const after = await vault.read();
    expect(after.find((r) => r.id === r1.id)?.lateAcceptedAt).toBe(AT - 20);
    expect(after.find((r) => r.id === r2.id)?.lateAcceptedAt).toBeUndefined();
  });

  it.each([
    [0, 1],
    [1, 0],
  ] as const)('does not promote conflicting imported-history lateAcceptedAt decisions during scan (%i, %i)', async (first, second) => {
    const inv = makeInvoice(80);
    const r1 = makeRecord(81, '100', { blockTimestamp: '2500' });
    const r2 = makeRecord(82, '101', { blockTimestamp: '2600' });
    const pair = [
      { ...r1, provenance: 'imported-history', invoiceDigest: inv.invoiceDigest, lateAcceptedAt: AT - 10 },
      { ...r2, provenance: 'imported-history', invoiceDigest: inv.invoiceDigest, lateAcceptedAt: AT - 5 },
    ] as const;
    const store = new MemoryCasStore();
    store.data.set(storeKey, encryptDocument(emptyDocument({ invoices: [inv], records: [pair[first], pair[second]] })));
    const vault = await openVault(store, { now: () => AT });
    const live = [
      { ...r1, evidenceStatus: 'verified-at-scan' as const, evidenceSource: 'verified-router-scan' as const },
      { ...r2, evidenceStatus: 'verified-at-scan' as const, evidenceSource: 'verified-router-scan' as const },
    ] as const;
    await vault.observeInvoicePayments([live[first], live[second]]);
    expect((await vault.read()).every((r) => r.lateAcceptedAt === undefined)).toBe(true);
  });
});
