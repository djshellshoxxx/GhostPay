// GP-1230-RECONRESTORE through the browser's vault wrapper and matching helper. Synthetic data only.
import { summarizeInvoicePayments } from '@ghostpay/ux-vault/portable';
import { describe, expect, it } from 'vitest';
import type { ReconciliationRecord } from './reconciliationLedger';
import { proposeInvoiceMatch, registrationFromInvoice } from './reconciliationMatch';
import { NOW, testInvoice } from './reconciliationMatch.testutil';
import { ReconciliationVault, type ReconciliationVaultStore } from './reconciliationVault';

const scope = { sellerKeyId: 'a'.repeat(64), chainId: 84532 };
const invoice = registrationFromInvoice(testInvoice(), 1);
const BLOCK = `0x${'c'.repeat(64)}`;
const ADDRESS = `0x${'d'.repeat(40)}`;
const LATER_BLOCK = `0x${'e'.repeat(64)}`;
const REPLACEMENT = `0x${'f'.repeat(64)}`;

function rec(n: number, blockNumber = '120', blockHash = BLOCK): ReconciliationRecord {
  const transactionHash = `0x${n.toString(16).padStart(64, '0')}`;
  return {
    version: 1, ...scope, transactionHash, blockHash, blockNumber, blockTimestamp: String(NOW + 60),
    stealthAddress: ADDRESS, logIndex: n, asset: invoice.asset, amountMinorUnits: invoice.expectedNetMinorUnits,
    viewTagMatched: true, recordedAt: (NOW + 60) * 1000, evidenceStatus: 'verified-at-scan', evidenceSource: 'verified-router-scan',
    id: `${scope.sellerKeyId}:${String(scope.chainId)}:${transactionHash}:${ADDRESS}:${blockHash}:${String(n)}`,
  };
}
class Store implements ReconciliationVaultStore {
  private readonly data = new Map<string, string>();
  read(key: string): Promise<string | null> {
    return Promise.resolve(this.data.get(key) ?? null);
  }
  compareAndSwap(key: string, expected: string | null, next: string, guard: () => void): Promise<boolean> {
    guard();
    if ((this.data.get(key) ?? null) !== expected) return Promise.resolve(false);
    this.data.set(key, next);
    return Promise.resolve(true);
  }
}
async function unlocked(store: ReconciliationVaultStore = new Store()): Promise<ReconciliationVault> {
  const vault = new ReconciliationVault(store, scope, () => undefined, () => (NOW + 120) * 1000);
  await vault.unlock(new Uint8Array(32).fill(7));
  return vault;
}
async function activate(vault: ReconciliationVault, backup: string): Promise<void> {
  await vault.activateImport(await vault.previewImport(backup));
}
/** An encrypted backup of a vault that registered the invoice and then ran `change`. */
async function backupWith(change: (source: ReconciliationVault) => Promise<unknown>): Promise<string> {
  const source = await unlocked();
  await source.registerInvoice(invoice);
  await change(source);
  return source.exportEncrypted();
}
const linkFirst = (source: ReconciliationVault): Promise<void> =>
  source.confirmProposal(rec(1), invoice.invoiceDigest, { current: [rec(1)] });
/** A fresh profile holding only a restored backup in which payment 1 belongs to the invoice. */
async function restored(store?: ReconciliationVaultStore): Promise<ReconciliationVault> {
  const vault = await unlocked(store);
  await activate(vault, await backupWith(linkFirst));
  return vault;
}
const refusal = /no longer has a single exact/;
/** A second payment of the same amount gets no match and cannot be confirmed. */
async function expectHeld(vault: ReconciliationVault, second = rec(2)): Promise<void> {
  expect((await vault.proposals([second])).get(second.id))
    .toEqual({ kind: 'ambiguous', reason: 'restored-link', candidates: [invoice] });
  await expect(vault.confirmProposal(second, invoice.invoiceDigest, { current: [second] })).rejects.toThrow(refusal);
}

describe('restored invoice links in the web vault', () => {
  it('reports restored-link from stored proposals and the ledger helper, and refuses to confirm', async () => {
    const vault = await restored();
    const expected = { kind: 'ambiguous', reason: 'restored-link', candidates: [invoice] };
    const state = await vault.readState();
    expect((await vault.proposals([rec(2)])).get(rec(2).id)).toEqual(expected);
    expect(proposeInvoiceMatch(rec(2), state.invoices, [...state.records, rec(2)])).toEqual(expected);
    await expect(vault.confirmProposal(rec(2), invoice.invoiceDigest, { current: [rec(2)] }))
      .rejects.toThrow(/no longer has a single exact/);
    expect(await vault.read()).toHaveLength(1);
  });

  it('turns the restored link into a counted one when a scan observes the same inclusion', async () => {
    const vault = await restored();
    expect(summarizeInvoicePayments(invoice, await vault.read(), scope)).toMatchObject({ kind: 'unlinked' });
    await vault.observeInvoicePayments([rec(1)]);
    expect(summarizeInvoicePayments(invoice, await vault.read(), scope))
      .toMatchObject({ kind: 'equal', observedMinorUnits: invoice.expectedNetMinorUnits, observationCount: 1 });
    expect((await vault.proposals([rec(2)])).get(rec(2).id)).toEqual({ kind: 'none' });
  });
});

/** Lets another writer finish just before this store's next compare-and-swap. */
class LandingStore extends Store {
  land: (() => Promise<unknown>) | undefined;
  override async compareAndSwap(key: string, expected: string | null, next: string, guard: () => void): Promise<boolean> {
    const land = this.land;
    this.land = undefined;
    await land?.();
    return super.compareAndSwap(key, expected, next, guard);
  }
}

describe('repeated, overlapping and concurrent restores in the web vault', () => {
  it('keeps one held record when the same backup is activated twice', async () => {
    const backup = await backupWith(linkFirst);
    const vault = await unlocked();
    await activate(vault, backup);
    const once = await vault.readState();
    await activate(vault, backup);
    expect(await vault.readState()).toEqual(once);
    expect(once.records).toMatchObject([{ id: rec(1).id, provenance: 'imported-history', invoiceDigest: invoice.invoiceDigest }]);
    await expectHeld(vault);
  });

  it.each(['older first', 'newer first'])('keeps the hold after two overlapping backups, %s', async (order) => {
    // The older one was taken before the payment was linked; each also holds a record the other lacks.
    const older = await backupWith(async (source) => { await source.save(rec(1)); await source.save(rec(3)); });
    const newer = await backupWith(async (source) => { await linkFirst(source); await source.save(rec(4)); });
    const vault = await unlocked();
    for (const backup of order === 'older first' ? [older, newer] : [newer, older]) await activate(vault, backup);
    const records = await vault.read();
    expect(records.map((record) => record.id).sort()).toEqual([rec(1).id, rec(3).id, rec(4).id]);
    expect(records.find((record) => record.id === rec(1).id))
      .toMatchObject({ provenance: 'imported-history', invoiceDigest: invoice.invoiceDigest });
    await expectHeld(vault);
  });

  it('refuses a confirmation reviewed before another tab imported the backup', async () => {
    const store = new Store();
    const reviewing = await unlocked(store);
    await reviewing.registerInvoice(invoice);
    const other = await unlocked(store);
    expect((await reviewing.proposals([rec(2)])).get(rec(2).id)).toEqual({ kind: 'exact', invoice });
    await activate(other, await backupWith(linkFirst));
    // Confirm what was reviewed, before anything asks for proposals again.
    await expect(reviewing.confirmProposal(rec(2), invoice.invoiceDigest, { current: [rec(2)] })).rejects.toThrow(refusal);
    await expectHeld(reviewing);
    expect((await reviewing.read()).map((record) => record.id)).toEqual([rec(1).id]);
  });

  it('re-runs matching when another tab\'s import lands while the confirmation is being written', async () => {
    const store = new LandingStore();
    const confirming = await unlocked(store);
    await confirming.registerInvoice(invoice);
    const other = await unlocked(store);
    const backup = await backupWith(linkFirst);
    store.land = () => activate(other, backup);
    await expect(confirming.confirmProposal(rec(2), invoice.invoiceDigest, { current: [rec(2)] })).rejects.toThrow(refusal);
    // The first attempt matched exactly and reached its swap; the import won it.
    expect(store.land).toBeUndefined();
    expect((await confirming.read()).map((record) => record.id)).toEqual([rec(1).id]);
  });
});

const FAULTS = ['refused', 'thrown before the write', 'thrown after the write'] as const;
const FAILURE: Record<(typeof FAULTS)[number], RegExp> = {
  'refused': /changed in another tab/,
  'thrown before the write': /synthetic storage failure/,
  'thrown after the write': /synthetic storage failure/,
};
class FaultyStore extends Store {
  fault: (typeof FAULTS)[number] | undefined;
  override compareAndSwap(key: string, expected: string | null, next: string, guard: () => void): Promise<boolean> {
    if (this.fault === 'refused') return Promise.resolve(false);
    const failure = new Error('synthetic storage failure');
    if (this.fault === 'thrown before the write') return Promise.reject(failure);
    const swap = super.compareAndSwap(key, expected, next, guard);
    return this.fault === 'thrown after the write' ? swap.then(() => Promise.reject(failure)) : swap;
  }
}

describe('a failing compare-and-swap around a restored link', () => {
  const imported = { id: rec(1).id, provenance: 'imported-history', invoiceDigest: invoice.invoiceDigest };
  const promoted = {
    id: rec(1).id, provenance: 'live-scan', evidenceStatus: 'verified-at-scan', invoiceDigest: invoice.invoiceDigest,
  };

  it.each(FAULTS)('activates the whole backup or nothing when the swap is %s, and a retry converges', async (fault) => {
    const store = new FaultyStore();
    const vault = await unlocked(store);
    await vault.registerInvoice(invoice);
    const preview = await vault.previewImport(await backupWith(linkFirst));
    const before = await vault.readState();
    store.fault = fault;
    await expect(vault.activateImport(preview)).rejects.toThrow(FAILURE[fault]);
    store.fault = undefined;
    const between = await vault.readState();
    if (fault === 'thrown after the write') {
      expect(between.records).toMatchObject([imported]);
      await expectHeld(vault);
    } else expect(between).toEqual(before);
    // The same reviewed preview can be activated again.
    await vault.activateImport(preview);
    const after = await vault.readState();
    expect(after.records).toMatchObject([imported]);
    expect(after.invoices).toEqual([invoice]);
    await expectHeld(vault);
  });

  describe.each([
    ['a scan', (vault: ReconciliationVault) => vault.observeInvoicePayments([rec(1)])],
    ['a save', (vault: ReconciliationVault) => vault.save(rec(1))],
  ])('promotion by %s', (_, promote) => {
    it.each(FAULTS)('is whole or absent when the swap is %s, and a retry converges', async (fault) => {
      const store = new FaultyStore();
      const vault = await restored(store);
      const before = await vault.readState();
      store.fault = fault;
      await expect(promote(vault)).rejects.toThrow(FAILURE[fault]);
      store.fault = undefined;
      const between = await vault.readState();
      if (fault === 'thrown after the write') expect(between.records).toMatchObject([promoted]);
      else expect(between).toEqual(before);
      // Old or new, the second payment cannot take the invoice.
      await expect(vault.confirmProposal(rec(2), invoice.invoiceDigest, { current: [rec(2)] })).rejects.toThrow(refusal);
      await promote(vault);
      expect((await vault.readState()).records).toMatchObject([promoted]);
      expect(summarizeInvoicePayments(invoice, await vault.read(), scope))
        .toMatchObject({ kind: 'equal', observationCount: 1 });
      expect((await vault.proposals([rec(2)])).get(rec(2).id)).toEqual({ kind: 'none' });
    });
  });
});

describe('releasing a restored link', () => {
  it('needs a confirmed replaced block, and the backup that held it cannot take the release back', async () => {
    const backup = await backupWith(linkFirst);
    const vault = await unlocked();
    await activate(vault, backup);
    const later = rec(2, '130', LATER_BLOCK);
    const scan = (canonicalHash: () => Promise<string>): Promise<void> =>
      vault.observeInvoicePayments([], undefined, { from: 120n, through: 120n, canonicalHash });
    // An unchanged or unreadable block releases nothing.
    await scan(() => Promise.resolve(BLOCK));
    await scan(() => Promise.reject(new Error('synthetic RPC failure')));
    await expectHeld(vault, later);

    await scan(() => Promise.resolve(REPLACEMENT));
    expect((await vault.readState()).tombstones).toEqual([rec(1).id]);
    expect((await vault.proposals([later])).get(later.id)).toEqual({ kind: 'exact', invoice });
    await activate(vault, backup);
    expect((await vault.proposals([later])).get(later.id)).toEqual({ kind: 'exact', invoice });
    await vault.confirmProposal(later, invoice.invoiceDigest, { current: [later] });
    expect((await vault.read()).find((record) => record.id === later.id))
      .toMatchObject({ provenance: 'live-scan', invoiceDigest: invoice.invoiceDigest });
  });
});
