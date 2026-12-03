// Regression for bug-hunt R2-9: a manual link to a registered invoice that the payment is on time for must not be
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

  it('lets an unregistered digest annotate a payment when the only compatible expired invoice is already linked', async () => {
    const vault = await unlocked();
    const january = invoice(20, 1_000, 2_000);
    await vault.registerInvoice(january);
    const janPayment = payment(20, 1_500);
    await vault.confirmProposal(janPayment, january.invoiceDigest, { current: [janPayment] });
    // A later same-amount payment for an invoice issued outside this vault (not registered here).
    const later = payment(21, 3_000);
    const external = `0x${'7'.repeat(64)}`;
    await expect(vault.save({ ...later, invoiceDigest: external })).resolves.toBeUndefined();
    const { records } = await vault.readState();
    expect(records.find((r) => r.id === later.id)?.invoiceDigest).toBe(external);
    // January stays paid by its own payment only.
    expect(summarizeInvoicePayments(january, records, scope).kind).toBe('equal');
  });

  it('still refuses that unregistered digest while the expired compatible invoice is unclaimed', async () => {
    const vault = await unlocked();
    await vault.registerInvoice(invoice(30, 1_000, 2_000));
    await expect(vault.save({ ...payment(31, 3_000), invoiceDigest: `0x${'7'.repeat(64)}` })).rejects.toThrow(/SingleExact/);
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
});
