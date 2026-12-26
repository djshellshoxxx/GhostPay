import { describe, expect, it } from 'vitest';
import type { ReconciliationRecord, RegisteredInvoice } from './portable.js';
import { MemoryCasStore, openVault, scope } from './reconciliation-receipts.testutil.js';

const invoice: RegisteredInvoice = {
  version: 1,
  invoiceDigest: `0x${'b'.repeat(64)}`,
  nonce: 'c'.repeat(32),
  chainId: scope.chainId,
  asset: 'native',
  expectedNetMinorUnits: '100',
  createdAt: 1_000,
  expiresAt: 2_000,
  registeredAt: 1_000_000,
};
const blockHash = `0x${'8'.repeat(64)}`;

function observation(index: number, amountMinorUnits: string): ReconciliationRecord {
  const transactionHash = `0x${index.toString(16).padStart(64, '0')}`;
  const stealthAddress = `0x${(index + 1).toString(16).padStart(40, '0')}`;
  return {
    version: 1,
    ...scope,
    transactionHash,
    blockNumber: '100',
    blockHash,
    logIndex: index,
    stealthAddress,
    asset: 'native',
    amountMinorUnits,
    viewTagMatched: true,
    blockTimestamp: '1500',
    recordedAt: 1_700_000_000_000,
    evidenceStatus: 'verified-at-scan',
    evidenceSource: 'verified-router-scan',
    id: `${scope.sellerKeyId}:${scope.chainId}:${transactionHash}:${stealthAddress}:${blockHash}:${index}`,
  };
}

const many = (count: number, amount: string): ReconciliationRecord[] =>
  Array.from({ length: count }, (_, index) => observation(index, amount));

describe('ReconciliationVault.proposals observation cap', () => {
  it('accepts more than 2,000 current observations and refuses more than 20,000', async () => {
    const vault = await openVault(new MemoryCasStore(), { now: () => 1_700_000_000_000 });
    await vault.registerInvoice(invoice);

    const exact = observation(2_000, '100');
    const result = await vault.proposals([...many(2_000, '1'), exact]);
    expect(result.get(exact.id)).toMatchObject({ kind: 'exact', invoice: { invoiceDigest: invoice.invoiceDigest } });

    await expect(vault.proposals(many(20_001, '1'))).rejects.toMatchObject({
      translation: { key: 'error.reconciliationVault.currentReconciliationObservationsExceedTheirSafetyLimit' },
    });
  });
});
