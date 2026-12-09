import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import {
  checkpointKeyId,
  createInvoicePaymentSummarizer,
  createReconciliationApi,
  summarizeInvoicePayments,
  type RegisteredInvoice,
  type ReconciliationRecord,
  type ReconciliationScope,
  type ReconciliationVaultStore,
  type VaultRecord,
} from '@ghostpay/ux-vault/portable';
import {
  readReconciliationRecords,
  RECONCILIATION_LEDGER_DATA_KEY,
  setReconciliationLedgerEnabled,
} from './reconciliationLedger';
import { UserFacingError } from './errors';
import { FlowError } from '../../../../packages/ux-flow/src/errors';
import {
  assertInvoice,
  assertTolerance,
  assertTransfer,
  confirm,
  newInvoice,
  reconcile,
  transition,
  type Invoice,
  type InvoiceEvent,
  type InvoiceStatus,
  type Tolerance,
  type Transfer,
} from '../../../../packages/ux-flow/src/reconcile';
import type { Proof } from '../../../../packages/ux-flow/src/proof';

const api = createReconciliationApi({ Error: UserFacingError });

const SCOPE: ReconciliationScope = { sellerKeyId: 'a'.repeat(64), chainId: 84532 };
const OTHER_SCOPE: ReconciliationScope = { sellerKeyId: 'b'.repeat(64), chainId: 11155111 };

class FuzzMemoryStore implements ReconciliationVaultStore {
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

class FuzzStorage {
  readonly data = new Map<string, string>();
  mutated = false;
  getItem(key: string): string | null {
    return this.data.get(key) ?? null;
  }
  setItem(key: string, value: string): void {
    this.mutated = true;
    this.data.set(key, value);
  }
  removeItem(key: string): void {
    this.mutated = true;
    this.data.delete(key);
  }
}

const VALID_INVOICE: RegisteredInvoice = {
  version: 1,
  invoiceDigest: `0x${'b'.repeat(64)}`,
  nonce: 'c'.repeat(32),
  chainId: SCOPE.chainId,
  asset: 'native',
  expectedNetMinorUnits: '100',
  createdAt: 1_000,
  expiresAt: 2_000,
  registeredAt: 1_000_000,
};

function makeVaultRecord(n: number, amount = '100', extra: Partial<VaultRecord> = {}): VaultRecord {
  const tx = `0x${Math.abs(n).toString(16).padStart(64, '0')}`;
  const blockHash = `0x${'d'.repeat(64)}`;
  const stealthAddress = `0x${'e'.repeat(40)}`;
  const logIndex = Math.abs(n) % 64;
  const base: Omit<VaultRecord, 'id'> = {
    version: 1,
    sellerKeyId: SCOPE.sellerKeyId,
    chainId: SCOPE.chainId,
    transactionHash: tx,
    blockNumber: String(100 + logIndex),
    blockHash,
    logIndex,
    stealthAddress,
    asset: 'native',
    amountMinorUnits: amount,
    viewTagMatched: true,
    recordedAt: 1_500_000,
    evidenceStatus: 'verified-at-scan',
    evidenceSource: 'verified-router-scan',
    provenance: 'live-scan',
    ...extra,
  };
  return {
    ...base,
    id: `${base.sellerKeyId}:${String(base.chainId)}:${base.transactionHash}:${base.stealthAddress}:${base.blockHash}:${String(base.logIndex)}`,
  };
}

const VALID_FLOW_INV = (n: number): Invoice =>
  newInvoice({
    nonce: Math.abs(n).toString(16).padStart(32, '0'),
    chainId: 8453,
    token: 'usdc',
    expected: 1_000n,
    issuedAt: 1_000,
    expiresAt: 5_000,
  });

const VALID_FLOW_TR = (n: number, amount = 1_000n): Transfer => ({
  txHash: `0x${Math.abs(n).toString(16).padStart(64, '0')}`,
  chainId: 8453,
  token: 'usdc',
  amount,
  observedAt: 2_000,
});

describe('C09 110,000-case reconciliation & history fuzz campaign', () => {
  it('fuzzes record, invoice, and envelope parsers with arbitrary malformed inputs (25,000 cases)', () => {
    fc.assert(
      fc.property(
        fc.anything({ maxDepth: 2, maxKeys: 4 }),
        fc.string({ maxLength: 160 }),
        (candidate, rawText) => {
          for (const fn of [
            () => api.validateReconciliationRecord(candidate),
            () => api.validateRegisteredInvoice(candidate),
            () => api.inspectReconciliationEnvelope(candidate as string),
            () => api.inspectReconciliationEnvelope(rawText),
            () => api.exportReconciliationLedger(candidate as readonly ReconciliationRecord[]),
          ]) {
            try {
              fn();
            } catch (error) {
              expect(error).toBeInstanceOf(UserFacingError);
            }
          }
        },
      ),
      { seed: 2026120900, numRuns: 25_000 },
    );
  }, 60_000);

  it('fuzzes amount summarization and invoice matching across scopes, duplicates, and malformed inputs (25,000 cases)', () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 1, max: 500 }),
        fc.integer({ min: 1, max: 500 }),
        fc.boolean(),
        fc.anything({ maxDepth: 1 }),
        (a, b, flipScope, garbage) => {
          const targetScope = flipScope ? SCOPE : OTHER_SCOPE;
          const rec = makeVaultRecord(a, String(b));
          const summary = summarizeInvoicePayments(VALID_INVOICE, [rec], targetScope);
          expect(summary.kind).toBe(flipScope ? 'unlinked' : 'unavailable');

          const linked = makeVaultRecord(a + 1, String(b), { invoiceDigest: VALID_INVOICE.invoiceDigest });
          const linkedSummary = summarizeInvoicePayments(VALID_INVOICE, [linked], targetScope);
          expect(['unlinked', 'below', 'equal', 'above', 'unavailable']).toContain(linkedSummary.kind);
          if (flipScope) {
            expect(linkedSummary.kind).toBe(b < 100 ? 'below' : b === 100 ? 'equal' : 'above');
          } else {
            expect(linkedSummary).toEqual({ kind: 'unavailable' });
          }

          const badSummary = summarizeInvoicePayments(
            VALID_INVOICE,
            garbage as readonly VaultRecord[],
            garbage as ReconciliationScope,
          );
          expect(badSummary).toEqual({ kind: 'unavailable' });

          const idxSummary = createInvoicePaymentSummarizer(garbage as readonly VaultRecord[], SCOPE)(VALID_INVOICE);
          if (!Array.isArray(garbage)) {
            expect(idxSummary).toEqual({ kind: 'unavailable' });
          } else if (garbage.length === 0) {
            expect(idxSummary.kind).toBe('unlinked');
          } else {
            expect(['unlinked', 'unavailable']).toContain(idxSummary.kind);
          }

          const proposal = api.proposeInvoiceMatch(linked, [VALID_INVOICE], [linked, rec]);
          expect(['none', 'exact', 'ambiguous', 'unavailable']).toContain(proposal.kind);
        },
      ),
      { seed: 2026120901, numRuns: 25_000 },
    );
  }, 60_000);

  it('fuzzes ux-flow invoice state transitions, reconcile, and proof confirmation bounds (20,000 cases)', () => {
    const statuses: readonly string[] = ['open', 'suggested', 'partial', 'paid', 'overpaid', 'swept', 'expired', 'cancelled', 'forged'];
    fc.assert(
      fc.property(
        fc.integer({ min: 1, max: statuses.length }),
        fc.string({ maxLength: 70 }),
        fc.anything({ maxDepth: 1 }),
        fc.integer({ min: 1, max: 10 }),
        (idx, hash, arb, txIdx) => {
          const status = statuses[idx - 1] as InvoiceStatus;
          const base = VALID_FLOW_INV(txIdx);
          const brokenInv: Invoice = { ...base, status, suggestedTx: hash };
          for (const check of [
            () => assertTolerance(arb as Tolerance),
            () => assertInvoice(brokenInv),
            () => assertTransfer(arb as Transfer),
            () => transition(brokenInv, arb as InvoiceEvent),
            () => reconcile(arb as readonly Invoice[], [VALID_FLOW_TR(txIdx)]),
          ]) {
            try {
              check();
            } catch (error) {
              expect(error).toBeInstanceOf(FlowError);
            }
          }

          try {
            const res = confirm([base], hash, [VALID_FLOW_TR(txIdx)]);
            expect(typeof res.ok).toBe('boolean');
          } catch (error) {
            expect(error).toBeInstanceOf(FlowError);
          }
          try {
            const objRes = confirm([base], arb as Proof, [VALID_FLOW_TR(txIdx)]);
            expect(typeof objRes.ok).toBe('boolean');
          } catch (error) {
            expect(error).toBeInstanceOf(FlowError);
          }
        },
      ),
      { seed: 2026120902, numRuns: 20_000 },
    );
  }, 60_000);

  it('fuzzes legacy ledger strict JSON parsing and read-only enforcement without mutating storage (20,000 cases)', () => {
    fc.assert(
      fc.property(
        fc.string({ maxLength: 180 }),
        fc.boolean(),
        fc.anything({ maxDepth: 1 }),
        (rawJson, pollute, arbFlag) => {
          const storage = new FuzzStorage();
          const payload = pollute
            ? `{"version":1,"records":[],"__proto__":${JSON.stringify(rawJson)}}`
            : rawJson;
          storage.data.set(RECONCILIATION_LEDGER_DATA_KEY, payload);
          storage.mutated = false;

          try {
            const records = readReconciliationRecords(storage);
            expect(Array.isArray(records)).toBe(true);
          } catch (error) {
            expect(error).toBeInstanceOf(UserFacingError);
          }
          expect(storage.mutated).toBe(false);

          if (arbFlag !== false) {
            expect(() => setReconciliationLedgerEnabled(arbFlag as boolean, storage)).toThrow(UserFacingError);
            expect(storage.mutated).toBe(false);
          }
        },
      ),
      { seed: 2026120903, numRuns: 20_000 },
    );
  }, 60_000);

  it('fuzzes ReconciliationVault pre-crypto and reorg bounds and always zeroizes wrong-length keys (10,000 cases)', async () => {
    const vault = new api.ReconciliationVault(new FuzzMemoryStore(), SCOPE, () => undefined);
    await fc.assert(
      fc.asyncProperty(
        fc.integer({ min: 0, max: 64 }).filter((n) => n !== 32),
        fc.anything({ maxDepth: 1 }),
        fc.bigInt({ min: -100n, max: 10n ** 18n }),
        async (len, arb, block) => {
          const buf = new Uint8Array(len).fill(9);
          await expect(vault.unlock(buf)).rejects.toThrow(UserFacingError);
          expect(buf.every((b) => b === 0)).toBe(true);

          await expect(vault.unlock(arb as Uint8Array)).rejects.toThrow(UserFacingError);
          await expect(vault.observeInvoicePayments(arb as readonly ReconciliationRecord[])).rejects.toThrow(UserFacingError);
          await expect(vault.confirmProposal(arb as VaultRecord, VALID_INVOICE.invoiceDigest)).rejects.toThrow(UserFacingError);
          await expect(vault.proposals(arb as readonly ReconciliationRecord[])).rejects.toThrow(UserFacingError);
          await expect(vault.archiveReceipt(arb as Parameters<typeof vault.archiveReceipt>[0])).rejects.toThrow(UserFacingError);

          if (block < 0n || block > 9_999_999_999_999_999n) {
            await expect(vault.quarantineInvoicePayments(block)).rejects.toThrow(UserFacingError);
            await expect(vault.invalidateFrom(block, [], () => Promise.resolve(`0x${'1'.repeat(64)}`))).rejects.toThrow(UserFacingError);
          }
          await expect(
            vault.invalidateFrom(1n, arb as readonly ReconciliationRecord[], arb as (h: bigint) => Promise<string>),
          ).rejects.toThrow(UserFacingError);
        },
      ),
      { seed: 2026120904, numRuns: 10_000 },
    );
  }, 60_000);

  it('fuzzes checkpointKeyId, recordFromObservedMatch, and searchReconciliationRecords (10,000 cases)', () => {
    fc.assert(
      fc.property(
        fc.string({ maxLength: 70 }),
        fc.string({ maxLength: 70 }),
        fc.anything({ maxDepth: 1 }),
        fc.string({ maxLength: 40 }),
        (spendHex, viewHex, matchObj, query) => {
          if (
            spendHex.length === 0 ||
            spendHex.includes('|') ||
            viewHex.length === 0 ||
            viewHex.includes('|')
          ) {
            expect(() => checkpointKeyId(spendHex, viewHex)).toThrow(TypeError);
          } else {
            const keyId = checkpointKeyId(spendHex, viewHex);
            expect(keyId).toMatch(/^[0-9a-f]{64}$/);
          }
          if (typeof matchObj !== 'string' || matchObj.length === 0 || matchObj.includes('|')) {
            expect(() => checkpointKeyId(matchObj as string, '03bb')).toThrow(TypeError);
          }

          try {
            api.recordFromObservedMatch(
              matchObj as Parameters<typeof api.recordFromObservedMatch>[0],
              SCOPE.sellerKeyId,
            );
          } catch (error) {
            expect(error).toBeInstanceOf(UserFacingError);
          }

          const searched = api.searchReconciliationRecords(matchObj as readonly ReconciliationRecord[], query);
          expect(Array.isArray(searched)).toBe(true);
        },
      ),
      { seed: 2026120905, numRuns: 10_000 },
    );
  }, 60_000);
});
