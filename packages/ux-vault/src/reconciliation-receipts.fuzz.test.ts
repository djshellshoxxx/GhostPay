import fc from 'fast-check';
import { verifyReceipt, type SignedReceipt } from '@ghostpay/invoice-schema';
import { describe, expect, it } from 'vitest';
import {
  MemoryCasStore, emptyDocument, encryptDocument, malleated, openVault, paymentOf, receiptFor, storeKey, type StoreFailure, type Vault,
} from './reconciliation-receipts.testutil.js';

/**
 * Model-based fuzzing of the seller receipt archive across two tabs sharing one store, with injected storage failures,
 * reloads and hostile backups. Deterministic: fixed seed; `RECEIPT_FUZZ_RUNS`/`RECEIPT_FUZZ_SEED` override for longer runs.
 * Invariants are checked after every step against a fresh reload, not only that operations "succeed".
 */
const SEED = Number(process.env.RECEIPT_FUZZ_SEED ?? 0x5eed12);
const RUNS = Number(process.env.RECEIPT_FUZZ_RUNS ?? 120);

// Six payments, two receipts each (a reissue with a later issue time conflicts with the first).
const POOL: readonly SignedReceipt[] = Array.from({ length: 12 }, (_, i) => receiptFor(1 + (i % 6), 1_700_000_000 + Math.floor(i / 6) * 60));

type Failure = StoreFailure | 'none';
type Op =
  | { readonly kind: 'archive'; readonly tab: 0 | 1; readonly receipt: number; readonly failure: Failure }
  | { readonly kind: 'remove'; readonly tab: 0 | 1; readonly receipt: number; readonly failure: Failure }
  | { readonly kind: 'import'; readonly tab: 0 | 1; readonly receipts: readonly number[]; readonly hostile: boolean; readonly failure: Failure }
  | { readonly kind: 'reload'; readonly tab: 0 | 1 };

const failure = fc.constantFrom<Failure>('none', 'none', 'none', 'quota', 'abort', 'conflict', 'throw-after-commit');
const tab = fc.constantFrom<0 | 1>(0, 1);
const index = fc.integer({ min: 0, max: POOL.length - 1 });
const op: fc.Arbitrary<Op> = fc.oneof(
  { weight: 5, arbitrary: fc.record({ kind: fc.constant('archive' as const), tab, receipt: index, failure }) },
  { weight: 2, arbitrary: fc.record({ kind: fc.constant('remove' as const), tab, receipt: index, failure }) },
  { weight: 2, arbitrary: fc.record({ kind: fc.constant('import' as const), tab, receipts: fc.uniqueArray(index, { maxLength: 5 }), hostile: fc.boolean(), failure }) },
  { weight: 1, arbitrary: fc.record({ kind: fc.constant('reload' as const), tab }) },
);

/** Ordered model: payment -> archived receipt signatures joined by `|` (more than one only via a legacy backup). */
type Model = Map<string, string>;

function archiveModel(model: Model, receipts: readonly SignedReceipt[]): { readonly next: Model; readonly changed: boolean; readonly conflict: boolean } {
  const next = new Map(model);
  let changed = false;
  let conflict = false;
  for (const receipt of receipts) {
    const prior = next.get(paymentOf(receipt));
    if (prior === undefined) { next.set(paymentOf(receipt), receipt.signature); changed = true; }
    else if (!prior.split('|').includes(receipt.signature)) conflict = true;
  }
  return { next, changed, conflict };
}

/** Import merge: a payment with a local receipt keeps it; receipts within one backup are not compared with each other. */
function importModel(model: Model, receipts: readonly SignedReceipt[]): Model {
  const next = new Map(model);
  const added = new Set<string>();
  for (const receipt of receipts) {
    const payment = paymentOf(receipt);
    if (model.has(payment) || added.has(receipt.signature)) continue;
    added.add(receipt.signature);
    // A legacy backup may carry two receipts for one payment; both are restored, so the model keeps a set per payment.
    next.set(payment, next.has(payment) ? `${next.get(payment)!}|${receipt.signature}` : receipt.signature);
  }
  return next;
}

/** Whether a mutation that writes commits, given one injected failure (a lone conflict is retried and commits). */
const commits = (f: Failure): boolean => f === 'none' || f === 'conflict' || f === 'throw-after-commit';
const reports = (f: Failure): boolean => f === 'none' || f === 'conflict';

async function settle(promise: Promise<unknown>): Promise<boolean> {
  try { await promise; return true; } catch { return false; }
}

async function check(store: MemoryCasStore, model: Model): Promise<void> {
  const receipts = (await (await openVault(store)).readState()).receipts;
  expect(receipts.every((entry) => verifyReceipt(entry.receipt))).toBe(true);
  expect(new Set(receipts.map((entry) => entry.receipt.signature)).size).toBe(receipts.length);
  const actual: Model = new Map();
  for (const { receipt } of receipts) {
    const prior = actual.get(paymentOf(receipt));
    actual.set(paymentOf(receipt), prior === undefined ? receipt.signature : `${prior}|${receipt.signature}`);
  }
  expect(actual).toEqual(model);
}

describe('receipt archive model-based fuzz', () => {
  it(`keeps the archive equal to the model under failures, tabs, reloads and hostile imports (seed ${SEED}, ${RUNS} runs)`, async () => {
    await fc.assert(
      fc.asyncProperty(fc.array(op, { minLength: 1, maxLength: 14 }), async (ops) => {
        const store = new MemoryCasStore();
        const tabs: Vault[] = [await openVault(store), await openVault(store)];
        let model: Model = new Map();
        for (const step of ops) {
          store.failures.length = 0;
          if (step.kind === 'reload') { tabs[step.tab] = await openVault(store); continue; }
          const vault = tabs[step.tab]!;
          if (step.failure !== 'none') store.failures.push(step.failure);
          if (step.kind === 'archive') {
            const receipt = POOL[step.receipt]!;
            const { next, changed, conflict } = archiveModel(model, [receipt]);
            const ok = await settle(vault.archiveReceipt(receipt, 1));
            if (conflict) expect(ok).toBe(false);
            else if (!changed) expect(ok).toBe(true); // idempotent: no write, so no injected failure applies
            else {
              expect(ok).toBe(reports(step.failure));
              if (commits(step.failure)) model = next;
            }
          } else if (step.kind === 'remove') {
            const receipt = POOL[step.receipt]!;
            const ok = await settle(vault.removeReceipt(receipt.signature));
            expect(ok).toBe(reports(step.failure));
            const held = model.get(paymentOf(receipt))?.split('|') ?? [];
            if (commits(step.failure) && held.includes(receipt.signature)) {
              model = new Map(model);
              const rest = held.filter((signature) => signature !== receipt.signature);
              if (rest.length === 0) model.delete(paymentOf(receipt));
              else model.set(paymentOf(receipt), rest.join('|'));
            }
          } else {
            const receipts = step.receipts.map((i) => POOL[i]!);
            const entries = [...receipts, ...(step.hostile ? [malleated(POOL[0]!)] : [])].map((receipt, i) => ({ receipt, archivedAt: i + 1 }));
            const backup = encryptDocument(emptyDocument({ receipts: entries }));
            const before = store.data.get(storeKey);
            const ok = await settle(vault.previewImport(backup).then((preview) => vault.activateImport(preview)));
            if (step.hostile) {
              expect(ok).toBe(false);
              expect(store.data.get(storeKey)).toBe(before);
            } else {
              expect(ok).toBe(reports(step.failure));
              if (commits(step.failure)) model = importModel(model, receipts);
            }
          }
          await check(store, model);
        }
      }),
      { seed: SEED, numRuns: RUNS, endOnFailure: true },
    );
  }, 600_000);
});
