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

function rec(n: number): ReconciliationRecord {
  const transactionHash = `0x${n.toString(16).padStart(64, '0')}`;
  return {
    version: 1, ...scope, transactionHash, blockHash: BLOCK, blockNumber: '120', blockTimestamp: String(NOW + 60),
    stealthAddress: ADDRESS, logIndex: n, asset: invoice.asset, amountMinorUnits: invoice.expectedNetMinorUnits,
    viewTagMatched: true, recordedAt: (NOW + 60) * 1000, evidenceStatus: 'verified-at-scan', evidenceSource: 'verified-router-scan',
    id: `${scope.sellerKeyId}:${String(scope.chainId)}:${transactionHash}:${ADDRESS}:${BLOCK}:${String(n)}`,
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
async function unlocked(): Promise<ReconciliationVault> {
  const vault = new ReconciliationVault(new Store(), scope, () => undefined, () => (NOW + 120) * 1000);
  await vault.unlock(new Uint8Array(32).fill(7));
  return vault;
}
/** A fresh profile holding only a restored backup in which payment 1 belongs to the invoice. */
async function restored(): Promise<ReconciliationVault> {
  const source = await unlocked();
  await source.registerInvoice(invoice);
  await source.confirmProposal(rec(1), invoice.invoiceDigest, { current: [rec(1)] });
  const vault = await unlocked();
  await vault.activateImport(await vault.previewImport(await source.exportEncrypted()));
  return vault;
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
