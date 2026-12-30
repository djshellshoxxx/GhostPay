// GP-1230-RECONRESTORE hardening: the reorg cutoff still covers records whose tombstones did not fit, only a string is
// accepted as a canonical block hash, and a newer envelope is named as newer. Synthetic data only.
import { describe, expect, it } from 'vitest';
import type { ReconciliationRecord } from './reconciliation-portable.js';
import {
  MemoryCasStore, api, emptyDocument, encryptDocument, hex64, openVault, scope,
} from './reconciliation-receipts.testutil.js';

const AT = 1_700_000_000_000;
const STEALTH = `0x${'66'.repeat(20)}`;
function payment(n: number, blockNumber: string, blockHash: string, recordedAt: number): ReconciliationRecord {
  return {
    version: 1, ...scope, transactionHash: hex64(n), blockNumber, blockHash, blockTimestamp: '1500', logIndex: 0,
    stealthAddress: STEALTH, asset: 'native', amountMinorUnits: '100', viewTagMatched: true, recordedAt,
    evidenceStatus: 'verified-at-scan', evidenceSource: 'verified-router-scan',
    id: `${scope.sellerKeyId}:${String(scope.chainId)}:${hex64(n)}:${STEALTH}:${blockHash}:0`,
  };
}

describe('reorg and envelope hardening', () => {
  it('widens the cutoff so an observation whose tombstone did not fit cannot be restored as history', async () => {
    const vault = await openVault(new MemoryCasStore(), { now: () => AT });
    // One more orphan than tombstones fit; the one left out was recorded by a clock ahead of this device.
    const orphans = Array.from({ length: 2_001 }, (_, n) =>
      payment(0x1000 + n, '101', hex64(0xdead), n === 2_000 ? AT + 60_000 : AT - 1_000));
    await expect(vault.invalidateFrom(101n, orphans, () => Promise.resolve(hex64(0xc000)))).rejects.toThrow(/reorgInvalidationWasSaved/);
    const dropped = orphans[2_000]!;
    const backup = encryptDocument(emptyDocument({ records: [{ ...dropped, provenance: 'live-scan' }] }));
    await vault.activateImport(await vault.previewImport(backup));
    expect(await vault.read()).toMatchObject([{ id: dropped.id, evidenceStatus: 'invalidated-after-reorg' }]);
  });

  it('does not take a non-string answer as proof that a block was replaced', async () => {
    const vault = await openVault(new MemoryCasStore(), { now: () => AT });
    const paid = payment(1, '100', hex64(0xb000), AT - 1_000);
    await vault.save({ ...paid, invoiceDigest: hex64(0xa001) });
    // A String object passes a pattern test but is not a string.
    const boxed = Object(hex64(0xc000)) as string;
    await vault.observeInvoicePayments([], undefined, { from: 100n, through: 100n, canonicalHash: () => Promise.resolve(boxed) });
    expect(await vault.read()).toMatchObject([{ id: paid.id, evidenceStatus: 'unverified-at-scan' }]);
    await vault.observeInvoicePayments([paid]);
    expect(await vault.read()).toMatchObject([{ id: paid.id, evidenceStatus: 'verified-at-scan' }]);
  });

  it('names a newer envelope as newer even when its field set changed', () => {
    const newer = JSON.stringify({ format: 'ghostpay-reconciliation', version: 2, payload: 'synthetic' });
    expect(() => api.inspectReconciliationEnvelope(newer)).toThrow(/ANewerGhostPay/);
  });
});
