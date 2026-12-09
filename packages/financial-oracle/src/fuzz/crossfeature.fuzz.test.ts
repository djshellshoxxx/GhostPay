/// <reference types="vite/client" />
// Milestone D campaigns: one invoice amount flows through every production place that derives the displayed,
// authorized, submitted, settled or recorded amount; each must equal the oracle (L-1, N-2) or fail closed.
import fc from 'fast-check';
import { beforeAll, describe, expect, it } from 'vitest';
import { receiptBindingForInvoice } from '../../../../apps/web/src/lib/receipts.js';
import { expectedInvoiceNet } from '../oracle/ledger.js';
import {
  FIN_F01_NET, SYNTHETIC_KEYS, amountArb, checkAdapterPath, checkReconciliationPath, checkRouterPath, checkStaleTerms, makeAdapter, parsedInvoice,
  policyArb, scanMatchFor, staleKindArb, tagCounts, tokenArb,
} from '../differential/crossfeature.testutil.js';
import { tryCall } from '../differential/vectors.testutil.js';
import { campaign } from './campaign.testutil.js';

describe('F-CROSS cross-feature amount agreement (25,000 full budget)', () => {
  let adapter: Awaited<ReturnType<typeof makeAdapter>>;
  beforeAll(async () => { adapter = await makeAdapter(); });

  it('adapter, router, calldata, reconciliation and stale-terms guards equal the oracle for every amount/policy/token', () => {
    const arb = fc.tuple(amountArb, policyArb, tokenArb, staleKindArb, fc.bigInt({ min: -1_000n, max: 1_000n }));
    const rec = campaign('X1-crossfeature-main', 120, 25_000, arb, ([a, policy, token, kind, delta]) => {
      checkAdapterPath(adapter, a, policy, token);
      checkRouterPath(a, policy, token);
      tagCounts[checkReconciliationPath(a, policy, token)]++;
      checkStaleTerms(a, policy, token, kind, delta);
    });
    expect(rec.ok).toBe(true);
    // The campaign must exercise both representable and refused amounts.
    expect(tagCounts.ok).toBeGreaterThan(0);
    expect(tagCounts['unrepresentable-refused']).toBeGreaterThan(0);
  });

  it('web receiptBindingForInvoice expected net equals the oracle net (full 5,000 case budget; signed invoices, synthetic keys)', () => {
    const arb = fc.tuple(amountArb, policyArb);
    campaign('X2-web-receipt-binding', 121, 5_000, arb, ([a, policy]) => {
      const parsed = parsedInvoice(a, policy);
      const bind = (net: bigint): string => receiptBindingForInvoice(parsed, scanMatchFor(net) as never, parsed.invoice.signer, SYNTHETIC_KEYS, 1_800_000_100).amountMinorUnits;
      const n = expectedInvoiceNet(a, policy);
      if (n === null) {
        expect(tryCall(() => bind(a)).ok, `web accepted unrepresentable ${policy} ${a}`).toBe(false);
        return;
      }
      const ok = tryCall(() => bind(n));
      if (ok.ok) expect(ok.value).toBe(n.toString());
      else expect(policy === 'payer_pays' && a === FIN_F01_NET, `web refused representable ${policy} ${a}: ${ok.error}`).toBe(true);
      expect(tryCall(() => bind(n + 1n)).ok).toBe(false);
      if (n > 1n) expect(tryCall(() => bind(n - 1n)).ok).toBe(false);
    });
  });
});
