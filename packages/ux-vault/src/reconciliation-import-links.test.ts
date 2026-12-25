// REC-P1-07, backup round trip: a backup's invoice link must survive whichever comes first, the restore or a new scan.
// Without it the payment looks unclaimed and is offered as the exact payment of another invoice. Synthetic data only.
import { describe, expect, it } from 'vitest';
import type { ReconciliationRecord, RegisteredInvoice } from './portable.js';
import { summarizeInvoicePayments } from './reconciliation-amounts.js';
import { hex64, MemoryCasStore, openVault, scope } from './reconciliation-receipts.testutil.js';

const AT = 1_700_000_000_000;
const invoice = (n: number): RegisteredInvoice => ({
  version: 1, invoiceDigest: hex64(0xa000 + n), nonce: n.toString(16).padStart(32, '0'), chainId: scope.chainId,
  asset: 'native', expectedNetMinorUnits: '100', createdAt: 1_000, expiresAt: 2_000, registeredAt: AT,
});
const A = invoice(1);
const B = invoice(2);

function payment(n = 1, blockTimestamp = '1500', amountMinorUnits = '100'): ReconciliationRecord {
  const stealthAddress = `0x${'66'.repeat(20)}`;
  return {
    version: 1, ...scope, transactionHash: hex64(n), blockNumber: '100', blockHash: hex64(0xb000), blockTimestamp, logIndex: 0,
    stealthAddress, asset: 'native', amountMinorUnits, viewTagMatched: true, recordedAt: AT,
    evidenceStatus: 'verified-at-scan', evidenceSource: 'verified-router-scan',
    id: `${scope.sellerKeyId}:${String(scope.chainId)}:${hex64(n)}:${stealthAddress}:${hex64(0xb000)}:0`,
  };
}
const part = (n: number, amount: string): ReconciliationRecord => payment(n, '1500', amount);
type Vault = Awaited<ReturnType<typeof openVault>>;
const fresh = (): Promise<Vault> => openVault(new MemoryCasStore(), { now: () => AT });
const restore = async (vault: Vault, backup: string): Promise<void> => { await vault.activateImport(await vault.previewImport(backup)); };

/** A backup in which `paid` belongs to invoice A, accepted late when it is late. */
async function linkedBackup(paid = payment(), acceptLate = false): Promise<string> {
  const source = await fresh();
  await source.registerInvoice(A);
  await source.confirmProposal(paid, A.invoiceDigest, { current: [paid], acceptLate });
  return source.exportEncrypted();
}

describe('restoring a backup over a payment that is already saved', () => {
  it('takes over the link, so the payment is not offered for another invoice', async () => {
    const vault = await fresh();
    await vault.registerInvoice(B);
    await vault.save(payment());
    await restore(vault, await linkedBackup());
    expect(await vault.read()).toMatchObject([{ id: payment().id, invoiceDigest: A.invoiceDigest, evidenceStatus: 'verified-at-scan' }]);
    expect((await vault.proposals()).get(payment().id)).toEqual({ kind: 'none' });
    await expect(vault.confirmProposal(payment(), B.invoiceDigest)).rejects.toThrow();
  });

  it('takes over the link of a newer backup restored after an older one', async () => {
    const source = await fresh();
    await source.save(payment());
    const older = await source.exportEncrypted();
    const vault = await fresh();
    await restore(vault, older);
    await restore(vault, await linkedBackup());
    expect(await vault.read()).toMatchObject([{ invoiceDigest: A.invoiceDigest }]);
  });

  it('keeps the seller\'s late decision with the link', async () => {
    const late = payment(1, '2500');
    const vault = await fresh();
    await vault.save(late);
    await restore(vault, await linkedBackup(late, true));
    expect(await vault.read()).toMatchObject([{ invoiceDigest: A.invoiceDigest, lateAcceptedAt: AT }]);
  });

  it('keeps a different local link', async () => {
    const vault = await fresh();
    await vault.registerInvoice(B);
    await vault.confirmProposal(payment(), B.invoiceDigest);
    await restore(vault, await linkedBackup());
    expect(await vault.read()).toMatchObject([{ invoiceDigest: B.invoiceDigest }]);
  });

  it('does not credit an invoice twice when another payment already holds it here', async () => {
    const vault = await fresh();
    await vault.registerInvoice(A);
    await vault.confirmProposal(payment(2), A.invoiceDigest);
    await vault.save(payment());
    await restore(vault, await linkedBackup());
    expect((await vault.read()).filter((r) => r.invoiceDigest === A.invoiceDigest).map((r) => r.id)).toEqual([payment(2).id]);
  });

  it.each([
    ['both parts', [1, 2]],
    ['only the first part', [1]],
    ['only the second part', [2]],
  ])('keeps every link of an invoice paid in two parts with %s scanned first', async (_name, scanned) => {
    const parts = [part(1, '60'), part(2, '40')] as const;
    const source = await fresh();
    await source.registerInvoice(A);
    for (const paid of parts) await source.save({ ...paid, invoiceDigest: A.invoiceDigest });
    const vault = await fresh();
    const other: RegisteredInvoice = { ...B, expectedNetMinorUnits: '40' };
    await vault.registerInvoice(other);
    for (const n of scanned) await vault.save(parts[n - 1]!);
    await restore(vault, await source.exportEncrypted());
    expect((await vault.read()).map((r) => r.invoiceDigest)).toEqual([A.invoiceDigest, A.invoiceDigest]);
    await expect(vault.confirmProposal(parts[1], other.invoiceDigest)).rejects.toThrow();
    for (const paid of parts) await vault.save(paid);
    expect(summarizeInvoicePayments(A, await vault.read(), scope)).toMatchObject({ kind: 'equal' });
  });

  it('leaves a late payment open for the seller\'s decision when the backup linked it without one', async () => {
    const late = payment(1, '2500');
    const source = await fresh();
    await source.save({ ...late, invoiceDigest: A.invoiceDigest }); // A is not registered there, so its expiry was unknown
    const backup = await source.exportEncrypted();
    const vault = await fresh();
    await vault.registerInvoice(A);
    await vault.save(late);
    await restore(vault, backup);
    expect((await vault.read())[0]!.invoiceDigest).toBeUndefined();
    await vault.confirmProposal(late, A.invoiceDigest, { current: [late], acceptLate: true });
    expect(await vault.read()).toMatchObject([{ invoiceDigest: A.invoiceDigest, lateAcceptedAt: AT }]);
  });

  it('takes over the link of a payment that a reorg moved to another block before the restore', async () => {
    const moved = payment();
    const orphan: ReconciliationRecord = { ...moved, blockHash: hex64(0xdead), id: moved.id.replace(hex64(0xb000), hex64(0xdead)) };
    const vault = await fresh();
    await vault.registerInvoice(A);
    await vault.registerInvoice(B);
    await vault.confirmProposal(orphan, A.invoiceDigest).catch(() => vault.save({ ...orphan, invoiceDigest: A.invoiceDigest }));
    await vault.invalidateFrom(100n, [], () => Promise.resolve(moved.blockHash));
    await vault.save(moved);
    await restore(vault, await linkedBackup(moved));
    expect((await vault.read()).find((r) => r.id === moved.id)).toMatchObject({ invoiceDigest: A.invoiceDigest, evidenceStatus: 'verified-at-scan' });
    expect((await vault.proposals()).get(moved.id)).toEqual({ kind: 'none' });
  });

  it('does not take over a late decision for a payment that was never verified here', async () => {
    const late = payment(1, '2500');
    const vault = await fresh();
    await vault.registerInvoice(A);
    await vault.observeInvoicePayments([{ ...late, evidenceStatus: 'unverified-at-scan', evidenceSource: 'router-scan-candidate' }]);
    await restore(vault, await linkedBackup(late, true));
    const [kept] = await vault.read();
    expect(kept).toMatchObject({ evidenceStatus: 'unverified-at-scan' });
    expect(kept!.invoiceDigest).toBeUndefined();
    expect(kept!.lateAcceptedAt).toBeUndefined();
  });

  it('changes no saved payment once the reorg history is full and the vault is read-only', async () => {
    const vault = await fresh();
    await vault.save(payment());
    const orphans = Array.from({ length: 2_001 }, (_, n): ReconciliationRecord => {
      const p = payment(0x1000 + n);
      return { ...p, blockNumber: '101', blockHash: hex64(0xdead), id: p.id.replace(hex64(0xb000), hex64(0xdead)) };
    });
    await vault.invalidateFrom(101n, orphans, () => Promise.resolve(hex64(0xc000))).catch(() => undefined); // reports the full history
    expect((await vault.readState()).readOnly).toBe(true);
    const before = await vault.read();
    await restore(vault, await linkedBackup());
    expect(await vault.read()).toEqual(before);
  });

  it('does not take over a link for other facts, or for a payment that a reorg removed', async () => {
    const other = await fresh();
    await other.save({ ...payment(), amountMinorUnits: '99' });
    await restore(other, await linkedBackup());
    expect((await other.read())[0]!.invoiceDigest).toBeUndefined();

    const reorged = await fresh();
    await reorged.save(payment());
    await reorged.invalidateFrom(100n, [], () => Promise.resolve(hex64(0xc000)));
    await restore(reorged, await linkedBackup());
    const [gone] = await reorged.read();
    expect(gone).toMatchObject({ evidenceStatus: 'invalidated-after-reorg' });
    expect(gone!.invoiceDigest).toBeUndefined();
  });
});
