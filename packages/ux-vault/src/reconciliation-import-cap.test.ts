import { describe, expect, it } from 'vitest';
import { PortableVaultError, type ReconciliationRecord } from './portable.js';
import {
  MemoryCasStore, api, emptyDocument, encryptDocument, openVault, scope, storeKey, receiptFor,
} from './reconciliation-receipts.testutil.js';

/**
 * BL-03: an import is refused, in the preview and at activation, when the merged vault would hold more observations
 * than the record limit, with its own error. The count comes from the merge activation applies (observations the vault
 * already holds do not count twice), the refusal happens before any write, and the stored ciphertext stays as it was.
 * Synthetic data only. The seeded cases use a fixed seed.
 */

const LIMIT = api.MAX_RECONCILIATION_RECORDS;
const KEY = 'error.reconciliationVault.thisBackupWouldExceedTheReconciliationRecordLimit';
const RECEIPT_OR_INVOICE_KEY = 'error.reconciliationVault.thisBackupWouldExceedTheInvoiceRegistrationOrReceiptArchive';
const GENERIC_KEY = 'error.reconciliationVault.invalidReconciliationDocumentOrRecordLimit';
const T0 = 1_700_000_000_000;
/** Observations another tab records, none of them in any backup below. */
const OTHER_TAB = 10_000;

type DocumentRecord = ReconciliationRecord & { readonly provenance: 'live-scan' | 'imported-history' };

/** The nth distinct synthetic observation of the test scope. */
function observation(n: number, provenance: DocumentRecord['provenance'] = 'live-scan', evidenceStatus: ReconciliationRecord['evidenceStatus'] = 'verified-at-scan'): DocumentRecord {
  const tx = `0x${(n + 1).toString(16).padStart(64, '0')}`;
  const blockHash = `0x${(n + 0x10_0000).toString(16).padStart(64, '0')}`;
  const stealthAddress = `0x${(0x66 + n).toString(16).padStart(40, '0')}`;
  return {
    version: 1,
    ...scope,
    transactionHash: tx,
    blockNumber: String(100 + n),
    blockHash,
    blockTimestamp: '1500',
    logIndex: 0,
    stealthAddress,
    asset: 'native',
    amountMinorUnits: '100',
    viewTagMatched: true,
    recordedAt: T0,
    evidenceStatus,
    evidenceSource: 'verified-router-scan',
    id: `${scope.sellerKeyId}:${scope.chainId}:${tx}:${stealthAddress}:${blockHash}:0`,
    provenance,
  };
}

/** Observations `from` to `to - 1`. */
function range(from: number, to: number, provenance: DocumentRecord['provenance'] = 'live-scan'): DocumentRecord[] {
  return Array.from({ length: to - from }, (_, i) => observation(from + i, provenance));
}

function backupOf(records: readonly DocumentRecord[], overrides: Record<string, unknown> = {}): string {
  return encryptDocument(emptyDocument({ records, ...overrides }));
}

/** A store already holding a vault of the given observations, as another tab or an earlier session left it. */
async function vaultHolding(records: readonly DocumentRecord[]) {
  const store = new MemoryCasStore();
  store.data.set(storeKey, backupOf(records));
  const vault = await openVault(store);
  return { store, vault };
}

async function keyOf(promise: Promise<unknown>): Promise<unknown> {
  const error: unknown = await promise.then(
    () => undefined,
    (cause: unknown) => cause,
  );
  expect(error).toBeInstanceOf(PortableVaultError);
  return (error as PortableVaultError).translation;
}

describe('the preview reports what activation would leave', () => {
  it('counts the merged observations, not the backup, and flags a merge over the limit', async () => {
    const { store, vault } = await vaultHolding(range(0, 1500));
    const before = store.data.get(storeKey);
    const preview = await vault.previewImport(backupOf(range(1500, 2100)));
    expect(preview).toMatchObject({ recordCount: 600, mergedRecordCount: 2100, recordLimit: LIMIT, overRecordLimit: true });
    expect(store.data.get(storeKey)).toBe(before);
    expect(store.writes).toBe(0);
  });

  it('does not flag a merge that fits, and counts it', async () => {
    const { vault } = await vaultHolding(range(0, 1500));
    const preview = await vault.previewImport(backupOf(range(1500, 1900)));
    expect(preview).toMatchObject({ recordCount: 400, mergedRecordCount: 1900, recordLimit: LIMIT, overRecordLimit: false });
  });

  it('allows exactly the limit and refuses one more', async () => {
    const { vault } = await vaultHolding(range(0, 1500));
    expect(await vault.previewImport(backupOf(range(1500, LIMIT)))).toMatchObject({ mergedRecordCount: LIMIT, overRecordLimit: false });
    expect(await vault.previewImport(backupOf(range(1500, LIMIT + 1)))).toMatchObject({ mergedRecordCount: LIMIT + 1, overRecordLimit: true });
  });

  it('preflights the serialized observation byte limit at the allowed count and preserves count refusal precedence', async () => {
    const rows = range(0, LIMIT + 1).map((r): DocumentRecord => ({
      ...r, asset: `0x${'11'.repeat(20)}`, blockNumber: '10000000', blockTimestamp: '1800000000',
      amountMinorUnits: '1000000000000000000', invoiceDigest: r.transactionHash, logIndex: 1000,
      recordedAt: 1_800_000_000_000, lateAcceptedAt: 1_800_000_000_000,
      id: `${scope.sellerKeyId}:${scope.chainId}:${r.transactionHash}:${r.stealthAddress}:${r.blockHash}:1000`,
    }));
    const exportLedger = (records: DocumentRecord[]) => api.exportReconciliationLedger(
      records.map(({ provenance, ...record }) => { void provenance; return record; }),
    );
    const left = rows.slice(0, 1000);
    const right = rows.slice(1000, LIMIT);
    const byteError = 'error.reconciliationLedger.theLocalReconciliationLedgerReachedItsStorageLimit';
    expect(() => exportLedger(left)).not.toThrow();
    expect(() => exportLedger(right)).not.toThrow();
    expect(() => exportLedger([...left, ...right])).toThrow(byteError);
    const { store, vault } = await vaultHolding(left);
    const before = store.data.get(storeKey);
    const preview = await vault.previewImport(backupOf(right));
    expect(preview).toMatchObject({ mergedRecordCount: LIMIT, overRecordLimit: false, overArchiveLimit: true, archiveByteError: byteError });
    await expect(vault.activateImport(preview)).rejects.toMatchObject({ translation: { key: byteError } });
    const tooMany = await vault.previewImport(backupOf(rows.slice(1000)));
    expect(tooMany.overRecordLimit).toBe(true);
    expect(tooMany.overArchiveLimit).toBeUndefined();
    await expect(vault.activateImport(tooMany)).rejects.toMatchObject({ translation: { key: KEY } });
    expect(store.data.get(storeKey)).toBe(before);
    expect(store.writes).toBe(0);
  });

  it('checks the encrypted envelope including header, tag and hex at the wire byte limit', async () => {
    // Valid scoped tombstones at the 400-character cap. UTF-8 and JSON escaping
    // leave the plaintext below 4 MB but the complete envelope one byte over.
    const tombstones = Array.from({ length: LIMIT }, (_, i) =>
      `${scope.sellerKeyId}:${scope.chainId}:${String(i).padStart(4, '0')}${'\u0000'.repeat(319)}aaaaé${i < 280 ? 'a' : 'é'}`);
    expect(backupOf([], { tombstones }).length).toBe(api.MAX_VAULT_BYTES + 1);
    const store = new MemoryCasStore();
    const before = backupOf([], { tombstones: tombstones.slice(0, 1000) });
    store.data.set(storeKey, before);
    const vault = await openVault(store);
    const right = tombstones.slice(1000);
    const preview = await vault.previewImport(backupOf([], { tombstones: right }));
    const byteError = 'error.reconciliationVault.encryptedReconciliationDataExceedsItsSafetyLimit';
    expect(preview).toMatchObject({ overArchiveLimit: true, archiveByteError: byteError, overRecordLimit: false });
    await expect(vault.activateImport(preview)).rejects.toMatchObject({ translation: { key: byteError } });
    expect(store.data.get(storeKey)).toBe(before);
    expect(store.writes).toBe(0);
    // One fewer plaintext byte removes two ciphertext hex digits.
    right[0] = right[0]!.slice(0, -1) + 'a';
    const fits = await vault.previewImport(backupOf([], { tombstones: right }));
    expect(fits.overArchiveLimit).toBeUndefined();
    await vault.activateImport(fits);
    expect(store.data.get(storeKey)?.length).toBe(api.MAX_VAULT_BYTES - 1);
  });

  it('does not count a backup observation the vault already holds twice', async () => {
    const { vault } = await vaultHolding(range(0, 1500));
    // 600 in the backup, 200 of them already local: 1500 + 400 distinct.
    const preview = await vault.previewImport(backupOf([...range(1300, 1500), ...range(1500, 1900)]));
    expect(preview).toMatchObject({ recordCount: 600, mergedRecordCount: 1900, overRecordLimit: false });
  });

  it('counts a backup observation already marked invalid, because activation keeps it', async () => {
    const { vault } = await vaultHolding(range(0, 1500));
    const invalid = range(1500, 2100).map((r) => ({ ...r, evidenceStatus: 'invalidated-after-reorg' as const }));
    expect(await vault.previewImport(backupOf(invalid))).toMatchObject({ mergedRecordCount: 2100, overRecordLimit: true });
  });

  it('counts a backup observation whose id the backup itself lists as a tombstone, because activation keeps it as invalid', async () => {
    const { vault } = await vaultHolding(range(0, 1500));
    const incoming = range(1500, 2100);
    const preview = await vault.previewImport(backupOf(incoming, { tombstones: incoming.map((r) => r.id) }));
    expect(preview).toMatchObject({ mergedRecordCount: 2100, overRecordLimit: true });
  });

  it('flags an empty vault only when the backup alone is over the limit, which the backup validation already refuses', async () => {
    const vault = await openVault(new MemoryCasStore());
    expect(await vault.previewImport(backupOf(range(0, LIMIT)))).toMatchObject({ mergedRecordCount: LIMIT, overRecordLimit: false });
    await expect(vault.previewImport(backupOf(range(0, LIMIT + 1)))).rejects.toMatchObject({ translation: { key: GENERIC_KEY } });
  });
});

describe('activation refuses an over-limit merge before any write', () => {
  it('refuses with the specific error, writes nothing and leaves the stored ciphertext byte for byte', async () => {
    const { store, vault } = await vaultHolding(range(0, 1500));
    const before = store.data.get(storeKey)!;
    const preview = await vault.previewImport(backupOf(range(1500, 2100)));
    const translation = await keyOf(vault.activateImport(preview));
    expect(translation).toEqual({ key: KEY, values: { count: '2100', limit: String(LIMIT) } });
    expect(store.data.get(storeKey)).toBe(before);
    expect(store.writes).toBe(0);
    expect(store.commits).toBe(0);
    // The vault is still readable and unchanged.
    expect((await vault.readState()).records).toHaveLength(1500);
  });

  it('is not the generic limit error a good preview used to be followed by', async () => {
    const { vault } = await vaultHolding(range(0, 1500));
    const preview = await vault.previewImport(backupOf(range(1500, 2100)));
    const translation = (await keyOf(vault.activateImport(preview))) as { key: string };
    expect(translation.key).not.toBe(GENERIC_KEY);
  });

  it('can be retried with a fresh preview once observations are deleted', async () => {
    const { store, vault } = await vaultHolding(range(0, 1500));
    const backup = backupOf(range(1500, 2100));
    await keyOf(vault.activateImport(await vault.previewImport(backup)));
    await vault.clearRecords();
    const again = await vault.previewImport(backup);
    expect(again).toMatchObject({ mergedRecordCount: 600, overRecordLimit: false });
    await vault.activateImport(again);
    expect((await vault.readState()).records).toHaveLength(600);
    expect(store.commits).toBe(2);
  });

  it('activates a merge that exactly fills the vault, and then refuses one more', async () => {
    const { vault } = await vaultHolding(range(0, 1500));
    await vault.activateImport(await vault.previewImport(backupOf(range(1500, LIMIT))));
    const state = await vault.readState();
    expect(state.records).toHaveLength(LIMIT);
    expect(state.records.filter((r) => r.provenance === 'imported-history')).toHaveLength(LIMIT - 1500);
    const more = await vault.previewImport(backupOf(range(LIMIT, LIMIT + 1)));
    expect(more).toMatchObject({ mergedRecordCount: LIMIT + 1, overRecordLimit: true });
    await expect(vault.activateImport(more)).rejects.toMatchObject({ translation: { key: KEY } });
    expect((await vault.readState()).records).toHaveLength(LIMIT);
  });

  it('refuses a preview that fitted when the vault grew in another tab before activation', async () => {
    const { store, vault } = await vaultHolding(range(0, 1500));
    const preview = await vault.previewImport(backupOf(range(1500, 1900)));
    expect(preview.overRecordLimit).toBe(false);
    // Another tab commits 300 other observations after the preview: 1800 held, 400 more to add.
    const grown = backupOf([...range(0, 1500), ...range(OTHER_TAB, OTHER_TAB + 300)]);
    store.data.set(storeKey, grown);
    const translation = await keyOf(vault.activateImport(preview));
    expect(translation).toEqual({ key: KEY, values: { count: '2200', limit: String(LIMIT) } });
    expect(store.data.get(storeKey)).toBe(grown);
    expect(store.writes).toBe(0);
  });

  it('checks again on the retry after a concurrent writer wins the swap', async () => {
    const { store, vault } = await vaultHolding(range(0, 1500));
    const preview = await vault.previewImport(backupOf(range(1500, 1900)));
    const grown = backupOf([...range(0, 1500), ...range(OTHER_TAB, OTHER_TAB + 300)]);
    // The first attempt fits (1900) and reaches the swap; another tab commits just before it.
    store.beforeSwap = () => { store.data.set(storeKey, grown); };
    await expect(vault.activateImport(preview)).rejects.toMatchObject({ translation: { key: KEY } });
    expect(store.data.get(storeKey)).toBe(grown);
    expect(store.writes).toBe(1);
    expect(store.commits).toBe(0);
  });

  it('counts backup observations already marked invalid at activation too, and refuses with the specific error', async () => {
    const { store, vault } = await vaultHolding(range(0, 1500));
    const before = store.data.get(storeKey);
    const invalid = range(1500, 2100).map((r) => ({ ...r, evidenceStatus: 'invalidated-after-reorg' as const }));
    const preview = await vault.previewImport(backupOf(invalid));
    expect(preview).toMatchObject({ mergedRecordCount: 2100, overRecordLimit: true });
    expect(await keyOf(vault.activateImport(preview))).toEqual({ key: KEY, values: { count: '2100', limit: String(LIMIT) } });
    expect(store.data.get(storeKey)).toBe(before);
    expect(store.writes).toBe(0);
    expect(store.commits).toBe(0);
  });

  it('counts backup observations its own tombstones invalidate at activation too, and refuses with the specific error', async () => {
    const { store, vault } = await vaultHolding(range(0, 1500));
    const before = store.data.get(storeKey);
    const incoming = range(1500, 2100);
    const preview = await vault.previewImport(backupOf(incoming, { tombstones: incoming.map((r) => r.id) }));
    expect(preview).toMatchObject({ mergedRecordCount: 2100, overRecordLimit: true });
    expect(await keyOf(vault.activateImport(preview))).toEqual({ key: KEY, values: { count: '2100', limit: String(LIMIT) } });
    expect(store.data.get(storeKey)).toBe(before);
    expect(store.writes).toBe(0);
    expect(store.commits).toBe(0);
  });

  it('counts observations the local vault holds as invalid, so a vault full of them still refuses at activation', async () => {
    const localInvalid = range(0, 1200).map((r) => ({ ...r, evidenceStatus: 'invalidated-after-reorg' as const }));
    const { store, vault } = await vaultHolding([...localInvalid, ...range(1200, 1500)]);
    const before = store.data.get(storeKey);
    const preview = await vault.previewImport(backupOf(range(1500, 2100)));
    expect(preview).toMatchObject({ mergedRecordCount: 2100, overRecordLimit: true });
    expect(await keyOf(vault.activateImport(preview))).toEqual({ key: KEY, values: { count: '2100', limit: String(LIMIT) } });
    expect(store.data.get(storeKey)).toBe(before);
    expect(store.writes).toBe(0);
  });

  it('counts a tombstoned local observation once even when the backup lists it again, at activation', async () => {
    const local = range(0, 1500);
    const { store, vault } = await vaultHolding(local);
    const before = store.data.get(storeKey);
    // 300 of the backup's observations are local ones the backup tombstones: they stay held (as invalid) and count once.
    const shared = local.slice(1200);
    const preview = await vault.previewImport(backupOf([...shared, ...range(1500, 1700)], { tombstones: shared.map((r) => r.id) }));
    expect(preview).toMatchObject({ mergedRecordCount: 1700, overRecordLimit: false });
    await vault.activateImport(preview);
    const state = await vault.readState();
    expect(state.records).toHaveLength(1700);
    expect(state.records.filter((r) => r.evidenceStatus === 'invalidated-after-reorg')).toHaveLength(300);
    expect(store.data.get(storeKey)).not.toBe(before);
  });

  it('checks merged invoice capacity after duplicate suppression and preserves a full archive', async () => {
    const invoice = (n: number) => ({
      version: 1, invoiceDigest: `0x${n.toString(16).padStart(64, '0')}`, nonce: n.toString(16).padStart(32, '0'),
      chainId: scope.chainId, asset: 'native', expectedNetMinorUnits: '100', createdAt: 1_000, expiresAt: 2_000, registeredAt: T0,
    });
    const store = new MemoryCasStore();
    const full = backupOf([], { invoices: Array.from({ length: api.MAX_REGISTERED_INVOICES }, (_, i) => invoice(i)) });
    store.data.set(storeKey, full);
    const vault = await openVault(store);
    const duplicate = await vault.previewImport(backupOf([], { invoices: [invoice(0)] }));
    expect(duplicate).not.toHaveProperty('overArchiveLimit');
    const extra = await vault.previewImport(backupOf([], { invoices: [invoice(api.MAX_REGISTERED_INVOICES)] }));
    expect(extra).toMatchObject({ overArchiveLimit: true, overRecordLimit: false });
    await expect(vault.activateImport(extra)).rejects.toMatchObject({ translation: { key: RECEIPT_OR_INVOICE_KEY } });
    expect(store.data.get(storeKey)).toBe(full);
    expect(store.writes).toBe(0);
  });

  it('keeps refusing an invoice or receipt overflow with its own error, ahead of the record limit', async () => {
    const store = new MemoryCasStore();
    store.data.set(storeKey, encryptDocument(emptyDocument({
      records: range(0, 1500),
      receipts: [{ receipt: receiptFor(0), archivedAt: 1 }],
    })));
    const vault = await openVault(store);
    const many = Array.from({ length: 500 }, (_, i) => ({ receipt: receiptFor(i + 1), archivedAt: i + 1 }));
    // Over both limits: the observations would be 2100 and the receipts 501.
    const preview = await vault.previewImport(backupOf(range(1500, 2100), { receipts: many }));
    expect(preview).toMatchObject({ mergedRecordCount: 2100, overRecordLimit: true, overArchiveLimit: true });
    const before = store.data.get(storeKey);
    await expect(vault.activateImport(preview)).rejects.toMatchObject({ translation: { key: RECEIPT_OR_INVOICE_KEY } });
    expect(store.data.get(storeKey)).toBe(before);
    expect(store.writes).toBe(0);
  });

  it('still activates a within-limit import that carries receipts', async () => {
    const { vault } = await vaultHolding(range(0, 100));
    const backup = backupOf(range(100, 200), { receipts: [{ receipt: receiptFor(1), archivedAt: 1 }] });
    await vault.activateImport(await vault.previewImport(backup));
    const state = await vault.readState();
    expect(state.records).toHaveLength(200);
    expect(state.receipts).toHaveLength(1);
  });

  it('refuses a preview object a caller made up, as before', async () => {
    const { vault } = await vaultHolding(range(0, 10));
    const forged = Object.freeze({
      readOnly: false, recordCount: 1, invalidatedCount: 0, invoiceCount: 0, receiptCount: 0,
      mergedRecordCount: 11, recordLimit: LIMIT, overRecordLimit: false,
    });
    await expect(vault.activateImport(forged)).rejects.toMatchObject({
      translation: { key: 'error.reconciliationVault.createACurrentImportPreviewBeforeActivation' },
    });
  });
});

/** Small deterministic generator, so a failing case can be rebuilt from its seed. */
function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
  };
}

describe('the preview and activation agree around the limit (seeded)', () => {
  const SEED = 0x0b103;
  const CASES = 10;

  it(`${CASES} merges within 15 of the limit, with invalid and tombstoned records mixed in: the preview flag, the count and the activation outcome match`, async () => {
    const random = mulberry32(SEED);
    // A second stream decides which records are invalid or tombstoned, so the sizes above stay what they were.
    const marks = mulberry32(SEED ^ 0x5eed);
    const between = (low: number, high: number): number => low + Math.floor(random() * (high - low + 1));
    const some = (count: number): number => Math.floor(marks() * (count + 1));
    const invalidate = (records: readonly DocumentRecord[], count: number): DocumentRecord[] =>
      records.map((r, i) => (i < count ? { ...r, evidenceStatus: 'invalidated-after-reorg' as const } : r));
    const seen = { over: 0, fitting: 0, overlapping: 0, overWithInvalid: 0, overWithTombstones: 0, localInvalid: 0 };
    for (let index = 0; index < CASES; index++) {
      const local = between(900, LIMIT);
      const merged = Math.max(local, between(LIMIT - 15, LIMIT + 15));
      const added = merged - local;
      const overlap = between(0, Math.min(local, LIMIT - added));
      const addedRecords = range(local, local + added);
      const invalidAdded = some(added);
      const tombstonedAdded = Math.min(some(added), 50);
      const incoming = [
        ...range(local - overlap, local),
        ...invalidate(addedRecords, invalidAdded),
      ];
      const tombstones = addedRecords.slice(added - tombstonedAdded).map((r) => r.id);
      const localInvalid = some(Math.min(local, 400));
      const label = `seed ${SEED} case ${index} (local ${local}, added ${added}, overlap ${overlap}, invalid ${invalidAdded}, tombstoned ${tombstonedAdded}, local invalid ${localInvalid})`;

      const { store, vault } = await vaultHolding(invalidate(range(0, local), localInvalid));
      const before = store.data.get(storeKey);
      const preview = await vault.previewImport(backupOf(incoming, { tombstones }));
      expect(preview.mergedRecordCount, label).toBe(merged);
      expect(preview.overRecordLimit, label).toBe(merged > LIMIT);

      if (overlap > 0) seen.overlapping++;
      if (localInvalid > 0) seen.localInvalid++;
      if (merged > LIMIT) {
        seen.over++;
        if (invalidAdded > 0) seen.overWithInvalid++;
        if (tombstonedAdded > 0) seen.overWithTombstones++;
        await expect(vault.activateImport(preview), label).rejects.toMatchObject({ translation: { key: KEY } });
        expect(store.data.get(storeKey), label).toBe(before);
        expect(store.writes, label).toBe(0);
      } else {
        seen.fitting++;
        await vault.activateImport(preview);
        expect((await vault.readState()).records, label).toHaveLength(merged);
      }
    }
    // The seed must keep exercising both sides of the limit, the overlap and the invalid and tombstoned records,
    // or the cases above prove nothing.
    expect(seen.over).toBeGreaterThanOrEqual(2);
    expect(seen.fitting).toBeGreaterThanOrEqual(2);
    expect(seen.overlapping).toBeGreaterThanOrEqual(2);
    expect(seen.overWithInvalid).toBeGreaterThanOrEqual(2);
    expect(seen.overWithTombstones).toBeGreaterThanOrEqual(2);
    expect(seen.localInvalid).toBeGreaterThanOrEqual(2);
  }, 240_000);
});
