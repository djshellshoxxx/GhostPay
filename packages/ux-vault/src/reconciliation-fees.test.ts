import { encodeMetaAddress, generateKeySet } from '@ghostpay/core-crypto';
import { createInvoice, type Invoice } from '@ghostpay/invoice-schema';
import { describe, expect, it } from 'vitest';
import { summarizeInvoicePayments } from './reconciliation-amounts.js';
import {
  createReconciliationApi,
  type ReconciliationRecord,
  type ReconciliationVaultStore,
} from './reconciliation-portable.js';

// Independent forward contract arithmetic; expectations never call grossForNet/routerNet.
const MAX_GROSS = ((1n << 256n) - 1n) / 25n;
const contractNet = (gross: bigint): bigint => gross - gross / 400n;
const MAX_NET = contractNet(MAX_GROSS);
const THRESHOLDS = [1n, 398n, 399n, 400n, 401n, 797n, 798n, 799n, 800n];
const NOW = 1_800_000_000;
const TOKEN = '0x036cbd53842c5426634e7929541ec2318f3dcf7e';
const metaAddress = encodeMetaAddress(generateKeySet());
const scope = { sellerKeyId: 'a'.repeat(64), chainId: 84532 };
const api = createReconciliationApi();
const policies = ['payer_pays', 'seller_pays'] as const;
const assets = ['native', TOKEN] as const;

function invoiceFor(amount: bigint, feePolicy: Invoice['feePolicy'], token: string): Invoice {
  return createInvoice({
    chainId: scope.chainId, metaAddress, token, feePolicy,
    fiat: { currency: 'USD', minorUnits: '0' },
    amountPolicy: { mode: 'fixed_token', tokenAmount: amount.toString() },
    quote: { source: 'seller:fixed', timestamp: NOW, expiresAt: NOW + 600, maxSlippageBps: 50 },
    expiresAt: NOW + 3600, lineItems: [], tax: { rateBps: 0, minorUnits: '0' },
    signer: '0279be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798',
  });
}

class Store implements ReconciliationVaultStore {
  readonly data = new Map<string, string>();
  read(key: string): Promise<string | null> { return Promise.resolve(this.data.get(key) ?? null); }
  compareAndSwap(key: string, expected: string | null, next: string, guard: () => void): Promise<boolean> {
    guard();
    if ((this.data.get(key) ?? null) !== expected) return Promise.resolve(false);
    this.data.set(key, next);
    return Promise.resolve(true);
  }
}

function record(amount: bigint, asset: string, n: number): ReconciliationRecord {
  const transactionHash = `0x${n.toString(16).padStart(64, '0')}`;
  const stealthAddress = `0x${'b'.repeat(40)}`;
  const blockHash = `0x${'c'.repeat(64)}`;
  return {
    version: 1, ...scope,
    id: `${scope.sellerKeyId}:${String(scope.chainId)}:${transactionHash}:${stealthAddress}:${blockHash}:0`,
    transactionHash, stealthAddress, blockHash, blockNumber: '100', blockTimestamp: String(NOW + 60),
    logIndex: 0, asset, amountMinorUnits: amount.toString(), viewTagMatched: true,
    recordedAt: (NOW + 120) * 1000,
    evidenceStatus: 'verified-at-scan', evidenceSource: 'verified-router-scan',
  };
}

describe.each(policies)('fee-boundary reconciliation for %s', (feePolicy) => {
  describe.each(assets)('asset %s', (asset) => {
    const maximum = feePolicy === 'payer_pays' ? MAX_NET : MAX_GROSS;
    it.each([...THRESHOLDS, maximum - 1n, maximum])('registers exact expected net for %s base units', (amount) => {
      const registration = api.registrationFromInvoice(invoiceFor(amount, feePolicy, asset), NOW * 1000);
      const expectedNet = feePolicy === 'payer_pays' ? amount : contractNet(amount);
      expect(registration.expectedNetMinorUnits).toBe(expectedNet.toString());
      expect(registration.asset).toBe(asset);
      const payment = record(expectedNet, asset, 1);
      expect(api.proposeInvoiceMatch(payment, [registration], [payment])).toEqual({ kind: 'exact', invoice: registration });
      const tooMuch = record(expectedNet + 1n, asset, 1);
      expect(api.proposeInvoiceMatch(tooMuch, [registration], [tooMuch])).toEqual({ kind: 'none' });
      if (expectedNet > 1n) {
        const tooLittle = record(expectedNet - 1n, asset, 1);
        expect(api.proposeInvoiceMatch(tooLittle, [registration], [tooLittle])).toEqual({ kind: 'none' });
      }
    });

    it('rejects the next unrepresentable amount before registering it', () => {
      expect(() => api.registrationFromInvoice(invoiceFor(maximum + 1n, feePolicy, asset), NOW * 1000))
        .toThrow(/invalidRegisteredInvoiceAmount/);
    });

    it('restores maximum-amount encrypted records without upgrading imported history to payment evidence', async () => {
      const invoice = api.registrationFromInvoice(invoiceFor(maximum, feePolicy, asset), NOW * 1000);
      const expectedNet = feePolicy === 'payer_pays' ? maximum : contractNet(maximum);
      const sourceStore = new Store();
      const source = new api.ReconciliationVault(sourceStore, scope, () => undefined, () => (NOW + 120) * 1000);
      await source.unlock(new Uint8Array(32).fill(7));
      await source.registerInvoice(invoice);
      await source.save({ ...record(expectedNet, asset, 1), invoiceDigest: invoice.invoiceDigest });
      const encrypted = await source.exportEncrypted();
      expect(encrypted).not.toContain(expectedNet.toString());
      expect(encrypted).not.toContain(invoice.invoiceDigest);
      source.lock();

      const recovered = new api.ReconciliationVault(new Store(), scope, () => undefined, () => (NOW + 120) * 1000);
      await recovered.unlock(new Uint8Array(32).fill(7));
      const preview = await recovered.previewImport(encrypted);
      expect(preview).toMatchObject({ recordCount: 1, invoiceCount: 1, readOnly: false });
      await recovered.activateImport(preview);
      const restored = await recovered.readState();
      expect(restored.invoices).toEqual([invoice]);
      expect(restored.records).toMatchObject([{ amountMinorUnits: expectedNet.toString(), provenance: 'imported-history' }]);
      expect(summarizeInvoicePayments(invoice, restored.records, scope)).toMatchObject({ kind: 'unlinked', observationCount: 0 });
      expect((await recovered.proposals()).get(restored.records[0]!.id)).toEqual({ kind: 'none' });

      // The restored link provisionally holds the invoice: a different payment cannot take it, and nothing is credited.
      const current = record(expectedNet, asset, 2);
      expect((await recovered.proposals([current])).get(current.id)).toEqual({ kind: 'ambiguous', candidates: [invoice], reason: 'restored-link' });
      await expect(recovered.confirmProposal(current, invoice.invoiceDigest, { current: [current] }))
        .rejects.toThrow('error.reconciliationVault.thisPaymentNoLongerHasASingleExactInvoiceMatch');
      expect(summarizeInvoicePayments(invoice, (await recovered.readState()).records, scope)).toMatchObject({ kind: 'unlinked', observationCount: 0 });

      // A fresh observation of the restored payment itself is evidence: counted once, at the exact maximum amount.
      await recovered.observeInvoicePayments([record(expectedNet, asset, 1)]);
      expect(summarizeInvoicePayments(invoice, (await recovered.readState()).records, scope)).toEqual({
        kind: 'equal', observedMinorUnits: expectedNet.toString(), expectedMinorUnits: expectedNet.toString(), observationCount: 1,
      });
      recovered.lock();
    });
  });
});
