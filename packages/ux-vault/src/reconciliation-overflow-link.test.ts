// Regressions for tombstone overflow cutoff preservation and invalidated backup links during mergeImport.
// Synthetic fixtures only: no real keys, funds, or network access.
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
} from './reconciliation-receipts.testutil.js';

const AT = 1_700_000_000_000;
const STEALTH = `0x${'66'.repeat(20)}`;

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

  it('ignores non-string canonicalHash values with matching toString() in observeInvoicePayments', async () => {
    const paid = makeRecord(31, '500', { recordedAt: AT });
    const store = new MemoryCasStore();
    store.data.set(storeKey, encryptDocument(emptyDocument({ records: [{ ...paid, provenance: 'live-scan' }] })));
    const vault = await openVault(store, { now: () => AT });
    const fakeHash = { toString: () => hex64(0x8888) } as unknown as string;
    await vault.observeInvoicePayments([], undefined, {
      from: 0n,
      through: 600n,
      deep: true,
      canonicalHash: () => Promise.resolve(fakeHash),
    });
    expect((await vault.read())[0]?.evidenceStatus).toBe('verified-at-scan');
  });

  it('reports newer-version envelopes before validating scope fields in previewImport', async () => {
    const store = new MemoryCasStore();
    const vault = await openVault(store, { now: () => AT });
    const futureEnvelope = JSON.stringify({ format: 'ghostpay-reconciliation', version: 2 });
    await expect(vault.previewImport(futureEnvelope)).rejects.toThrow(
      'error.reconciliationVault.thisReconciliationDataWasMadeByANewerGhostPayAndCannot',
    );
  });
});
