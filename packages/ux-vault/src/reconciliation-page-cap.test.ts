import { describe, expect, it } from 'vitest';
import type { ReconciliationRecord, RegisteredInvoice } from './portable.js';
import { MemoryCasStore, openVault, scope } from './reconciliation-receipts.testutil.js';

const invoice: RegisteredInvoice = {
  version: 1, invoiceDigest: `0x${'b'.repeat(64)}`, nonce: 'c'.repeat(32), chainId: scope.chainId, asset: 'native',
  expectedNetMinorUnits: '100', createdAt: 1_000, expiresAt: 2_000, registeredAt: 1_000_000,
};
const blockHash = `0x${'8'.repeat(64)}`;
const page = { from: 1n, through: 1_000n, canonicalHash: () => Promise.resolve(blockHash) };

function observation(index: number, amountMinorUnits: string, blockTimestamp = '1500'): ReconciliationRecord {
  const transactionHash = `0x${index.toString(16).padStart(64, '0')}`;
  const stealthAddress = `0x${(index + 1).toString(16).padStart(40, '0')}`;
  return {
    version: 1, ...scope, transactionHash, blockNumber: '100', blockHash, logIndex: index, stealthAddress,
    asset: 'native', amountMinorUnits, viewTagMatched: true, blockTimestamp, recordedAt: 1_700_000_000_000,
    evidenceStatus: 'verified-at-scan', evidenceSource: 'verified-router-scan',
    id: `${scope.sellerKeyId}:${scope.chainId}:${transactionHash}:${stealthAddress}:${blockHash}:${index}`,
  };
}
const many = (count: number, amount: string, timestamp?: string): ReconciliationRecord[] =>
  Array.from({ length: count }, (_, index) => observation(index, amount, timestamp));

async function vaultWithInvoice() {
  const vault = await openVault(new MemoryCasStore(), { now: () => 1_700_000_000_000 });
  await vault.registerInvoice(invoice);
  return vault;
}

describe('one scanned page with more payments than the vault may store', () => {
  it('accepts unrelated payments above the storage cap and still records the related late one', async () => {
    const vault = await vaultWithInvoice();
    const late = observation(9_999, '100', '2500');
    await vault.observeInvoicePayments([...many(9_999, '1'), late], undefined, page);
    expect((await vault.readState()).records.map((record) => record.id)).toEqual([late.id]);
  });

  it('still withholds credit for a contradiction found past the old cap', async () => {
    const vault = await vaultWithInvoice();
    const saved = observation(9_000, '100');
    await vault.save(saved);
    const values = [...many(2_500, '1'), saved, { ...saved, blockTimestamp: '1600' }];
    await expect(vault.observeInvoicePayments(values, undefined, page)).rejects.toMatchObject({
      translation: { key: 'error.reconciliationVault.onlyACurrentVerifiedScanObservationCanBeSaved' },
    });
    expect((await vault.readState()).records[0]?.evidenceStatus).toBe('unverified-at-scan');
  });

  it('lets the seller decide about a payment while the scan holds thousands of unrelated ones', async () => {
    const vault = await vaultWithInvoice();
    const late = observation(19_999, '100', '2500');
    const current = [...many(19_999, '1'), late];
    await vault.confirmProposal(late, invoice.invoiceDigest, { current, acceptLate: true });
    expect(await vault.read()).toMatchObject([{ id: late.id, invoiceDigest: invoice.invoiceDigest, lateAcceptedAt: 1_700_000_000_000 }]);

    const exact = await vaultWithInvoice();
    const onTime = observation(5_000, '100');
    await exact.confirmProposal(onTime, invoice.invoiceDigest, { current: [...many(5_000, '1'), onTime] });
    expect(await exact.read()).toMatchObject([{ id: onTime.id, invoiceDigest: invoice.invoiceDigest }]);

    await expect((await vaultWithInvoice()).confirmProposal(late, invoice.invoiceDigest, { current: many(20_001, '1'), acceptLate: true }))
      .rejects.toMatchObject({ translation: { key: 'error.reconciliationVault.currentReconciliationObservationsExceedTheirSafetyLimit' } });
  });

  it('refuses more observations than one scan can return, and never stores more than the storage cap', async () => {
    const vault = await vaultWithInvoice();
    await expect(vault.observeInvoicePayments(many(10_001, '1'), undefined, page)).rejects.toMatchObject({
      translation: { key: 'error.reconciliationVault.currentReconciliationObservationsExceedTheirSafetyLimit' },
    });
    await expect(vault.observeInvoicePayments(many(2_001, '100', '2500'), undefined, page)).rejects.toMatchObject({
      translation: { key: 'error.reconciliationVault.invalidReconciliationDocumentOrRecordLimit' },
    });
    expect((await vault.readState()).records).toEqual([]);
  });

  it('keeps an unproven invoice-priced payment but not the unrelated ones batched with it', async () => {
    const vault = await vaultWithInvoice();
    const transactionHash = `0x${'7'.repeat(64)}`;
    const batch = many(100, '1').map((record, index): ReconciliationRecord => ({
      ...record, transactionHash, amountMinorUnits: index === 0 ? '100' : '1',
      evidenceStatus: 'unverified-at-scan', evidenceSource: 'router-scan-candidate',
      id: `${scope.sellerKeyId}:${scope.chainId}:${transactionHash}:${record.stealthAddress}:${blockHash}:${index}`,
    }));
    await vault.observeInvoicePayments(batch, undefined, page);
    const { records } = await vault.readState();
    expect(records.map((record) => [record.id, record.evidenceStatus])).toEqual([[batch[0]?.id, 'unverified-at-scan']]);
  });
});
