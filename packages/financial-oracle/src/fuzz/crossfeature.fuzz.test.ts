/// <reference types="vite/client" />
// Milestone D campaigns: one invoice amount flows through every production place that derives the displayed,
// authorized, submitted, settled or recorded amount; each must equal the oracle (L-1, N-2) or fail closed.
import fc from 'fast-check';
import { beforeAll, describe, expect, it } from 'vitest';
import {
  FIN_F01_NET, amountArb, checkAdapterPath, checkReconciliationPath, checkRouterPath, checkStaleTerms, checkWebBinding, finF01Observed, makeAdapter,
  policyArb, recordFinF01, staleKindArb, tagCounts, tokenArb, type Tag,
} from '../differential/crossfeature.testutil.js';
import { campaign } from './campaign.testutil.js';

// At FIN_ORACLE_SCALE=1, X1 takes about 120-150 s on 4 shared cores; the property is synchronous, so this is a wall budget only.
const FULL_SCALE_TIMEOUT_MS = 900_000;

describe('F-CROSS cross-feature amount agreement (25,000 full budget)', () => {
  let adapter: Awaited<ReturnType<typeof makeAdapter>>;
  beforeAll(async () => { adapter = await makeAdapter(); });

  it('adapter, router, calldata, reconciliation and stale-terms guards equal the oracle for every amount/policy/token', () => {
    const arb = fc.tuple(amountArb, policyArb, tokenArb, staleKindArb, fc.bigInt({ min: -1_000n, max: 1_000n }));
    const hits = { inputs: 0, adapter: 0, registration: 0 };
    const rec = campaign('X1-crossfeature-main', 120, 25_000, arb, ([a, policy, token, kind, delta]) => {
      const finInput = policy === 'payer_pays' && a === FIN_F01_NET;
      if (finInput) hits.inputs++;
      const adapterTag: Tag = checkAdapterPath(adapter, a, policy, token);
      if (adapterTag === 'FIN-F01') hits.adapter++;
      checkRouterPath(a, policy, token);
      const reconTag = checkReconciliationPath(a, policy, token);
      if (reconTag === 'FIN-F01') hits.registration++;
      tagCounts[reconTag]++;
      checkStaleTerms(a, policy, token, kind, delta);
    });
    expect(rec.ok).toBe(true);
    // The campaign must exercise both representable and refused amounts.
    expect(tagCounts.ok).toBeGreaterThan(0);
    expect(tagCounts['unrepresentable-refused']).toBeGreaterThan(0);
    // FIN-F01 tolerance must be evidenced: a path that refuses ORACLE_MAX_NET must refuse it every time it is generated, and a path that
    // returned the oracle value must never refuse. Counts are recorded so the day the refusal is fixed the evidence shows the change.
    // Non-vacuity: at >= 5,000 cases the generator reaches payer_pays ORACLE_MAX_NET (full scale saw 140 of 25,000).
    if (rec.numRuns >= 5_000) expect(hits.inputs, 'X1 never generated the FIN-F01 input').toBeGreaterThan(0);
    expect(hits.adapter === 0 || hits.adapter === hits.inputs, `adapter FIN-F01 refusals ${hits.adapter} of ${hits.inputs}`).toBe(true);
    expect(hits.registration === 0 || hits.registration === hits.inputs, `registration FIN-F01 refusals ${hits.registration} of ${hits.inputs}`).toBe(true);
    expect(tagCounts['FIN-F01']).toBe(hits.registration);
    recordFinF01('fuzz:X1-crossfeature-main', { finInputs: hits.inputs, adapterRefusals: hits.adapter, registrationRefusals: hits.registration, observed: { ...finF01Observed } });
    console.info(`X1 FIN-F01 inputs=${hits.inputs} adapterRefusals=${hits.adapter} registrationRefusals=${hits.registration}`);
  }, FULL_SCALE_TIMEOUT_MS);

  it('web receiptBindingForInvoice expected net equals the oracle net, net+-1 is refused with sellerAmountMismatch (full 5,000 case budget; signed invoices, synthetic keys)', () => {
    const arb = fc.tuple(amountArb, policyArb);
    const hits = { inputs: 0, refusals: 0 };
    const rec = campaign('X2-web-receipt-binding', 121, 5_000, arb, ([a, policy]) => {
      if (policy === 'payer_pays' && a === FIN_F01_NET) hits.inputs++;
      if (checkWebBinding(a, policy) === 'FIN-F01') hits.refusals++;
    });
    // Non-vacuity: at >= 2,000 cases the generator reaches payer_pays ORACLE_MAX_NET (full scale saw 24 of 5,000).
    if (rec.numRuns >= 2_000) expect(hits.inputs, 'X2 never generated the FIN-F01 input').toBeGreaterThan(0);
    expect(hits.refusals === 0 || hits.refusals === hits.inputs, `web FIN-F01 refusals ${hits.refusals} of ${hits.inputs}`).toBe(true);
    recordFinF01('fuzz:X2-web-receipt-binding', { finInputs: hits.inputs, webRefusals: hits.refusals });
    console.info(`X2 FIN-F01 inputs=${hits.inputs} webRefusals=${hits.refusals}`);
  }, FULL_SCALE_TIMEOUT_MS);
});
