// Regression for bug-hunt R2-9 (REC-P1-04): a manual link to a registered invoice that the payment is on time for must not be
// refused because a different, older same-amount invoice has expired (ADR-0025 section 5: ambiguity is resolved only by
// the manual annotation). The late guard for the linked invoice itself, and for unregistered digests, stays.
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { summarizeInvoicePayments } from './reconciliation-amounts.js';
import {
  createReconciliationApi,
  type ReconciliationRecord,
  type ReconciliationVaultStore,
  type RegisteredInvoice,
} from './reconciliation-portable.js';

const { ReconciliationVault } = createReconciliationApi();
const scope = { sellerKeyId: 'a'.repeat(64), chainId: 84532 };
const SEED = 20261203;

class Store implements ReconciliationVaultStore {
  readonly data = new Map<string, string>();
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

async function unlocked() {
  const vault = new ReconciliationVault(new Store(), scope, () => undefined, () => 10_000_000);
  await vault.unlock(new Uint8Array(32).fill(7));
  return vault;
}

function invoice(n: number, createdAt: number, expiresAt: number): RegisteredInvoice {
  return {
    version: 1, invoiceDigest: `0x${n.toString(16).padStart(64, '0')}`, nonce: n.toString(16).padStart(32, '0'),
    chainId: scope.chainId, asset: 'native', expectedNetMinorUnits: '100', createdAt, expiresAt, registeredAt: 1_000_000,
  };
}

function payment(n: number, blockTimestamp: number): ReconciliationRecord {
  const value = {
    version: 1 as const, ...scope, transactionHash: `0x${n.toString(16).padStart(64, '0')}`,
    blockNumber: String(100 + n), blockHash: `0x${'c'.repeat(64)}`, blockTimestamp: String(blockTimestamp), logIndex: 0,
    stealthAddress: `0x${'d'.repeat(40)}`, asset: 'native', amountMinorUnits: '100', viewTagMatched: true,
    recordedAt: blockTimestamp * 1000, evidenceStatus: 'verified-at-scan' as const,
    evidenceSource: 'verified-router-scan' as const,
  };
  return { ...value, id: `${value.sellerKeyId}:${String(value.chainId)}:${value.transactionHash}:${value.stealthAddress}:${value.blockHash}:0` };
}

describe('R2-9: manual link to an on-time registered invoice', () => {
  it('links an on-time payment to the reissued invoice B although an older same-amount invoice A expired', async () => {
    const vault = await unlocked();
    const expiredA = invoice(1, 1_000, 2_000);
    const reissuedB = invoice(2, 2_100, 5_000);
    await vault.registerInvoice(expiredA);
    await vault.registerInvoice(reissuedB);
    const paid = payment(1, 3_000); // after A expired, before B expires

    expect((await vault.proposals([paid])).get(paid.id)).toMatchObject({ kind: 'ambiguous', reason: 'multiple-invoices' });
    await expect(vault.confirmProposal(paid, reissuedB.invoiceDigest, { current: [paid] })).rejects.toThrow(/SingleExact/);
    // Intended guard stays: a manual link to A itself cannot bypass late acceptance.
    await expect(vault.save({ ...paid, invoiceDigest: expiredA.invoiceDigest })).rejects.toThrow(/SingleExact/);

    await expect(vault.save({ ...paid, invoiceDigest: reissuedB.invoiceDigest })).resolves.toBeUndefined();
    const { records } = await vault.readState();
    expect(records.find((r) => r.id === paid.id)?.invoiceDigest).toBe(reissuedB.invoiceDigest);
    expect(summarizeInvoicePayments(reissuedB, records, scope).kind).toBe('equal');
  });

  it('resolves a new two-invoice ambiguity manually although an older same-amount invoice was paid and linked', async () => {
    const vault = await unlocked();
    const january = invoice(10, 1_000, 2_000);
    await vault.registerInvoice(january);
    const janPayment = payment(10, 1_500);
    await vault.confirmProposal(janPayment, january.invoiceDigest, { current: [janPayment] });

    const febA = invoice(11, 3_000, 6_000);
    const febB = invoice(12, 3_000, 6_000);
    await vault.registerInvoice(febA);
    await vault.registerInvoice(febB);
    const febPayment = payment(11, 4_000);
    expect((await vault.proposals([febPayment])).get(febPayment.id))
      .toMatchObject({ kind: 'ambiguous', reason: 'multiple-invoices' });

    await expect(vault.save({ ...febPayment, invoiceDigest: febA.invoiceDigest })).resolves.toBeUndefined();
    const { records } = await vault.readState();
    expect(summarizeInvoicePayments(febA, records, scope).kind).toBe('equal');
  });

  it('still refuses an unregistered digest when a compatible registered invoice has expired', async () => {
    const vault = await unlocked();
    await vault.registerInvoice(invoice(1, 1_000, 2_000));
    const late = payment(3, 3_000);
    await expect(vault.save({ ...late, invoiceDigest: `0x${'9'.repeat(64)}` })).rejects.toThrow(/SingleExact/);
  });

  it('refuses linking a late payment to a reissue created after it (judged as an unregistered digest)', async () => {
    const vault = await unlocked();
    const expiredA = invoice(50, 1_000, 2_000);
    const reissueC = invoice(51, 4_000, 9_000);
    await vault.registerInvoice(expiredA);
    await vault.registerInvoice(reissueC);
    const late = payment(50, 3_000); // late for A, and before C existed
    expect((await vault.proposals([late])).get(late.id)).toMatchObject({ kind: 'ambiguous', reason: 'late-observation' });
    await expect(vault.save({ ...late, invoiceDigest: reissueC.invoiceDigest })).rejects.toThrow(/SingleExact/);
    expect((await vault.proposals([late])).get(late.id)).toMatchObject({ kind: 'ambiguous', reason: 'late-observation' });
  });

  it('judges lateness with the stored block time when a re-save omits it', async () => {
    const vault = await unlocked();
    const expiredA = invoice(60, 1_000, 2_000);
    await vault.registerInvoice(expiredA);
    const late = payment(60, 3_000);
    await vault.save(late);
    const { blockTimestamp: _omitted, ...withoutTime } = late;
    void _omitted;
    await expect(vault.save({ ...withoutTime, invoiceDigest: expiredA.invoiceDigest })).rejects.toThrow(/SingleExact/);
    expect((await vault.readState()).records.find((r) => r.id === late.id)?.invoiceDigest).toBeUndefined();
  });

  it('judges a link by the named invoice only when the payment does not predate it (any creation times)', async () => {
    const skew = 300; // MATCH_CLOCK_SKEW_MS in seconds
    await fc.assert(fc.asyncProperty(
      fc.integer({ min: 1_000, max: 9_000 }), fc.integer({ min: 1, max: 4_000 }),
      fc.integer({ min: 1_000, max: 9_000 }), fc.integer({ min: 1, max: 4_000 }), fc.integer({ min: 1, max: 14_000 }),
      async (createdA, lifeA, createdB, lifeB, paidAt) => {
        const vault = await unlocked();
        const a = invoice(1, createdA, createdA + lifeA);
        const b = invoice(2, createdB, createdB + lifeB);
        await vault.registerInvoice(a);
        await vault.registerInvoice(b);
        const notBefore = (x: RegisteredInvoice): boolean => paidAt >= x.createdAt - skew;
        const late = (x: RegisteredInvoice): boolean => paidAt >= x.expiresAt;
        const refused = notBefore(b) ? late(b) : late(b) || (notBefore(a) && late(a));
        const outcome = await vault.save({ ...payment(1, paidAt), invoiceDigest: b.invoiceDigest }).then(() => 'linked', () => 'refused');
        expect(outcome).toBe(refused ? 'refused' : 'linked');
      },
    ), { numRuns: 80, seed: SEED });
  });

  it('accepts a manual link exactly when the payment is on time for the linked registered invoice', async () => {
    await fc.assert(fc.asyncProperty(
      fc.integer({ min: 1_000, max: 9_000 }), fc.integer({ min: 1, max: 4_000 }), fc.integer({ min: 1, max: 4_000 }),
      fc.integer({ min: 1, max: 12_000 }),
      async (createdAt, lifeA, lifeB, paidAt) => {
        const vault = await unlocked();
        const a = invoice(1, createdAt, createdAt + lifeA);
        const b = invoice(2, createdAt, createdAt + lifeB);
        await vault.registerInvoice(a);
        await vault.registerInvoice(b);
        const outcome = await vault.save({ ...payment(1, paidAt), invoiceDigest: b.invoiceDigest }).then(() => 'linked', () => 'refused');
        // Only B's own expiry decides; A's expiry is irrelevant to a link that names B.
        expect(outcome).toBe(paidAt < b.expiresAt ? 'linked' : 'refused');
      },
    ), { numRuns: 60, seed: SEED });
  });

  it('links an unregistered digest when the expired invoice already has its own payment', async () => {
    const vault = await unlocked();
    const january = invoice(70, 1_000, 2_000);
    await vault.registerInvoice(january);
    const janPayment = payment(70, 1_500);
    await vault.confirmProposal(janPayment, january.invoiceDigest, { current: [janPayment] });
    const febPayment = payment(71, 3_000);
    await expect(vault.save({ ...febPayment, invoiceDigest: `0x${'8'.repeat(64)}` })).resolves.toBeUndefined();
  });
});

describe('REC-P1-04: an expired invoice paid more than once after its expiry', () => {
  const expired = invoice(80, 1_000, 2_000);
  const first = payment(80, 3_000);
  const second = payment(81, 3_100);

  it('offers late acceptance for each verified late payment and credits exactly one', async () => {
    const vault = await unlocked();
    await vault.registerInvoice(expired);
    await vault.observeInvoicePayments([first, second]);
    const current = [first, second];
    const before = await vault.proposals(current);
    for (const paid of current) expect(before.get(paid.id)).toMatchObject({ kind: 'ambiguous', reason: 'late-observation' });
    // Neither a normal confirmation nor a manual link may skip the late decision.
    await expect(vault.confirmProposal(second, expired.invoiceDigest, { current })).rejects.toThrow(/SingleExact/);
    await expect(vault.save({ ...second, invoiceDigest: expired.invoiceDigest })).rejects.toThrow(/SingleExact/);

    await vault.confirmProposal(second, expired.invoiceDigest, { current, acceptLate: true });
    const { records } = await vault.readState();
    expect(records).toHaveLength(2);
    expect(records.find((r) => r.id === second.id)).toMatchObject({ invoiceDigest: expired.invoiceDigest, lateAcceptedAt: 10_000_000 });
    expect(records.find((r) => r.id === first.id)).not.toHaveProperty('invoiceDigest');
    expect(summarizeInvoicePayments(expired, records, scope).kind).toBe('equal');
    // The other payment stays visible and cannot be credited to the same invoice.
    expect((await vault.proposals(current)).get(first.id)).toEqual({ kind: 'none' });
    await expect(vault.confirmProposal(first, expired.invoiceDigest, { current, acceptLate: true })).rejects.toThrow(/SingleExact/);
  });

  it('is not blocked by a late payment through a smart wallet, which a scan can never verify', async () => {
    const vault = await unlocked();
    await vault.registerInvoice(expired);
    const claimed = { ...first, evidenceStatus: 'unverified-at-scan' as const, evidenceSource: 'router-scan-candidate' as const };
    const current = [claimed, second];
    await vault.observeInvoicePayments(current);
    expect((await vault.proposals(current)).get(second.id)).toMatchObject({ kind: 'ambiguous', reason: 'late-observation' });
    await vault.confirmProposal(second, expired.invoiceDigest, { current, acceptLate: true });
    const { records } = await vault.readState();
    expect(records.find((r) => r.id === claimed.id)).not.toHaveProperty('invoiceDigest');
    expect(summarizeInvoicePayments(expired, records, scope).kind).toBe('equal');
  });

  it('keeps the late payment under review while a payment that lost its verification competes', async () => {
    const vault = await unlocked();
    await vault.registerInvoice(expired);
    await vault.observeInvoicePayments([first, second]);
    await vault.quarantineInvoicePayments(BigInt(first.blockNumber));
    const current = [{ ...first, evidenceStatus: 'unverified-at-scan' as const }, payment(84, 3_300)];
    expect((await vault.proposals(current)).get(current[1]!.id)).toMatchObject({ kind: 'ambiguous', reason: 'multiple-payments' });
  });

  it('keeps an on-time payment under review while a late one competes for the invoice', async () => {
    const vault = await unlocked();
    await vault.registerInvoice(expired);
    const onTime = payment(82, 1_500);
    const current = [first, onTime];
    await vault.observeInvoicePayments(current);
    expect((await vault.proposals(current)).get(onTime.id)).toMatchObject({ kind: 'ambiguous', reason: 'multiple-payments' });
    await expect(vault.confirmProposal(onTime, expired.invoiceDigest, { current })).rejects.toThrow(/SingleExact/);
  });

  it.each([
    ['an on-time payment', payment(82, 1_500)],
    ['a payment that is not final yet', { ...payment(83, 3_200), evidenceStatus: 'pending-at-scan' as const, evidenceSource: 'router-scan-candidate' as const }],
  ])('keeps the late payment under review while %s competes for the invoice', async (_name, rival) => {
    const vault = await unlocked();
    await vault.registerInvoice(expired);
    const current = [first, rival];
    await vault.observeInvoicePayments(current);
    expect((await vault.proposals(current)).get(first.id)).toMatchObject({ kind: 'ambiguous', reason: 'multiple-payments' });
    await expect(vault.confirmProposal(first, expired.invoiceDigest, { current, acceptLate: true })).rejects.toThrow(/SingleExact/);
  });
});

describe('REC-P1-07: a saved payment without a registered invoice whose block was replaced', () => {
  const paid = payment(90, 3_000);
  const height = BigInt(paid.blockNumber);
  const rescan = (hash: string) => ({ from: height, through: height + 99n, canonicalHash: () => Promise.resolve(hash) });

  it('is invalidated by a rescan that no longer finds it, not left as verified', async () => {
    const vault = await unlocked();
    await vault.save(paid);
    await vault.observeInvoicePayments([], undefined, rescan(`0x${'b'.repeat(64)}`));
    expect(await vault.read()).toMatchObject([{ id: paid.id, evidenceStatus: 'invalidated-after-reorg' }]);
    await expect(vault.save(paid)).rejects.toThrow(/InvalidatedByAReorg/);
  });

  it('is left alone while its block is unchanged or cannot be read', async () => {
    const vault = await unlocked();
    await vault.save(paid);
    await vault.observeInvoicePayments([], undefined, rescan(paid.blockHash));
    await vault.observeInvoicePayments([], undefined, { ...rescan(''), canonicalHash: () => Promise.reject(new Error('offline')) });
    expect(await vault.read()).toMatchObject([{ id: paid.id, evidenceStatus: 'verified-at-scan' }]);
  });
});
