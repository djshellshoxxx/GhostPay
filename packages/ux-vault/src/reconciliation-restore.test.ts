// GP-1230-RECONRESTORE: a restored backup's invoice link provisionally reserves its invoice, is revalidated only by a
// fresh verified scan observation of the same inclusion, and is released only by a confirmed replaced block. Imported
// history is never payment evidence. Synthetic data only.
import { describe, expect, it } from 'vitest';
import { summarizeInvoicePayments } from './reconciliation-amounts.js';
import type { ReconciliationRecord, RegisteredInvoice, VaultRecord } from './reconciliation-portable.js';
import {
  MemoryCasStore, api, emptyDocument, encryptDocument, hex64, openVault, receiptFor, scope, storeKey,
  type StoreFailure, type Vault,
} from './reconciliation-receipts.testutil.js';

const AT = 1_700_000_000_000;
const invoice = (n: number): RegisteredInvoice => ({
  version: 1, invoiceDigest: hex64(0xa000 + n), nonce: n.toString(16).padStart(32, '0'), chainId: scope.chainId,
  asset: 'native', expectedNetMinorUnits: '100', createdAt: 1_000, expiresAt: 2_000, registeredAt: AT,
});
const A = invoice(1);
const B = invoice(2);
const C = invoice(3);
const BLOCK = hex64(0xb000);
const OTHER_BLOCK = hex64(0xc000);
const STEALTH = `0x${'66'.repeat(20)}`;

interface Facts {
  readonly blockTimestamp?: string | undefined;
  readonly amountMinorUnits?: string;
  readonly blockNumber?: string;
  readonly blockHash?: string;
  readonly logIndex?: number;
  readonly recordedAt?: number;
  readonly evidenceStatus?: ReconciliationRecord['evidenceStatus'];
  readonly evidenceSource?: ReconciliationRecord['evidenceSource'];
}
/** A fresh verified scan observation; `n` selects the transaction. Pass `blockTimestamp: undefined` to omit it. */
function payment(n: number, facts: Facts = {}): ReconciliationRecord {
  const { blockTimestamp, ...rest } = { blockTimestamp: '1500' as string | undefined, ...facts };
  const value = {
    version: 1 as const, ...scope, transactionHash: hex64(n), blockNumber: '100', blockHash: BLOCK, logIndex: 0,
    stealthAddress: STEALTH, asset: 'native', amountMinorUnits: '100', viewTagMatched: true, recordedAt: AT - 1_000,
    evidenceStatus: 'verified-at-scan' as const, evidenceSource: 'verified-router-scan' as const,
    ...rest,
    ...(blockTimestamp === undefined ? {} : { blockTimestamp }),
  };
  return { ...value, id: `${scope.sellerKeyId}:${String(scope.chainId)}:${value.transactionHash}:${STEALTH}:${value.blockHash}:${String(value.logIndex)}` };
}
const P1 = payment(1);
const P2 = payment(2);
const late = payment(1, { blockTimestamp: '2500' });

type Stored = ReconciliationRecord & { readonly provenance: 'live-scan' | 'imported-history' };
const linked = (record: ReconciliationRecord, to: RegisteredInvoice = A, extra: Partial<Stored> = {}): Stored =>
  ({ ...record, invoiceDigest: to.invoiceDigest, provenance: 'live-scan', ...extra });
/** A backup made by another profile of the same seller: exactly these records and invoice registrations. */
const backupOf = (records: readonly Stored[], invoices: readonly RegisteredInvoice[] = [A]): string =>
  encryptDocument(emptyDocument({ records, invoices }));

async function restore(vault: Vault, backup: string): Promise<void> {
  await vault.activateImport(await vault.previewImport(backup));
}
async function profile(options: { readonly invoices?: readonly RegisteredInvoice[]; readonly backup?: string; readonly now?: number } = {}) {
  const store = new MemoryCasStore();
  const vault = await openVault(store, { now: () => options.now ?? AT });
  for (const item of options.invoices ?? []) await vault.registerInvoice(item);
  if (options.backup !== undefined) await restore(vault, options.backup);
  return { store, vault };
}
const stored = async (vault: Vault, id: string): Promise<VaultRecord | undefined> => (await vault.read()).find((r) => r.id === id);
const proposalFor = async (vault: Vault, record: ReconciliationRecord) => (await vault.proposals([record])).get(record.id);
const credited = async (vault: Vault, to: RegisteredInvoice = A) => summarizeInvoicePayments(to, await vault.read(), scope);
const restoredLink = (...invoices: RegisteredInvoice[]) => ({
  kind: 'ambiguous' as const, reason: 'restored-link',
  candidates: invoices.map((i): unknown => expect.objectContaining({ invoiceDigest: i.invoiceDigest })),
});
const paidOnce = { kind: 'equal', observedMinorUnits: '100', observationCount: 1 };

/** One scanned page covering blocks 100..100 whose canonical hash is `hash`; records the heights asked for. */
function page(hash: string | (() => Promise<string>) = BLOCK, range: { from?: bigint; through?: bigint } = {}) {
  const asked: bigint[] = [];
  const retries: bigint[] = [];
  return {
    asked, retries,
    value: {
      from: range.from ?? 100n, through: range.through ?? 100n,
      canonicalHash: (height: bigint): Promise<string> => {
        asked.push(height);
        return typeof hash === 'string' ? Promise.resolve(hash) : hash();
      },
      retryFrom: (height: bigint): void => { retries.push(height); },
    },
  };
}

describe('a restored link provisionally reserves its invoice', () => {
  it('offers no exact match for another same-amount payment in a fresh profile, and counts nothing', async () => {
    const { vault } = await profile({ backup: backupOf([linked(P1)]) });
    expect(await proposalFor(vault, P2)).toEqual(restoredLink(A));
    // The restored record itself stays history: not evidence, not offered, not counted.
    expect(await stored(vault, P1.id)).toMatchObject({ provenance: 'imported-history', invoiceDigest: A.invoiceDigest });
    expect((await vault.proposals()).get(P1.id)).toEqual({ kind: 'none' });
    expect(await credited(vault)).toMatchObject({ kind: 'unlinked', observedMinorUnits: '0' });
  });

  it('refuses to confirm the other payment, with or without accepting it as late, and writes nothing', async () => {
    const { vault, store } = await profile({ backup: backupOf([linked(P1)]) });
    const before = store.data.get(storeKey);
    await expect(vault.confirmProposal(P2, A.invoiceDigest, { current: [P2] })).rejects.toThrow(/SingleExact/);
    await expect(vault.confirmProposal(P2, A.invoiceDigest, { current: [P2], acceptLate: true })).rejects.toThrow(/SingleExact/);
    expect(store.data.get(storeKey)).toBe(before);
  });

  it('does not credit the invoice twice when the original payment is saved after a second one was tried', async () => {
    const { vault } = await profile({ backup: backupOf([linked(P1)]) });
    await vault.confirmProposal(P2, A.invoiceDigest, { current: [P2] }).catch(() => undefined);
    await vault.save(P1);
    expect(await credited(vault)).toMatchObject(paidOnce);
  });

  it('proposes the other open invoice exactly, excluding only the reserved one', async () => {
    const { vault } = await profile({ invoices: [B], backup: backupOf([linked(P1)]) });
    expect(await proposalFor(vault, P2)).toMatchObject({ kind: 'exact', invoice: { invoiceDigest: B.invoiceDigest } });
    await vault.confirmProposal(P2, B.invoiceDigest, { current: [P2] });
    expect((await stored(vault, P2.id))?.invoiceDigest).toBe(B.invoiceDigest);
  });

  it('keeps several open invoices ambiguous among themselves only', async () => {
    const { vault } = await profile({ invoices: [B, C], backup: backupOf([linked(P1)]) });
    expect(await proposalFor(vault, P2)).toMatchObject({
      kind: 'ambiguous', reason: 'multiple-invoices',
      candidates: [{ invoiceDigest: B.invoiceDigest }, { invoiceDigest: C.invoiceDigest }],
    });
  });

  it('names every matching invoice when all of them are held only by restored links', async () => {
    const { vault } = await profile({ backup: backupOf([linked(P1), linked(payment(3), B)], [A, B]) });
    expect(await proposalFor(vault, P2)).toEqual(restoredLink(A, B));
  });

  it.each([
    ['verified-at-scan', 'verified-router-scan'],
    ['unverified-at-scan', 'verified-router-scan'],
    ['pending-at-scan', 'router-scan-candidate'],
  ] as const)('reserves for an imported %s link', (evidenceStatus, evidenceSource) => {
    const history = linked(payment(1, { evidenceStatus, evidenceSource }), A, { provenance: 'imported-history' });
    expect(api.proposeInvoiceMatch(P2, [A], [history])).toEqual(restoredLink(A));
  });

  it('releases an invalidated imported link only when the caller says the invalidation is confirmed', () => {
    const history = linked(payment(1, { evidenceStatus: 'invalidated-after-reorg' }), A, { provenance: 'imported-history' });
    expect(api.proposeInvoiceMatch(P2, [A], [history])).toEqual(restoredLink(A));
    expect(api.proposeInvoiceMatch(P2, [A], [history], new Set([history.id]))).toMatchObject({ kind: 'exact' });
  });

  it('stays "none" for an invoice that a live link holds, also when history links it too', async () => {
    const { vault } = await profile({ invoices: [A] });
    await vault.confirmProposal(payment(3), A.invoiceDigest, { current: [payment(3)] });
    await restore(vault, backupOf([linked(P1)]));
    expect(await proposalFor(vault, P2)).toEqual({ kind: 'none' });
  });

  it('stays "none" for a payment that does not match the reserved invoice', async () => {
    const { vault } = await profile({ backup: backupOf([linked(P1)]) });
    expect(await proposalFor(vault, payment(2, { amountMinorUnits: '99' }))).toEqual({ kind: 'none' });
  });

  it('is released when the seller clears the saved observations', async () => {
    const { vault } = await profile({ backup: backupOf([linked(P1)]) });
    await vault.clearRecords();
    expect(await proposalFor(vault, P2)).toMatchObject({ kind: 'exact' });
  });

  it('offers a late second payment only as an explicit late decision that names the restored hold', async () => {
    const lateOther = payment(2, { blockTimestamp: '2500' });
    const { vault } = await profile({ backup: backupOf([linked(P1)]) });
    expect(await proposalFor(vault, lateOther)).toEqual({ ...restoredLink(A), reason: 'restored-link-late' });
    await expect(vault.confirmProposal(lateOther, A.invoiceDigest, { current: [lateOther] })).rejects.toThrow(/SingleExact/);
    expect(await stored(vault, lateOther.id)).toBeUndefined();
    await vault.confirmProposal(lateOther, A.invoiceDigest, { current: [lateOther], acceptLate: true });
    expect(await stored(vault, lateOther.id)).toMatchObject({ invoiceDigest: A.invoiceDigest, lateAcceptedAt: AT });
    // Verifying the original later keeps both, so the double payment is visible rather than silently merged.
    await vault.save(P1);
    expect(await credited(vault)).toMatchObject({ kind: 'above', observationCount: 2 });
  });

  it('offers no late decision while restored links hold more than one matching invoice', async () => {
    const lateOther = payment(9, { blockTimestamp: '2500' });
    const { vault } = await profile({ backup: backupOf([linked(P1), linked(payment(3), B)], [A, B]) });
    expect(await proposalFor(vault, lateOther)).toEqual(restoredLink(A, B));
    await expect(vault.confirmProposal(lateOther, A.invoiceDigest, { current: [lateOther], acceptLate: true }))
      .rejects.toThrow(/SingleExact/);
  });

  it('still lets the seller link another on-time payment explicitly (top-up or partial payment)', async () => {
    const { vault } = await profile({ backup: backupOf([linked(P1)]) });
    await vault.save({ ...P2, invoiceDigest: A.invoiceDigest });
    expect((await vault.read()).map((r) => r.invoiceDigest)).toEqual([A.invoiceDigest, A.invoiceDigest]);
  });

  it('treats a restored holder like a live one in the late-link guard of save()', async () => {
    // A is expired for this payment, but A is taken. A link to some other digest must not be blocked on A's account.
    const lateOther = payment(2, { blockTimestamp: '2500' });
    const { vault } = await profile({ backup: backupOf([linked(P1)]) });
    await vault.save({ ...lateOther, invoiceDigest: hex64(0xfeed) });
    expect((await stored(vault, lateOther.id))?.invoiceDigest).toBe(hex64(0xfeed));
  });
});

describe('revalidation by a fresh verified scan observation', () => {
  it('promotes the same inclusion with the live facts and counts it once', async () => {
    const { vault } = await profile({ backup: backupOf([linked(payment(1, { recordedAt: AT - 500_000 }))]) });
    const live = payment(1, { recordedAt: AT - 7 });
    await vault.observeInvoicePayments([live]);
    await vault.observeInvoicePayments([live]);
    expect(await vault.read()).toEqual([{ ...live, invoiceDigest: A.invoiceDigest, provenance: 'live-scan' }]);
    expect(await credited(vault)).toMatchObject(paidOnce);
    expect(await proposalFor(vault, P2)).toEqual({ kind: 'none' });
  });

  it.each([
    ['another amount', { amountMinorUnits: '99' }],
    ['another block time', { blockTimestamp: '1600' }],
  ] as const)('keeps the live facts and drops the link for %s, releasing the invoice', async (_name, facts) => {
    const { vault } = await profile({ backup: backupOf([linked(P1)]) });
    const live = payment(1, facts);
    await vault.observeInvoicePayments([live]);
    expect(await vault.read()).toEqual([{ ...live, provenance: 'live-scan' }]);
    expect(await credited(vault)).toMatchObject({ observedMinorUnits: '0' });
    expect(await proposalFor(vault, P2)).not.toMatchObject({ reason: 'restored-link' });
  });

  it('keeps a late link without a decision, counts nothing and leaves the decision to the seller', async () => {
    const { vault } = await profile({ backup: backupOf([linked(late)]) });
    await vault.observeInvoicePayments([late]);
    expect(await vault.read()).toEqual([{ ...late, invoiceDigest: A.invoiceDigest, provenance: 'live-scan' }]);
    expect(await credited(vault)).toMatchObject({ observedMinorUnits: '0' });
    expect((await vault.proposals()).get(late.id)).toMatchObject({ kind: 'ambiguous', reason: 'late-observation' });
    await vault.confirmProposal(late, A.invoiceDigest, { current: [late], acceptLate: true });
    expect(await credited(vault)).toMatchObject(paidOnce);
  });

  it('carries the seller\'s late decision with the link', async () => {
    const { vault } = await profile({ backup: backupOf([linked(late, A, { lateAcceptedAt: AT - 99 })]) });
    await vault.observeInvoicePayments([late]);
    expect(await vault.read()).toEqual([
      { ...late, invoiceDigest: A.invoiceDigest, lateAcceptedAt: AT - 99, provenance: 'live-scan' },
    ]);
    expect(await credited(vault)).toMatchObject(paidOnce);
  });

  it('revalidates a link that its source profile had quarantined', async () => {
    const quarantined = payment(1, { evidenceStatus: 'unverified-at-scan' });
    const { vault } = await profile({ backup: backupOf([linked(quarantined)]) });
    await vault.observeInvoicePayments([P1]);
    expect(await vault.read()).toMatchObject([
      { evidenceStatus: 'verified-at-scan', provenance: 'live-scan', invoiceDigest: A.invoiceDigest },
    ]);
  });

  it.each([
    ['pending', 'pending-at-scan'],
    ['unverified', 'unverified-at-scan'],
  ] as const)('leaves the restored record exactly as it was on a %s observation, without asking for a replay', async (_name, evidenceStatus) => {
    const { vault } = await profile({ backup: backupOf([linked(P1)]) });
    const before = await vault.read();
    const scanned = page();
    await vault.observeInvoicePayments(
      [payment(1, { evidenceStatus, evidenceSource: 'router-scan-candidate' })], undefined, scanned.value,
    );
    expect(await vault.read()).toEqual(before);
    expect(scanned.retries).toEqual([]);
  });

  it('promotes nothing in a saturated read-only vault', async () => {
    const { vault, store } = await profile();
    store.data.set(storeKey, encryptDocument(emptyDocument({
      saturated: true, invoices: [A], records: [linked(P1, A, { provenance: 'imported-history' })],
    })));
    const before = await vault.read();
    await vault.observeInvoicePayments([P1]);
    await expect(vault.save(P1)).rejects.toThrow(/InvalidationCapacityAndIsRead/);
    expect(await vault.read()).toEqual(before);
  });

  it('never revives a tombstoned inclusion', async () => {
    const { vault } = await profile({ invoices: [A] });
    await vault.save(P1);
    await vault.invalidateFrom(100n, [], () => Promise.resolve(OTHER_BLOCK));
    await restore(vault, backupOf([linked(P1)]));
    await vault.observeInvoicePayments([P1]);
    expect(await stored(vault, P1.id)).toMatchObject({ evidenceStatus: 'invalidated-after-reorg' });
    expect(await credited(vault)).toMatchObject({ observedMinorUnits: '0' });
  });
});

describe('save() applies the same link rules to a restored record', () => {
  it('keeps the link when the facts agree, and the invoice is credited once', async () => {
    const { vault } = await profile({ backup: backupOf([linked(P1)]) });
    await vault.save(P1);
    expect(await stored(vault, P1.id)).toMatchObject({ provenance: 'live-scan', invoiceDigest: A.invoiceDigest });
    expect(await credited(vault)).toMatchObject(paidOnce);
  });

  it.each([
    ['another amount', linked(P1), payment(1, { amountMinorUnits: '99' })],
    ['another block time', linked(P1), payment(1, { blockTimestamp: '1600' })],
  ] as const)('drops the link for %s', async (_name, history, live) => {
    const { vault } = await profile({ backup: backupOf([history]) });
    await vault.save(live);
    expect(await stored(vault, live.id)).toEqual({ ...live, provenance: 'live-scan' });
    expect(await credited(vault)).toMatchObject({ observedMinorUnits: '0' });
  });

  it('keeps a late link that carries the seller\'s decision', async () => {
    const { vault } = await profile({ backup: backupOf([linked(late, A, { lateAcceptedAt: AT - 99 })]) });
    await vault.save(late);
    expect(await stored(vault, late.id)).toMatchObject({ invoiceDigest: A.invoiceDigest, lateAcceptedAt: AT - 99 });
    expect(await credited(vault)).toMatchObject(paidOnce);
  });

  it('lets the seller link a payment whose restored link did not survive', async () => {
    const changed = payment(1, { amountMinorUnits: '99' });
    const { vault } = await profile({ invoices: [B], backup: backupOf([linked(P1)]) });
    await vault.save({ ...changed, invoiceDigest: B.invoiceDigest });
    expect((await stored(vault, changed.id))?.invoiceDigest).toBe(B.invoiceDigest);
  });

  it('still refuses a different explicit link over a surviving one', async () => {
    const { vault } = await profile({ invoices: [B], backup: backupOf([linked(P1)]) });
    await expect(vault.save({ ...P1, invoiceDigest: B.invoiceDigest })).rejects.toThrow(/DifferentInvoiceAnnotation/);
    expect(await stored(vault, P1.id)).toMatchObject({ provenance: 'imported-history', invoiceDigest: A.invoiceDigest });
  });

  it('revalidates a link that its source profile had quarantined', async () => {
    const quarantined = payment(1, { evidenceStatus: 'unverified-at-scan' });
    const { vault } = await profile({ backup: backupOf([linked(quarantined)]) });
    await vault.save(P1);
    expect(await stored(vault, P1.id)).toMatchObject({
      evidenceStatus: 'verified-at-scan', provenance: 'live-scan', invoiceDigest: A.invoiceDigest,
    });
  });
});

describe('canonical invalidation of restored links', () => {
  it('tombstones a restored link in a replaced block, releases the invoice and cannot be undone by re-import', async () => {
    const backup = backupOf([linked(P1)]);
    const { vault } = await profile({ backup });
    await vault.observeInvoicePayments([], undefined, page(OTHER_BLOCK).value);
    expect(await stored(vault, P1.id)).toMatchObject({ evidenceStatus: 'invalidated-after-reorg' });
    expect(await proposalFor(vault, P2)).toMatchObject({ kind: 'exact' });
    await restore(vault, backup);
    expect(await stored(vault, P1.id)).toMatchObject({ evidenceStatus: 'invalidated-after-reorg' });
    await expect(vault.save(P1)).rejects.toThrow(/InvalidatedByAReorg/);
    await vault.observeInvoicePayments([P1]);
    expect(await credited(vault)).toMatchObject({ observedMinorUnits: '0' });
  });

  it.each([
    ['the block is unchanged', BLOCK, []],
    ['the canonical hash cannot be read', () => Promise.reject(new Error('rpc down')), [100n]],
    ['the provider answers something that is not a hash', 'not-a-hash', [100n]],
  ] as const)('keeps an unseen restored link reserved when %s', async (_name, answer, replay) => {
    const { vault } = await profile({ backup: backupOf([linked(P1)]) });
    const before = await vault.read();
    const scanned = page(answer);
    await vault.observeInvoicePayments([], undefined, scanned.value);
    expect(await vault.read()).toEqual(before);
    expect(scanned.retries).toEqual(replay);
    expect(await proposalFor(vault, P2)).toEqual(restoredLink(A));
  });

  it('asks the chain about restored linked records only', async () => {
    const unlinked: Stored = { ...payment(3, { blockNumber: '101' }), provenance: 'live-scan' };
    const { vault } = await profile({ backup: backupOf([linked(P1), unlinked]) });
    const scanned = page(OTHER_BLOCK, { through: 101n });
    await vault.observeInvoicePayments([], undefined, scanned.value);
    expect(scanned.asked).toEqual([100n]);
    expect(await stored(vault, unlinked.id)).toMatchObject({ evidenceStatus: 'verified-at-scan', provenance: 'imported-history' });
  });

  it('does not touch a restored link outside the scanned range', async () => {
    const { vault } = await profile({ backup: backupOf([linked(P1)]) });
    const before = await vault.read();
    await vault.observeInvoicePayments([], undefined, page(OTHER_BLOCK, { from: 101n, through: 200n }).value);
    expect(await vault.read()).toEqual(before);
  });

  it('follows a transaction that was re-included in another block: old link gone, new inclusion confirmable once', async () => {
    const moved = payment(1, { blockNumber: '101', blockHash: OTHER_BLOCK });
    const { vault } = await profile({ backup: backupOf([linked(P1)]) });
    const scanned = page(OTHER_BLOCK, { through: 101n });
    await vault.observeInvoicePayments([moved], undefined, scanned.value);
    expect(await stored(vault, P1.id)).toMatchObject({ evidenceStatus: 'invalidated-after-reorg' });
    await vault.confirmProposal(moved, A.invoiceDigest, { current: [moved] });
    expect(await credited(vault)).toMatchObject(paidOnce);
  });

  it('is also covered by a confirmed rollback (invalidateFrom)', async () => {
    const { vault } = await profile({ backup: backupOf([linked(P1)]) });
    await vault.invalidateFrom(100n, [], () => Promise.resolve(OTHER_BLOCK));
    expect(await stored(vault, P1.id)).toMatchObject({ evidenceStatus: 'invalidated-after-reorg' });
    expect(await proposalFor(vault, P2)).toMatchObject({ kind: 'exact' });
  });
});

describe('repeated and overlapping imports', () => {
  it('is idempotent: the same backup twice changes nothing, and verification still counts once', async () => {
    const backup = backupOf([linked(P1)]);
    const { vault } = await profile({ backup });
    const first = await vault.readState();
    await restore(vault, backup);
    expect(await vault.readState()).toEqual(first);
    expect(await proposalFor(vault, P2)).toEqual(restoredLink(A));
    await vault.observeInvoicePayments([P1]);
    await restore(vault, backup);
    expect(await vault.read()).toHaveLength(1);
    expect(await credited(vault)).toMatchObject(paidOnce);
  });

  it('keeps the first of two conflicting links and reserves only that invoice', async () => {
    const { vault } = await profile({ invoices: [A, B], backup: backupOf([linked(P1, A)], [A, B]) });
    await restore(vault, backupOf([linked(P1, B)], [A, B]));
    expect(await vault.read()).toMatchObject([{ invoiceDigest: A.invoiceDigest }]);
    expect(await proposalFor(vault, P2)).toMatchObject({ kind: 'exact', invoice: { invoiceDigest: B.invoiceDigest } });
  });

  it('keeps both parts of an invoice restored from two backups and counts them after verification', async () => {
    const parts = [payment(1, { amountMinorUnits: '60' }), payment(2, { amountMinorUnits: '40' })] as const;
    const { vault } = await profile({ backup: backupOf([linked(parts[0])]) });
    await restore(vault, backupOf([linked(parts[1])]));
    expect((await vault.read()).map((r) => r.invoiceDigest)).toEqual([A.invoiceDigest, A.invoiceDigest]);
    expect(await credited(vault)).toMatchObject({ observedMinorUnits: '0' });
    await vault.observeInvoicePayments(parts);
    expect(await credited(vault)).toMatchObject({ kind: 'equal', observedMinorUnits: '100', observationCount: 2 });
  });

  it('accepted residual: a link made before the restore and the restored one are both kept and shown as above', async () => {
    const { vault } = await profile({ invoices: [A] });
    await vault.confirmProposal(P2, A.invoiceDigest, { current: [P2] });
    await restore(vault, backupOf([linked(P1)]));
    await vault.observeInvoicePayments([P1]);
    expect(await credited(vault)).toMatchObject({ kind: 'above', observedMinorUnits: '200', observationCount: 2 });
  });
});

describe('concurrent writers', () => {
  it('refuses a confirmation when an import lands between the proposal and the write', async () => {
    const { vault, store } = await profile({ invoices: [A] });
    const other = await openVault(store, { now: () => AT });
    expect(await proposalFor(vault, P2)).toMatchObject({ kind: 'exact' });
    store.beforeSwap = () => restore(other, backupOf([linked(P1)]));
    await expect(vault.confirmProposal(P2, A.invoiceDigest, { current: [P2] })).rejects.toThrow(/SingleExact/);
    expect((await vault.read()).map((r) => r.id)).toEqual([P1.id]);
  });

  it('keeps an import that lands while a scan observation is revalidating', async () => {
    const parts = [payment(1, { amountMinorUnits: '60' }), payment(2, { amountMinorUnits: '40' })] as const;
    const { vault, store } = await profile({ backup: backupOf([linked(parts[0])]) });
    const other = await openVault(store, { now: () => AT });
    store.beforeSwap = () => restore(other, backupOf([linked(parts[1])]));
    await vault.observeInvoicePayments([parts[0]]);
    expect(await vault.read()).toMatchObject([
      { id: parts[0].id, provenance: 'live-scan', invoiceDigest: A.invoiceDigest },
      { id: parts[1].id, provenance: 'imported-history', invoiceDigest: A.invoiceDigest },
    ]);
    expect(await credited(vault)).toMatchObject({ observedMinorUnits: '60', observationCount: 1 });
  });
});

describe.each(['abort', 'quota', 'throw-after-commit'] as const)('an interrupted write (%s)', (failure: StoreFailure) => {
  const committed = failure === 'throw-after-commit';

  it('during activation leaves the old or the whole new state, and a retry converges', async () => {
    const { vault, store } = await profile();
    const preview = await vault.previewImport(backupOf([linked(P1)]));
    store.failures.push(failure);
    await expect(vault.activateImport(preview)).rejects.toThrow();
    const state = await vault.readState();
    expect([state.records.length, state.invoices.length]).toEqual(committed ? [1, 1] : [0, 0]);
    await vault.activateImport(preview);
    expect(await vault.read()).toEqual([linked(P1, A, { provenance: 'imported-history' })]);
    expect(await proposalFor(vault, P2)).toEqual(restoredLink(A));
  });

  it('during promotion leaves the old or the whole new record, and a retry converges', async () => {
    const { vault, store } = await profile({ backup: backupOf([linked(P1)]) });
    const before = await vault.read();
    const promoted = [{ ...P1, invoiceDigest: A.invoiceDigest, provenance: 'live-scan' }];
    store.failures.push(failure);
    await expect(vault.observeInvoicePayments([P1])).rejects.toThrow();
    expect(await vault.read()).toEqual(committed ? promoted : before);
    await vault.observeInvoicePayments([P1]);
    expect(await vault.read()).toEqual(promoted);
    expect(await credited(vault)).toMatchObject(paidOnce);
  });

  it('during invalidation leaves the record and its tombstone together, and a retry converges', async () => {
    const backup = backupOf([linked(P1)]);
    const { vault, store } = await profile({ backup });
    const before = await vault.read();
    store.failures.push(failure);
    await expect(vault.observeInvoicePayments([], undefined, page(OTHER_BLOCK).value)).rejects.toThrow();
    if (!committed) expect(await vault.read()).toEqual(before);
    await vault.observeInvoicePayments([], undefined, page(OTHER_BLOCK).value);
    expect(await stored(vault, P1.id)).toMatchObject({ evidenceStatus: 'invalidated-after-reorg' });
    // Only a tombstone survives clearing the records; with it, the old backup cannot bring the link back.
    await vault.clearRecords();
    await restore(vault, backup);
    expect(await stored(vault, P1.id)).toMatchObject({ evidenceStatus: 'invalidated-after-reorg' });
  });
});

describe('conflicting observations of one transaction', () => {
  const second = payment(1, { logIndex: 1 });

  it.each([
    ['first then second', [P1, second]],
    ['second then first', [second, P1]],
  ] as const)('credits neither restored copy by delivery order (%s) and keeps the invoice taken', async (_name, order) => {
    const { vault } = await profile({ backup: backupOf([linked(P1), linked(second)]) });
    await vault.observeInvoicePayments(order);
    const records = await vault.read();
    expect(records.filter((r) => r.provenance === 'live-scan' && r.evidenceStatus === 'verified-at-scan')).toEqual([]);
    expect(await credited(vault)).toMatchObject({ observedMinorUnits: '0' });
    expect((await proposalFor(vault, P2))?.kind).not.toBe('exact');
  });

  it('lets the restored copy take part in the dispute, so its sibling is not stored as verified', async () => {
    const sibling = payment(1, { logIndex: 1, blockTimestamp: undefined });
    const { vault } = await profile({ backup: backupOf([linked(P1)]) });
    await vault.observeInvoicePayments([P1, sibling]);
    const records = await vault.read();
    expect(records.filter((r) => r.provenance === 'live-scan' && r.evidenceStatus === 'verified-at-scan')).toEqual([]);
    expect((await proposalFor(vault, P2))?.kind).not.toBe('exact');
  });

  it('leaves the restored record untouched when one page contradicts itself about its inclusion', async () => {
    const { vault } = await profile({ backup: backupOf([linked(P1)]) });
    const before = await vault.read();
    await expect(vault.observeInvoicePayments([P1, payment(1, { amountMinorUnits: '99' })])).rejects.toThrow();
    expect(await vault.read()).toEqual(before);
  });
});

describe('older backups and records without a block time', () => {
  const timeless = payment(1, { blockTimestamp: undefined });
  const legacy = (version: 1 | 2): string => encryptDocument({
    version, records: [linked(timeless)], invalidatedFrom: null, tombstones: [], saturated: false,
    ...(version === 2 ? { invoices: [A], receipts: [] } : {}),
  });

  it.each([1, 2] as const)('restores a version %i backup with a provisional reservation and revalidates it', async (version) => {
    const { vault } = await profile({ invoices: [A], backup: legacy(version) });
    expect(await proposalFor(vault, P2)).toEqual(restoredLink(A));
    await vault.observeInvoicePayments([P1]);
    expect(await stored(vault, P1.id)).toMatchObject({
      provenance: 'live-scan', blockTimestamp: '1500', invoiceDigest: A.invoiceDigest,
    });
    expect(await credited(vault)).toMatchObject(paidOnce);
  });

  it('judges lateness by the live block time when the restored record has none', async () => {
    const { vault } = await profile({ invoices: [A], backup: legacy(1) });
    await vault.observeInvoicePayments([late]);
    // The annotation stays; the live time shows the payment is late, so it counts only after the seller's decision.
    expect(await vault.read()).toEqual([{ ...late, invoiceDigest: A.invoiceDigest, provenance: 'live-scan' }]);
    expect(await credited(vault)).toMatchObject({ observedMinorUnits: '0' });
  });
});

describe('what a restore never does', () => {
  it('archived receipts reserve nothing, link nothing and credit nothing', async () => {
    const receipt = receiptFor(1, 1_700_000_000, { invoice: 0xa001 });
    const paid: ReconciliationRecord = { ...P1, transactionHash: receipt.txHash, id: P1.id.replace(P1.transactionHash, receipt.txHash) };
    const { vault } = await profile({
      backup: encryptDocument(emptyDocument({ invoices: [A], receipts: [{ receipt, archivedAt: 1 }] })),
    });
    expect(await proposalFor(vault, P2)).toMatchObject({ kind: 'exact' });
    await vault.observeInvoicePayments([paid]);
    expect(await vault.read()).toEqual([]);
    expect(await credited(vault)).toMatchObject({ observedMinorUnits: '0' });
  });

  it('refuses another seller\'s backup and stores nothing', async () => {
    const { vault, store } = await profile();
    const foreign = encryptDocument(emptyDocument(), { vaultScope: { sellerKeyId: 'b'.repeat(64), chainId: scope.chainId } });
    await expect(vault.previewImport(foreign)).rejects.toThrow(/AnotherSellerOrChain/);
    expect(store.data.size).toBe(0);
  });

  it('never accepts the restored record itself for confirmation', async () => {
    const { vault } = await profile({ backup: backupOf([linked(P1)]) });
    const history = (await stored(vault, P1.id))!;
    await expect(vault.confirmProposal(history, A.invoiceDigest)).rejects.toThrow(/importedHistory/);
  });
});

// Spec invariant I3 (late-payment decisions are preserved). After discarding an unreadable vault, every restored record
// is invalidated only as a precaution (no tombstone); saving it from a fresh scan must not lose the seller's decisions.
describe('recovery after discarding an unreadable vault', () => {
  it('keeps the link and the late decision when the payment is verified again', async () => {
    const { vault, store } = await profile();
    store.data.set(storeKey, 'corrupt');
    await vault.discardUnreadable('corrupt');
    await restore(vault, backupOf([linked(late, A, { lateAcceptedAt: AT - 99 })]));
    expect(await stored(vault, late.id)).toMatchObject({ evidenceStatus: 'invalidated-after-reorg' });
    await vault.save(late);
    expect(await stored(vault, late.id)).toMatchObject({
      evidenceStatus: 'verified-at-scan', invoiceDigest: A.invoiceDigest, lateAcceptedAt: AT - 99,
    });
  });
});

// A backup restored under a reorg cutoff holds its records as invalidated without a tombstone. That is a precaution,
// not a confirmed replacement, so the restored link must still hold its invoice until the chain says otherwise.
describe('restored links invalidated only as a precaution', () => {
  async function discarded() {
    const { vault, store } = await profile();
    store.data.set(storeKey, 'corrupt');
    await vault.discardUnreadable('corrupt');
    await restore(vault, backupOf([linked(P1)]));
    expect(await stored(vault, P1.id)).toMatchObject({ evidenceStatus: 'invalidated-after-reorg', provenance: 'imported-history' });
    return { vault, store };
  }

  it('holds the invoice against another payment and credits nothing', async () => {
    const { vault, store } = await discarded();
    expect(await proposalFor(vault, P2)).toEqual(restoredLink(A));
    const before = store.data.get(storeKey);
    await expect(vault.confirmProposal(P2, A.invoiceDigest, { current: [P2] })).rejects.toThrow(/SingleExact/);
    expect(store.data.get(storeKey)).toBe(before);
    expect(await credited(vault)).toMatchObject({ kind: 'unlinked' });
  });

  it('is revalidated by a verified scan observation and then counted once', async () => {
    const { vault } = await discarded();
    await vault.observeInvoicePayments([P1], undefined, page().value);
    expect(await stored(vault, P1.id)).toMatchObject({
      evidenceStatus: 'verified-at-scan', provenance: 'live-scan', invoiceDigest: A.invoiceDigest,
    });
    expect(await credited(vault)).toMatchObject(paidOnce);
  });

  it('is released and tombstoned when the scan finds its block replaced', async () => {
    const { vault } = await discarded();
    await vault.observeInvoicePayments([], undefined, page(OTHER_BLOCK).value);
    expect(await proposalFor(vault, P2)).toMatchObject({ kind: 'exact' });
    await vault.observeInvoicePayments([P1], undefined, page().value);
    expect(await stored(vault, P1.id)).toMatchObject({ evidenceStatus: 'invalidated-after-reorg', provenance: 'imported-history' });
  });

  it('keeps holding when the block is unchanged or unreadable and the payment is not seen', async () => {
    const { vault } = await discarded();
    await vault.observeInvoicePayments([], undefined, page(BLOCK).value);
    await vault.observeInvoicePayments([], undefined, page(() => Promise.reject(new Error('rpc'))).value);
    expect(await proposalFor(vault, P2)).toEqual(restoredLink(A));
  });

  it('is released by a confirmed rollback that finds its block replaced, and kept when the block is unchanged', async () => {
    const { vault } = await discarded();
    await vault.invalidateFrom(100n, [], () => Promise.resolve(BLOCK));
    expect(await proposalFor(vault, P2)).toEqual(restoredLink(A));
    await vault.invalidateFrom(100n, [], () => Promise.resolve(OTHER_BLOCK));
    expect(await proposalFor(vault, P2)).toMatchObject({ kind: 'exact' });
    expect((await vault.readState()).tombstones).toEqual([P1.id]);
  });

  it('does not hold when the backup carries the tombstone of that inclusion', async () => {
    const dead = linked(payment(1, { evidenceStatus: 'invalidated-after-reorg' }), A, { provenance: 'imported-history' });
    const { vault } = await profile({
      backup: encryptDocument(emptyDocument({ records: [dead], invoices: [A], tombstones: [dead.id], invalidatedFrom: '100', invalidatedAt: AT })),
    });
    expect(await proposalFor(vault, P2)).toMatchObject({ kind: 'exact' });
  });

  it('exposes the confirmed invalidations to a caller that proposes matches itself', async () => {
    const { vault } = await discarded();
    const state = await vault.readState();
    expect(state.tombstones).toBeUndefined();
    expect(api.proposeInvoiceMatch(P2, [A], state.records, new Set(state.tombstones ?? []))).toEqual(restoredLink(A));
    await vault.observeInvoicePayments([], undefined, page(OTHER_BLOCK).value);
    const after = await vault.readState();
    expect(after.tombstones).toEqual([P1.id]);
    expect(api.proposeInvoiceMatch(P2, [A], after.records, new Set(after.tombstones))).toMatchObject({ kind: 'exact' });
  });
});

// Gaps found by the independent review of this change.
describe('a precautionary hold applies on every path', () => {
  async function discarded() {
    const { vault, store } = await profile();
    store.data.set(storeKey, 'corrupt');
    await vault.discardUnreadable('corrupt');
    return { vault, store };
  }

  it('does not let a later backup attach the held invoice to another local payment', async () => {
    const { vault } = await discarded();
    await restore(vault, backupOf([linked(P1)]));
    await vault.save(P2);
    await restore(vault, backupOf([linked(P2)]));
    expect((await stored(vault, P2.id))?.invoiceDigest).toBeUndefined();
    await vault.observeInvoicePayments([P1], undefined, page().value);
    expect(await credited(vault)).toMatchObject(paidOnce);
  });

  it('takes a later backup\'s link onto its own copy, whichever backup came first', async () => {
    const { vault } = await discarded();
    await restore(vault, backupOf([{ ...P1, provenance: 'live-scan' }]));
    await restore(vault, backupOf([linked(P1)]));
    expect(await stored(vault, P1.id)).toMatchObject({ evidenceStatus: 'invalidated-after-reorg', invoiceDigest: A.invoiceDigest });
    expect(await proposalFor(vault, P2)).toEqual(restoredLink(A));
  });

  it('counts a part held as a precaution in the backup as linked there, so the other part keeps its link', async () => {
    const { vault, store } = await profile();
    store.data.set(storeKey, encryptDocument(emptyDocument({ invoices: [A], records: [linked(P1)] })));
    await vault.save(P2);
    await restore(vault, backupOf([
      linked(P1, A, { provenance: 'imported-history', evidenceStatus: 'invalidated-after-reorg' }), linked(P2),
    ]));
    expect((await stored(vault, P2.id))?.invoiceDigest).toBe(A.invoiceDigest);
  });

  it('lets a backup link reach the replacement once the restored link is tombstoned', async () => {
    const { vault } = await profile({ backup: backupOf([linked(P1)]) });
    await vault.observeInvoicePayments([], undefined, page(OTHER_BLOCK).value);
    await vault.save(P2);
    await restore(vault, backupOf([linked(P2)]));
    expect((await stored(vault, P2.id))?.invoiceDigest).toBe(A.invoiceDigest);
  });

  it('takes no link onto a tombstoned restored copy', async () => {
    const { vault } = await profile({ backup: backupOf([{ ...P1, provenance: 'live-scan' }]) });
    await vault.invalidateFrom(100n, [], () => Promise.resolve(OTHER_BLOCK));
    await restore(vault, backupOf([linked(P1)]));
    expect((await stored(vault, P1.id))?.invoiceDigest).toBeUndefined();
  });

  it('asks the scan for the lowest block it could not read', async () => {
    const { vault } = await profile({ backup: backupOf([linked(P1), linked(payment(3, { blockNumber: '101' }))]) });
    const scanned = page(() => Promise.reject(new Error('rpc unavailable')), { through: 101n });
    await vault.observeInvoicePayments([], undefined, scanned.value);
    expect(scanned.retries).toEqual([100n]);
  });

  it('marks a replaced restored link in a saturated read-only vault, which has no room to release it', async () => {
    const { vault, store } = await profile();
    // A saturated vault is one whose tombstone list is full.
    const full = Array.from({ length: 2_000 }, (_, i) => payment(1_000 + i).id);
    store.data.set(storeKey, encryptDocument(emptyDocument({
      saturated: true, tombstones: full, invoices: [A],
      records: [linked(P1, A, { provenance: 'imported-history' })],
    })));
    await vault.observeInvoicePayments([], undefined, page(OTHER_BLOCK).value);
    expect((await stored(vault, P1.id))?.evidenceStatus).toBe('invalidated-after-reorg');
    expect((await vault.readState()).tombstones).not.toContain(P1.id);
    expect(await proposalFor(vault, P2)).toEqual(restoredLink(A));
  });

  it('takes no link onto a copy whose replacement is confirmed', async () => {
    const { vault } = await profile({ backup: backupOf([{ ...P1, provenance: 'live-scan' }]) });
    await vault.save(P1);
    await vault.invalidateFrom(100n, [], () => Promise.resolve(OTHER_BLOCK));
    await restore(vault, backupOf([linked(P1)]));
    expect((await stored(vault, P1.id))?.invoiceDigest).toBeUndefined();
  });

  it('keeps the late-link guard of save() aware of a precautionary holder', async () => {
    const { vault } = await discarded();
    await restore(vault, backupOf([linked(P1)]));
    const lateOther = payment(2, { blockTimestamp: '2500' });
    await vault.save({ ...lateOther, invoiceDigest: hex64(0xfeed) });
    expect((await stored(vault, lateOther.id))?.invoiceDigest).toBe(hex64(0xfeed));
  });

  it('does not rewrite a saturated read-only vault on every scan of a replaced block', async () => {
    const { vault, store } = await profile();
    store.data.set(storeKey, encryptDocument(emptyDocument({
      saturated: true, invoices: [A],
      records: [linked(payment(1, { evidenceStatus: 'invalidated-after-reorg' }), A, { provenance: 'imported-history' })],
    })));
    const before = store.data.get(storeKey);
    await vault.observeInvoicePayments([], undefined, page(OTHER_BLOCK).value);
    expect(store.data.get(storeKey)).toBe(before);
  });
});

describe('a restored link and a payment without a block time', () => {
  const timeless = payment(1, { blockTimestamp: undefined });

  it('still saves over a link this vault made, keeping the stored time', async () => {
    const { vault, store } = await profile();
    store.data.set(storeKey, encryptDocument(emptyDocument({ invoices: [A], records: [linked(P1)] })));
    await vault.save(timeless);
    expect(await stored(vault, P1.id)).toMatchObject({ blockTimestamp: '1500', invoiceDigest: A.invoiceDigest });
  });

  const unlinked: Stored = { ...P1, provenance: 'live-scan' };
  it.each([
    ['the restored copy has no link', unlinked],
    ['the restored link has no time either', linked(timeless)],
  ])('saves when %s, so there is nothing to lose', async (_name, held) => {
    const { vault } = await profile({ backup: backupOf([held]) });
    await vault.save(timeless);
    expect(await stored(vault, P1.id)).toMatchObject({ provenance: 'live-scan' });
  });

  it.each([
    ['an on-time link', linked(P1)],
    ['a late decision', linked(late, A, { lateAcceptedAt: AT - 99 })],
  ])('refuses to save over %s instead of dropping it', async (_name, held) => {
    const { vault, store } = await profile({ backup: backupOf([held]) });
    const before = store.data.get(storeKey);
    await expect(vault.save(timeless)).rejects.toThrow(/TimestampIsInvalid/);
    expect(store.data.get(storeKey)).toBe(before);
  });

  it('writes nothing when a scan observation has no block time', async () => {
    const { vault } = await profile({ backup: backupOf([linked(P1)]) });
    const before = await vault.read();
    await vault.observeInvoicePayments([timeless], undefined, page().value);
    expect(await vault.read()).toEqual(before);
    expect(await proposalFor(vault, P2)).toEqual(restoredLink(A));
  });
});

describe('conflicting observations never strip a restored link', () => {
  const sibling = payment(1, { logIndex: 1, amountMinorUnits: '40' });

  it('leaves the restored record when the page also carries an unverified copy of it', async () => {
    const { vault } = await profile({ backup: backupOf([linked(P1)]) });
    const pending = payment(1, { evidenceStatus: 'pending-at-scan', evidenceSource: 'router-scan-candidate', amountMinorUnits: '99' });
    await vault.observeInvoicePayments([pending, sibling]);
    expect(await stored(vault, P1.id)).toMatchObject({ provenance: 'imported-history', invoiceDigest: A.invoiceDigest });
  });

  it('leaves the restored record in a saturated vault', async () => {
    const { vault, store } = await profile();
    store.data.set(storeKey, encryptDocument(emptyDocument({
      saturated: true, invoices: [A], records: [linked(P1, A, { provenance: 'imported-history' })],
    })));
    await vault.observeInvoicePayments([P1, sibling]);
    expect(await stored(vault, P1.id)).toMatchObject({ provenance: 'imported-history' });
    expect(await proposalFor(vault, P2)).toEqual(restoredLink(A));
  });

  it('records verified disputed facts as unverified, keeping the link and counting nothing', async () => {
    const { vault } = await profile({ backup: backupOf([linked(P1)]) });
    await vault.observeInvoicePayments([P1, sibling]);
    expect(await stored(vault, P1.id)).toMatchObject({
      provenance: 'live-scan', evidenceStatus: 'unverified-at-scan', invoiceDigest: A.invoiceDigest,
    });
    expect(await credited(vault)).toMatchObject({ observedMinorUnits: '0' });
  });
});

describe('late decisions over restored history', () => {
  it('gives no late decision while an on-time payment competes for the held invoice', async () => {
    const { vault } = await profile({ backup: backupOf([linked(P1)]) });
    const lateOther = payment(2, { blockTimestamp: '2500' });
    const onTime = payment(3);
    expect((await vault.proposals([lateOther, onTime])).get(lateOther.id)).toEqual(restoredLink(A));
    await expect(vault.confirmProposal(lateOther, A.invoiceDigest, { current: [lateOther, onTime], acceptLate: true }))
      .rejects.toThrow(/SingleExact/);
  });

  it('accepts the restored payment itself late when the backup holds its link without a decision', async () => {
    const { vault } = await profile({ backup: backupOf([linked(late)]) });
    await vault.confirmProposal(late, A.invoiceDigest, { current: [late], acceptLate: true });
    expect(await stored(vault, late.id)).toMatchObject({
      provenance: 'live-scan', invoiceDigest: A.invoiceDigest, lateAcceptedAt: AT,
    });
  });

  it('does not let a late decision that contradicts the live facts block another late decision', async () => {
    const contradicted = linked({ ...late, amountMinorUnits: '99' }, A, { lateAcceptedAt: AT - 99 });
    const { vault } = await profile({ invoices: [B], backup: backupOf([contradicted], []) });
    await vault.confirmProposal(late, B.invoiceDigest, { current: [late], acceptLate: true });
    expect(await stored(vault, late.id)).toMatchObject({ invoiceDigest: B.invoiceDigest, lateAcceptedAt: AT });
  });

  it('lets the seller confirm another invoice when the restored link contradicts the live facts', async () => {
    const { vault } = await profile({ invoices: [B], backup: backupOf([linked({ ...P1, amountMinorUnits: '99' })], []) });
    await vault.confirmProposal(P1, B.invoiceDigest, { current: [P1] });
    expect((await stored(vault, P1.id))?.invoiceDigest).toBe(B.invoiceDigest);
  });
});

describe('a late link without a decision is the seller\'s annotation', () => {
  const lateDecision = { kind: 'ambiguous' as const, reason: 'late-observation',
    candidates: [expect.objectContaining({ invoiceDigest: A.invoiceDigest }) as unknown] };
  const annotated = { ...late, invoiceDigest: A.invoiceDigest, provenance: 'live-scan' as const };
  const decide = (vault: Vault, record = late, to: RegisteredInvoice = A, current = [record]) =>
    vault.confirmProposal(record, to.invoiceDigest, { current, acceptLate: true });

  it.each([
    ['a save', (vault: Vault) => vault.save(late)],
    ['a scan', (vault: Vault) => vault.observeInvoicePayments([late], undefined, page().value)],
  ])('survives %s, also when the backup predates block times', async (_name, verify) => {
    for (const held of [linked(late), linked(payment(1, { blockTimestamp: undefined }))]) {
      const { vault } = await profile({ backup: backupOf([held]) });
      await verify(vault);
      expect(await stored(vault, late.id)).toEqual(annotated);
      expect(await credited(vault)).toMatchObject({ kind: 'unlinked', observedMinorUnits: '0' });
      expect(await proposalFor(vault, late)).toEqual(lateDecision);
    }
  });

  it('offers the decision for a link the seller made before registering the invoice', async () => {
    const { vault } = await profile();
    await vault.save({ ...late, invoiceDigest: A.invoiceDigest });
    await vault.registerInvoice(A);
    await expect(vault.confirmProposal(late, A.invoiceDigest, { current: [late] })).rejects.toThrow(/SingleExact/);
    await decide(vault);
    expect(await stored(vault, late.id)).toEqual({ ...annotated, lateAcceptedAt: AT });
    expect(await credited(vault)).toMatchObject(paidOnce);
    expect(await proposalFor(vault, late)).toEqual({ kind: 'none' });
    await expect(decide(vault)).rejects.toThrow(/SingleExact/);
  });

  it('names only the linked invoice, even when another open invoice has the same amount', async () => {
    const { vault } = await profile({ invoices: [B], backup: backupOf([linked(late)]) });
    await vault.save(late);
    expect(await proposalFor(vault, late)).toEqual(lateDecision);
    await expect(decide(vault, late, B)).rejects.toThrow(/SingleExact|DifferentInvoiceAnnotation/);
    expect(await stored(vault, late.id)).toEqual(annotated);
  });

  it('offers none while another payment holds the invoice', async () => {
    const { vault } = await profile({ backup: backupOf([linked(late)]) });
    await vault.save(late);
    await vault.save({ ...P2, invoiceDigest: A.invoiceDigest });
    expect(await proposalFor(vault, late)).toEqual({ kind: 'none' });
    await expect(decide(vault)).rejects.toThrow(/SingleExact/);
  });

  it('offers none while an on-time payment competes for the invoice', async () => {
    const { vault } = await profile({ backup: backupOf([linked(late)]) });
    await vault.save(late);
    expect((await vault.proposals([late, P2])).get(late.id)).toEqual({ kind: 'none' });
    await expect(decide(vault, late, A, [late, P2])).rejects.toThrow(/SingleExact/);
  });

  describe('when two late payments are linked to one invoice', () => {
    const second = payment(2, { blockTimestamp: '2600' });
    const offered = async (vault: Vault) => {
      const proposals = await vault.proposals([late, second]);
      return [proposals.get(late.id), proposals.get(second.id)];
    };

    it.each([
      ['restored from a backup', async () => {
        const { vault } = await profile({ backup: backupOf([linked(late), linked(second)]) });
        await vault.observeInvoicePayments([late, second], undefined, page().value);
        return vault;
      }],
      ['linked here before the invoice was registered', async () => {
        const { vault } = await profile();
        await vault.save({ ...late, invoiceDigest: A.invoiceDigest });
        await vault.save({ ...second, invoiceDigest: A.invoiceDigest });
        await vault.registerInvoice(A);
        return vault;
      }],
    ])('offers both and accepts exactly one, %s', async (_name, prepare) => {
      const vault = await prepare();
      expect(await offered(vault)).toEqual([lateDecision, lateDecision]);
      await decide(vault, second, A, [late, second]);
      expect(await offered(vault)).toEqual([{ kind: 'none' }, { kind: 'none' }]);
      await expect(decide(vault, late, A, [late, second])).rejects.toThrow(/SingleExact/);
      expect(await credited(vault)).toMatchObject(paidOnce);
    });

    it('offers the first while the second is still unverified restored history', async () => {
      const { vault } = await profile({ backup: backupOf([linked(late), linked(second)]) });
      await vault.save(late);
      expect((await vault.proposals()).get(late.id)).toMatchObject({ kind: 'ambiguous', reason: 'restored-link-late' });
    });

    it('does not let a late part payment block the full one', async () => {
      const part = payment(2, { blockTimestamp: '2600', amountMinorUnits: '40' });
      const { vault } = await profile({ backup: backupOf([linked(late), linked(part)]) });
      await vault.observeInvoicePayments([late, part], undefined, page().value);
      expect(await proposalFor(vault, late)).toEqual(lateDecision);
      expect(await proposalFor(vault, part)).toEqual({ kind: 'none' });
    });

    it('offers neither while one of them has lost its verification', async () => {
      const { vault } = await profile({ backup: backupOf([linked(late), linked(second)]) });
      await vault.observeInvoicePayments([late, second], undefined, page().value);
      await vault.observeInvoicePayments([{ ...second, evidenceStatus: 'unverified-at-scan' }], undefined, page().value);
      expect((await vault.proposals()).get(late.id)).toEqual({ kind: 'none' });
      await expect(decide(vault)).rejects.toThrow(/SingleExact/);
    });
  });

  describe('a late decision that only a backup holds', () => {
    const decided = backupOf([linked(late, A, { lateAcceptedAt: AT - 99 })]);
    const undecided = backupOf([linked(late)]);

    it('is taken over by the same link that this vault already verified', async () => {
      const { vault } = await profile({ backup: undecided });
      await vault.save(late);
      await restore(vault, decided);
      expect(await stored(vault, late.id)).toEqual({ ...annotated, lateAcceptedAt: AT - 99 });
      expect(await credited(vault)).toMatchObject(paidOnce);
    });

    it('is taken over by restored history before the payment is verified', async () => {
      const { vault } = await profile({ backup: undecided });
      await restore(vault, decided);
      expect(await credited(vault)).toMatchObject({ observedMinorUnits: '0' });
      await vault.save(late);
      expect(await credited(vault)).toMatchObject(paidOnce);
    });

    it('never replaces a decision that this vault already holds', async () => {
      const { vault } = await profile({ backup: decided });
      await vault.save(late);
      await restore(vault, backupOf([linked(late, A, { lateAcceptedAt: AT - 5 })]));
      expect((await stored(vault, late.id))?.lateAcceptedAt).toBe(AT - 99);
    });

    it('is not taken over while another payment linked here holds the invoice', async () => {
      const { vault } = await profile({ backup: undecided });
      await vault.save(late);
      await vault.save({ ...P2, invoiceDigest: A.invoiceDigest });
      await restore(vault, decided);
      expect(await stored(vault, late.id)).toEqual(annotated);
      expect(await credited(vault)).toMatchObject(paidOnce);
    });

    it('is not taken over beside a decision this vault made for another payment', async () => {
      const second = payment(2, { blockTimestamp: '2600' });
      const { vault } = await profile({ backup: backupOf([linked(late), linked(second)]) });
      await vault.observeInvoicePayments([late, second], undefined, page().value);
      await decide(vault, second, A, [late, second]);
      await restore(vault, backupOf([linked(late, A, { lateAcceptedAt: AT - 99 }), linked(second)]));
      expect(await stored(vault, late.id)).toEqual(annotated);
      expect(await credited(vault)).toMatchObject(paidOnce);
    });

    it.each([
      ['after this vault took one from an earlier backup', (vault: Vault) => restore(vault, decided)],
      ['after the seller decided it here', (vault: Vault) => decide(vault, late)],
    ])('does not decide a second saved payment %s', async (_name, decideFirst) => {
      const second = payment(2, { blockTimestamp: '2600' });
      const { vault } = await profile({ backup: undecided });
      await vault.save(late);
      await vault.save(second);
      await decideFirst(vault);
      await restore(vault, backupOf([linked(late), linked(second, A, { lateAcceptedAt: AT - 5 })]));
      expect(await stored(vault, second.id)).toEqual({ ...second, provenance: 'live-scan' });
      expect(await credited(vault)).toMatchObject(paidOnce);
    });

    it('is not taken over for a link to another invoice', async () => {
      const { vault } = await profile();
      await vault.save({ ...late, invoiceDigest: B.invoiceDigest });
      await restore(vault, decided);
      expect(await stored(vault, late.id)).toEqual({ ...late, invoiceDigest: B.invoiceDigest, provenance: 'live-scan' });
    });
  });

  it('offers none for a linked part payment', async () => {
    const part = payment(1, { blockTimestamp: '2500', amountMinorUnits: '40' });
    const { vault } = await profile({ backup: backupOf([linked(part)]) });
    await vault.save(part);
    expect((await stored(vault, part.id))?.invoiceDigest).toBe(A.invoiceDigest);
    expect(await proposalFor(vault, part)).toEqual({ kind: 'none' });
  });
});
