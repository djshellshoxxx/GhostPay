/// <reference types="vite/client" />
// Milestone D, deterministic part: boundary vectors for every production place that derives the displayed,
// authorized, submitted, settled or recorded amount, compared with the oracle (L-1, N-2) and never with a
// re-implementation of the production formula.
import { assertPreviewMatchesCalldata, decodePaymentCalldata, type PaymentTx } from '@ghostpay/chain-adapters';
import { beforeAll, describe, expect, it } from 'vitest';
import { receiptBindingForInvoice } from '../../../../apps/web/src/lib/receipts.js';
import { expectedInvoiceNet } from '../oracle/ledger.js';
import { ORACLE_MAX_GROSS, ORACLE_MAX_NET } from '../oracle/router.js';
import { UINT256_MAX } from '../oracle/spec.js';
import {
  DEADLINE, FIN_F01_NET, POLICIES, SEPOLIA_ID, SYNTHETIC_KEYS, TOKENS, buildRouter, checkAdapterPath, checkReconciliationPath, checkRouterPath,
  checkStaleTerms, makeAdapter, oracleTerms, parsedInvoice, scanMatchFor, deployment,
} from './crossfeature.testutil.js';
import { tryCall } from './vectors.testutil.js';

export function crossfeatureVectors(): bigint[] {
  const s = new Set<bigint>([1n, 2n, 398n, 399n, 400n, 401n, ORACLE_MAX_NET - 1n, ORACLE_MAX_NET, ORACLE_MAX_NET + 1n, ORACLE_MAX_GROSS - 1n, ORACLE_MAX_GROSS, ORACLE_MAX_GROSS + 1n, UINT256_MAX]);
  for (const k of [1n, 2n, 3n, 10n, 1000n, 10n ** 6n, 10n ** 18n, 2n ** 128n]) for (const m of [399n, 400n]) for (const d of [-1n, 0n, 1n]) s.add(m * k + d);
  return [...s].filter((v) => v >= 1n && v <= UINT256_MAX).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
}

describe('cross-feature amount agreement at boundary vectors (L-1, N-2)', () => {
  let adapter: Awaited<ReturnType<typeof makeAdapter>>;
  beforeAll(async () => { adapter = await makeAdapter(); });

  it('oracle self-check: payer_pays delivers exactly the amount; seller_pays grosses exactly the amount (N-2, L-1)', () => {
    for (const a of crossfeatureVectors()) {
      const pp = oracleTerms(a, 'payer_pays');
      if (pp !== null) expect(pp.net).toBe(a);
      const sp = oracleTerms(a, 'seller_pays');
      if (sp !== null) expect(sp.gross).toBe(a);
      expect(sp === null).toBe(a > ORACLE_MAX_GROSS);
    }
  });

  it('adapter request, built transaction, calldata and preview equal the oracle for every policy and token', () => {
    for (const a of crossfeatureVectors()) for (const p of POLICIES) for (const t of TOKENS) checkAdapterPath(adapter, a, p, t);
  });

  it('router builder, decoder and preview agree with the oracle gross/net/minNet/value', () => {
    for (const a of crossfeatureVectors()) for (const p of POLICIES) for (const t of TOKENS) checkRouterPath(a, p, t);
  });

  it('every path fails closed for unrepresentable amounts (oracle null)', () => {
    for (const a of [ORACLE_MAX_GROSS + 1n, ORACLE_MAX_GROSS + 2n, UINT256_MAX]) {
      expect(oracleTerms(a, 'seller_pays')).toBeNull();
      expect(oracleTerms(a, 'payer_pays')).toBeNull();
    }
    for (const a of [0n, 1n << 256n, -1n]) {
      for (const p of POLICIES) expect(oracleTerms(a, p)).toBeNull();
      expect(tryCall(() => buildRouter(a, 'native')).ok).toBe(false);
    }
    // payer_pays at ORACLE_MAX_NET+1 and seller_pays at ORACLE_MAX_GROSS+1 have no gross and must not produce a request
    for (const a of [ORACLE_MAX_NET + 1n, ORACLE_MAX_GROSS + 1n]) {
      expect(tryCall(() => adapter.buildPaymentRequest(parsedInvoice(a, 'payer_pays').invoice)).ok).toBe(false);
    }
    expect(tryCall(() => buildRouter(ORACLE_MAX_GROSS + 1n, 'native')).ok).toBe(false);
    const forged: PaymentTx = { ...buildRouter(ORACLE_MAX_GROSS, 'native').tx, value: ORACLE_MAX_GROSS + 1n };
    expect(tryCall(() => decodePaymentCalldata(forged, SEPOLIA_ID)).ok).toBe(false);
  });

  it('reconciliation registers the oracle net; only an exact amount is reported as a match', () => {
    for (const a of crossfeatureVectors()) for (const p of POLICIES) checkReconciliationPath(a, p, 'native');
  });

  it('stale amount, fee policy, token or minNet cannot reuse an obsolete authorization', () => {
    const kinds = ['amount', 'policy', 'token', 'minNet'] as const;
    let compared = 0;
    for (const a of crossfeatureVectors()) for (const p of POLICIES) for (const k of kinds) for (const d of [-399n, -1n, 1n, 399n, 400n]) {
      if (checkStaleTerms(a, p, 'native', k, d) === 'compared') compared++;
    }
    expect(compared).toBeGreaterThan(200);
  });

  it('a calldata whose gross, fee, metadata net or value was edited after the preview is rejected', () => {
    const b = buildRouter(10_000n, TOKENS[1]);
    assertPreviewMatchesCalldata(b.preview, b.tx, SEPOLIA_ID);
    expect(() => { assertPreviewMatchesCalldata(b.preview, { ...b.tx, to: deployment.feeRecipient }, SEPOLIA_ID); }).toThrow();
    expect(() => { assertPreviewMatchesCalldata({ ...b.preview, deadline: DEADLINE + 1n }, b.tx, SEPOLIA_ID); }).toThrow();
  });
});

describe('web receiptBindingForInvoice expected seller net (apps/web/src/lib/receipts.ts)', () => {
  const NOW_S = 1_800_000_100;
  const bind = (a: bigint, policy: 'payer_pays' | 'seller_pays', metadataNet: bigint): string =>
    receiptBindingForInvoice(parsedInvoice(a, policy), scanMatchFor(metadataNet) as never, parsedInvoice(a, policy).invoice.signer, SYNTHETIC_KEYS, NOW_S).amountMinorUnits;

  it('binds exactly the oracle net and refuses any other metadata net', () => {
    for (const a of crossfeatureVectors()) for (const p of POLICIES) {
      const n = expectedInvoiceNet(a, p);
      if (n === null) {
        expect(tryCall(() => bind(a, p, a)).ok, `unrepresentable ${p} ${a}`).toBe(false);
        continue;
      }
      const ok = tryCall(() => bind(a, p, n));
      if (ok.ok) expect(ok.value).toBe(n.toString());
      else expect(p === 'payer_pays' && a === FIN_F01_NET, `web refused representable ${p} ${a}: ${ok.error}`).toBe(true);
      expect(tryCall(() => bind(a, p, n + 1n)).ok, `${p} ${a} accepted net+1`).toBe(false);
      if (n > 1n) expect(tryCall(() => bind(a, p, n - 1n)).ok, `${p} ${a} accepted net-1`).toBe(false);
    }
  });
});

describe('CLI receipt expected net (packages/cli/src/commands/receipt.ts fixedNetAmount)', () => {
  it.skip('BLOCKED: fixedNetAmount is module-private; reaching it needs the full create command with RPC, keystore and observation files', () => undefined);
});
