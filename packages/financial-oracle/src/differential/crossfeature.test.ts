/// <reference types="vite/client" />
// Milestone D, deterministic part: boundary vectors for every production place that derives the displayed,
// authorized, submitted, settled or recorded amount, compared with the oracle (L-1, N-2) and never with a
// re-implementation of the production formula.
import { readFileSync } from 'node:fs';
import { assertPreviewMatchesCalldata, decodePaymentCalldata, grossForNet, type PaymentTx } from '@ghostpay/chain-adapters';
import { beforeAll, describe, expect, it } from 'vitest';
import { expectedInvoiceGross, settlementStatus } from '../oracle/ledger.js';
import { ORACLE_MAX_GROSS, ORACLE_MAX_NET } from '../oracle/router.js';
import { UINT256_MAX } from '../oracle/spec.js';
import {
  DEADLINE, EURC_SEPOLIA, FIN_F01_NET, PAYMENT_ALT, POLICIES, SEPOLIA_ID, STALE_KINDS, TOKENS, USDC_SEPOLIA, attempt, buildRouter, checkAdapterPath,
  checkReconciliationPath, checkRouterPath, checkStaleTerms, checkWebBinding, deployment, expectChainError, finF01Observed, forgedControl, forgedNativeTx,
  makeAdapter, oracleTerms, parsedInvoice, reconStatusCounts, recordFinF01, UNREPRESENTABLE_DETAIL, type TokenChoice,
} from './crossfeature.testutil.js';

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

  it('every path fails closed for unrepresentable amounts (oracle null) with the specific range refusal', () => {
    for (const a of [ORACLE_MAX_GROSS + 1n, ORACLE_MAX_GROSS + 2n, UINT256_MAX]) {
      expect(oracleTerms(a, 'seller_pays')).toBeNull();
      expect(oracleTerms(a, 'payer_pays')).toBeNull();
    }
    for (const a of [0n, 1n << 256n, -1n]) {
      for (const p of POLICIES) expect(oracleTerms(a, p)).toBeNull();
      const r = attempt(() => buildRouter(a, 'native'));
      expect(r.ok).toBe(false);
      if (!r.ok) expectChainError(r.error, 'INVALID_INPUT', 'gross', `buildRouter ${a}`);
    }
    // payer_pays at ORACLE_MAX_NET+1 and seller_pays at ORACLE_MAX_GROSS+1 have no gross and must not produce a request
    for (const [a, p] of [[ORACLE_MAX_NET + 1n, 'payer_pays'], [ORACLE_MAX_GROSS + 1n, 'payer_pays'], [ORACLE_MAX_GROSS + 1n, 'seller_pays']] as const) {
      const r = attempt(() => adapter.buildPaymentRequest(parsedInvoice(a, p).invoice));
      expect(r.ok, `request built for ${p} ${a}`).toBe(false);
      if (!r.ok) expectChainError(r.error, 'INVALID_INPUT', UNREPRESENTABLE_DETAIL[p], `adapter ${p} ${a}`);
    }
    const over = attempt(() => buildRouter(ORACLE_MAX_GROSS + 1n, 'native'));
    expect(over.ok).toBe(false);
    if (!over.ok) expectChainError(over.error, 'INVALID_INPUT', 'gross', 'buildRouter MAX+1');
  });

  it('forged calldata: gross ORACLE_MAX_GROSS+1 is refused as PREVIEW_MISMATCH "gross out of range"; the in-bounds fixture decodes (control)', () => {
    const forged: PaymentTx = { ...buildRouter(ORACLE_MAX_GROSS, 'native').tx, value: ORACLE_MAX_GROSS + 1n };
    const r = attempt(() => decodePaymentCalldata(forged, SEPOLIA_ID));
    expect(r.ok).toBe(false);
    if (!r.ok) expectChainError(r.error, 'PREVIEW_MISMATCH', 'gross out of range', 'forged value');
    const hand = attempt(() => decodePaymentCalldata(forgedNativeTx(ORACLE_MAX_GROSS + 1n, ORACLE_MAX_GROSS), SEPOLIA_ID));
    if (!hand.ok) expectChainError(hand.error, 'PREVIEW_MISMATCH', 'gross out of range', 'hand-encoded forged gross');
    expect(hand.ok).toBe(false);
    // Controls: identical fixture shapes with an in-bounds gross decode, so the refusal is caused by the gross bound alone.
    expect(decodePaymentCalldata({ ...forged, value: ORACLE_MAX_GROSS }, SEPOLIA_ID).gross).toBe(ORACLE_MAX_GROSS);
    for (const g of [1n, 399n, 400n, 10_000n, ORACLE_MAX_GROSS]) forgedControl(g);
  });

  it('FIN-F01: at payer_pays ORACLE_MAX_NET production either returns the oracle gross or refuses with INVALID_INPUT "net too large"; which one is recorded', () => {
    const oracleGross = expectedInvoiceGross(ORACLE_MAX_NET, 'payer_pays');
    expect(oracleGross).not.toBeNull();
    const direct = attempt(() => grossForNet(ORACLE_MAX_NET));
    let observed: 'returned-oracle-value' | 'refused-net-too-large';
    if (direct.ok) {
      expect(direct.value).toBe(oracleGross);
      observed = 'returned-oracle-value';
    } else {
      expectChainError(direct.error, 'INVALID_INPUT', 'net too large', 'grossForNet(ORACLE_MAX_NET)');
      observed = 'refused-net-too-large';
    }
    // Every consumer of grossForNet must behave consistently with the direct call (all return or all refuse).
    for (const t of TOKENS) {
      const tag = checkAdapterPath(adapter, ORACLE_MAX_NET, 'payer_pays', t);
      expect(tag).toBe(observed === 'refused-net-too-large' ? 'FIN-F01' : 'ok');
    }
    expect(checkReconciliationPath(ORACLE_MAX_NET, 'payer_pays', 'native')).toBe(observed === 'refused-net-too-large' ? 'FIN-F01' : 'ok');
    expect(checkWebBinding(ORACLE_MAX_NET, 'payer_pays')).toBe(observed === 'refused-net-too-large' ? 'FIN-F01' : 'ok');
    expect(finF01Observed).toEqual({ adapter: observed, registration: observed, web: observed });
    recordFinF01('deterministic', { direct: observed });
    console.info(`FIN-F01 observed at payer_pays ORACLE_MAX_NET: ${observed}`);
  });

  it('reconciliation registers the oracle net; only an exact amount is reported as a match', () => {
    for (const a of crossfeatureVectors()) for (const p of POLICIES) checkReconciliationPath(a, p, 'native');
  });

  it('stale amount, fee policy, token, minNet, stealth or deadline cannot reuse an obsolete authorization', () => {
    let compared = 0;
    for (const a of crossfeatureVectors()) for (const p of POLICIES) for (const k of STALE_KINDS) for (const d of [-399n, -1n, 1n, 399n, 400n]) {
      if (checkStaleTerms(a, p, 'native', k, d) === 'compared') compared++;
    }
    expect(compared).toBeGreaterThan(200);
  });

  it('a calldata whose target or deadline was edited after the preview is rejected naming the field', () => {
    const b = buildRouter(10_000n, TOKENS[1]);
    assertPreviewMatchesCalldata(b.preview, b.tx, SEPOLIA_ID);
    const to = attempt(() => { assertPreviewMatchesCalldata(b.preview, { ...b.tx, to: deployment.feeRecipient }, SEPOLIA_ID); });
    expect(to.ok).toBe(false);
    if (!to.ok) expectChainError(to.error, 'PREVIEW_MISMATCH', 'field router', 'edited target');
    const dl = attempt(() => { assertPreviewMatchesCalldata({ ...b.preview, deadline: DEADLINE + 1n }, b.tx, SEPOLIA_ID); });
    expect(dl.ok).toBe(false);
    if (!dl.ok) expectChainError(dl.error, 'PREVIEW_MISMATCH', 'field deadline', 'edited deadline');
  });
});

// Q4: ERC-20 boundary vectors. Raw base-unit amounts plus whole-token amounts scaled by 10^decimals. The production derivations are
// decimals-agnostic base-unit arithmetic; the registry ERC-20s on Sepolia (USDC, EURC) both have 6 decimals, so the 18-decimal rows
// exercise the same code with 18-decimal-sized base-unit amounts rather than a different token.
const RAW = [1n, 399n, 400n, 401n, 798n, 799n] as const;
function erc20Amounts(decimals: 6 | 18): bigint[] {
  const scale = 10n ** BigInt(decimals);
  return [...new Set<bigint>([...RAW, ...RAW.map((v) => v * scale), ORACLE_MAX_NET, ORACLE_MAX_NET + 1n])].sort((x, y) => (x < y ? -1 : x > y ? 1 : 0));
}
const ERC20_ROWS: readonly { readonly decimals: 6 | 18; readonly token: TokenChoice }[] = [
  { decimals: 6, token: USDC_SEPOLIA }, { decimals: 18, token: EURC_SEPOLIA },
];

describe('ERC-20 boundary vectors (decimals 6 and 18, both fee policies)', () => {
  let adapter: Awaited<ReturnType<typeof makeAdapter>>;
  beforeAll(async () => { adapter = await makeAdapter(); });

  it('reconciliation: exact oracle net matches; net+-1 does not; partial/over-payment statuses follow the oracle settlementStatus', () => {
    const before = { ...reconStatusCounts };
    for (const { decimals, token } of ERC20_ROWS) for (const a of erc20Amounts(decimals)) for (const p of POLICIES) {
      const o = oracleTerms(a, p);
      const tag = checkReconciliationPath(a, p, token);
      const f01 = p === 'payer_pays' && a === FIN_F01_NET;
      expect(tag, `${decimals} ${p} ${a}`).toBe(o === null ? 'unrepresentable-refused' : f01 && finF01Observed['registration'] === 'refused-net-too-large' ? 'FIN-F01' : 'ok');
      if (o !== null && tag === 'ok') {
        // The checker exercised net-1 (partial), net (paid) and net+1 (overpaid) for every representable net above 1.
        expect(settlementStatus(o.net, o.net)).toBe('paid');
        expect(settlementStatus(o.net + 1n, o.net)).toBe('overpaid');
        if (o.net > 1n) expect(settlementStatus(o.net - 1n, o.net)).toBe('partial');
      }
    }
    expect(reconStatusCounts['paid']! - before['paid']!).toBeGreaterThan(20);
    expect(reconStatusCounts['partial']! - before['partial']!).toBeGreaterThan(20);
    expect(reconStatusCounts['overpaid']! - before['overpaid']!).toBeGreaterThan(20);
  });

  it('adapter, router and calldata agree with the oracle for the ERC-20 vectors under both policies', () => {
    for (const { decimals, token } of ERC20_ROWS) for (const a of erc20Amounts(decimals)) for (const p of POLICIES) {
      checkAdapterPath(adapter, a, p, token);
      checkRouterPath(a, p, token);
    }
  });

  it('stale terms: changing amount, feePolicy, token, minNet, stealth or deadline after the preview throws PREVIEW_MISMATCH naming the field', () => {
    let rejected = 0;
    for (const { decimals, token } of ERC20_ROWS) for (const a of erc20Amounts(decimals)) for (const p of POLICIES) for (const k of STALE_KINDS) for (const d of [-1n, 1n, 399n, 400n]) {
      if (checkStaleTerms(a, p, token, k, d) === 'compared') rejected++;
    }
    expect(rejected).toBeGreaterThan(200);
  });

  it('stale terms, exact field per change, with an unchanged-preview control (ERC-20, amount 1000, payer_pays vs seller_pays)', () => {
    const t = oracleTerms(1_000n, 'payer_pays');
    const u = oracleTerms(1_000n, 'seller_pays');
    expect(t).not.toBeNull();
    expect(u).not.toBeNull();
    if (t === null || u === null) return;
    expect(t.gross).not.toBe(u.gross);
    const base = buildRouter(t.gross, USDC_SEPOLIA);
    assertPreviewMatchesCalldata(base.preview, base.tx, SEPOLIA_ID); // control
    const cases: readonly (readonly [string, ReturnType<typeof buildRouter>, string])[] = [
      ['amount', buildRouter(oracleTerms(1_001n, 'payer_pays')!.gross, USDC_SEPOLIA), 'field gross'],
      ['feePolicy', buildRouter(u.gross, USDC_SEPOLIA), 'field gross'],
      ['token', buildRouter(t.gross, EURC_SEPOLIA), 'field token'],
      ['minNet', buildRouter(t.gross, USDC_SEPOLIA, t.net - 1n), 'field minNet'],
      ['stealth', buildRouter(t.gross, USDC_SEPOLIA, undefined, { payment: PAYMENT_ALT }), 'field stealth'],
      ['deadline', buildRouter(t.gross, USDC_SEPOLIA, undefined, { deadline: DEADLINE + 1n }), 'field deadline'],
    ];
    for (const [what, changed, detail] of cases) {
      const r = attempt(() => { assertPreviewMatchesCalldata(changed.preview, base.tx, SEPOLIA_ID); });
      expect(r.ok, `stale ${what} accepted`).toBe(false);
      if (!r.ok) expectChainError(r.error, 'PREVIEW_MISMATCH', detail, `stale ${what}`);
    }
  });
});

describe('web receiptBindingForInvoice expected seller net (apps/web/src/lib/receipts.ts)', () => {
  it('binds exactly the oracle net; net+-1 is refused with receipt.validation.sellerAmountMismatch; unrepresentable amounts hit the grossForNet/routerSplit INVALID_INPUT refusal', () => {
    let representable = 0;
    for (const a of crossfeatureVectors()) for (const p of POLICIES) {
      if (checkWebBinding(a, p) === 'ok') representable++;
    }
    expect(representable).toBeGreaterThan(40);
  });

  it('positive control and exact net+-1 refusal at a concrete vector (400, payer_pays and seller_pays)', () => {
    for (const p of POLICIES) expect(checkWebBinding(400n, p)).toBe('ok');
    expect(parsedInvoice(400n, 'payer_pays').invoice.feePolicy).toBe('payer_pays');
  });
});

// STATIC SOURCE CHECK, not an execution check. packages/cli/src/commands/receipt.ts#fixedNetAmount is module-private and reachable only through
// the full `create` command (RPC, keystore, observation files), so its behaviour is not executed here. This guard reads both sources and
// asserts the CLI expected-net expression is the same chain-adapters call shape as the web path, so a drift in either file is detected.
describe('CLI receipt expected net: static source guard (packages/cli/src/commands/receipt.ts fixedNetAmount)', () => {
  const ROOT = new URL('../../../../', import.meta.url);
  const norm = (t: string): string => t.replace(/\s+/g, ' ');
  const CALL = /routerSplit\(\s*invoice\.feePolicy === 'payer_pays' \? grossForNet\(wanted\) : wanted\s*\)\.net/;
  /** The expected-net expression and the `wanted` definition each source uses, or undefined when the call shape is not found. */
  function shape(source: string, anchor: RegExp): { readonly expr: string; readonly wanted: string; readonly imports: boolean } | undefined {
    const text = norm(source);
    const at = text.search(anchor);
    if (at < 0) return undefined;
    const window = text.slice(at, at + 400);
    const m = CALL.exec(window);
    const w = /const wanted = (BigInt\(invoice\.amountPolicy\.tokenAmount\));/.exec(window);
    if (m === null || w === null) return undefined;
    return { expr: m[0].replace(/\s+/g, ' '), wanted: w[1]!, imports: /import \{[^}]*\bgrossForNet\b[^}]*\} from '@ghostpay\/chain-adapters'/.test(text) && /import \{[^}]*\brouterSplit\b[^}]*\} from '@ghostpay\/chain-adapters'/.test(text) };
  }
  const read = (rel: string): string => readFileSync(new URL(rel, ROOT), 'utf8');

  it('CLI fixedNetAmount and the web receipt binding derive the expected net with the same grossForNet/routerSplit payer_pays call', () => {
    const cli = shape(read('packages/cli/src/commands/receipt.ts'), /function fixedNetAmount\(/);
    const web = shape(read('apps/web/src/lib/receipts.ts'), /amountPolicy\.mode !== 'fixed_token'/);
    expect(cli, 'CLI fixedNetAmount call shape not found (drift)').toBeDefined();
    expect(web, 'web receipt call shape not found (drift)').toBeDefined();
    expect(cli?.imports, 'CLI must import grossForNet and routerSplit from @ghostpay/chain-adapters').toBe(true);
    expect(web?.imports, 'web must import grossForNet and routerSplit from @ghostpay/chain-adapters').toBe(true);
    expect(cli?.expr).toBe(web?.expr);
    expect(cli?.wanted).toBe(web?.wanted);
    expect(cli?.expr).toContain("'payer_pays' ? grossForNet(wanted) : wanted");
  });

  it('the guard detects drift: a payer_pays branch dropped or flipped, or a bare grossForNet, no longer matches (negative control)', () => {
    const cliSrc = read('packages/cli/src/commands/receipt.ts');
    const good = shape(cliSrc, /function fixedNetAmount\(/);
    expect(good).toBeDefined();
    for (const [from, to] of [
      ["invoice.feePolicy === 'payer_pays' ? grossForNet(wanted) : wanted", 'wanted'],
      ["invoice.feePolicy === 'payer_pays' ? grossForNet(wanted) : wanted", "invoice.feePolicy === 'seller_pays' ? grossForNet(wanted) : wanted"],
      ["invoice.feePolicy === 'payer_pays' ? grossForNet(wanted) : wanted", 'grossForNet(wanted)'],
    ] as const) {
      expect(cliSrc).toContain(from);
      expect(shape(cliSrc.replace(from, to), /function fixedNetAmount\(/), `mutation ${to} was not detected`).toBeUndefined();
    }
  });
});
