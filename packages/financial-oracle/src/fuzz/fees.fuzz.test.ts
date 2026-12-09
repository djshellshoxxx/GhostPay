// Campaigns E1-E3: arithmetic/rounding, gross/net conversion and fee boundaries (oracle vs chain-adapters).
import { MAX_ROUTER_GROSS, assertSponsorFeeAcceptable, grossForNet, routerFee, routerNet, routerSplit, sponsorFee } from '@ghostpay/chain-adapters';
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { ceil, cmp, floor, int, mul, rat } from '../oracle/rational.js';
import { ORACLE_MAX_GROSS, ORACLE_MAX_NET, expectRouterPayment, oracleGrossForNet, oracleRouterFee } from '../oracle/router.js';
import { SPEC, UINT256_MAX } from '../oracle/spec.js';
import { expectSponsorFee, sponsorQuoteAcceptable } from '../oracle/sweep.js';
import { tryCall } from '../differential/vectors.testutil.js';
import { campaign, grossArb, netArb } from './campaign.testutil.js';

describe('E1 arithmetic and rounding (250,000 full budget)', () => {
  it('rational floor/ceil identities hold for random fractions', () => {
    campaign('E1a-rational-rounding', 1, 125_000, fc.tuple(fc.bigInt({ min: -(2n ** 260n), max: 2n ** 260n }), fc.bigInt({ min: 1n, max: 2n ** 130n })), ([n, d]) => {
      const r = rat(n, d);
      const f = floor(r);
      const c = ceil(r);
      // f <= r < f + 1 and c - 1 < r <= c, by exact cross-multiplication
      expect(f * r.d <= r.n && r.n < (f + 1n) * r.d).toBe(true);
      expect((c - 1n) * r.d < r.n && r.n <= c * r.d).toBe(true);
      expect(c - f === (r.n % r.d === 0n ? 0n : 1n)).toBe(true);
    });
  });
  it('router fee: oracle == production for every representable gross; production fails closed elsewhere', () => {
    campaign('E1b-router-fee-differential', 2, 125_000, grossArb, (g) => {
      const o = expectRouterPayment({ gross: g, minNet: 0n, metadataNet: g <= ORACLE_MAX_GROSS ? g - oracleRouterFee(g) : 0n });
      const split = tryCall(() => routerSplit(g));
      if (o.kind === 'success') {
        expect(split).toEqual({ ok: true, value: { gross: g, fee: o.fee, net: o.net } });
        expect(o.fee + o.net).toBe(g);
        expect(cmp(int(o.fee), mul(int(g), SPEC.routerFeeRate)) <= 0).toBe(true);
      } else {
        expect(split.ok).toBe(false);
        expect(tryCall(() => routerNet(g)).ok).toBe(false);
        if (g > MAX_ROUTER_GROSS) expect(tryCall(() => routerFee(g)).ok).toBe(false);
      }
    });
  });
});

describe('E2 gross/net conversion (100,000 full budget)', () => {
  it('production grossForNet equals the oracle minimal gross or fails closed only at FIN-F01', () => {
    campaign('E2-gross-for-net-differential', 3, 100_000, netArb, (n) => {
      const o = oracleGrossForNet(n);
      const p = tryCall(() => grossForNet(n));
      if (o.kind === 'ok') {
        if (p.ok) expect(p.value).toBe(o.gross);
        else expect(n, `production refused representable net ${n}: ${p.error}`).toBe(ORACLE_MAX_NET);
        // N-2 / N-3 / N-5
        expect(o.gross - oracleRouterFee(o.gross)).toBe(n);
        if (o.gross > 1n) expect(o.gross - 1n - oracleRouterFee(o.gross - 1n) < n).toBe(true);
      } else {
        expect(p.ok, `production returned ${p.ok ? p.value : ''} for ${o.kind} net ${n}`).toBe(false);
      }
    });
  });
  it('repeated gross->net->gross conversion is stable', () => {
    campaign('E2b-conversion-stability', 4, 20_000, fc.bigInt({ min: 1n, max: ORACLE_MAX_GROSS }), (g) => {
      const n = g - oracleRouterFee(g);
      const back = oracleGrossForNet(n);
      expect(back.kind === 'ok' && back.gross <= g && back.gross - oracleRouterFee(back.gross) === n).toBe(true);
      const p = tryCall(() => grossForNet(routerNet(g)));
      if (p.ok) expect(routerNet(p.value)).toBe(routerNet(g));
    });
  });
});

describe('E3 fee boundaries (100,000 full budget)', () => {
  const amountArb = fc.oneof(grossArb, fc.bigInt({ min: 1n, max: 100_000n })).filter((a) => a >= 1n && a <= UINT256_MAX);
  const gasArb = fc.oneof(fc.bigInt({ min: 0n, max: 10_000n }), fc.bigInt({ min: 0n, max: 2n ** 200n }));
  it('sponsor fee lies in the oracle interval; the cap is never exceeded; fee < amount', () => {
    campaign('E3a-sponsor-fee-differential', 5, 60_000, fc.tuple(amountArb, gasArb), ([a, gas]) => {
      const o = expectSponsorFee(a, gas);
      const p = tryCall(() => sponsorFee(a, gas));
      expect(o.kind).toBe('ok');
      if (o.kind !== 'ok') return;
      if (!p.ok) {
        // Production may refuse inputs whose intermediate product exceeds uint256; record, never accept silently.
        expect(gas * 110n > UINT256_MAX || a * 300n > UINT256_MAX, `sponsorFee(${a},${gas}) threw ${p.error}`).toBe(true);
        return;
      }
      expect(p.value.fee >= o.value.lo && p.value.fee <= o.value.hi).toBe(true);
      expect(p.value.fee + p.value.net).toBe(a);
      expect(p.value.fee < a && p.value.fee <= o.value.cap).toBe(true);
    });
  });
  it('quote acceptance equals the oracle rule', () => {
    campaign('E3b-sponsor-acceptance', 6, 40_000, fc.tuple(amountArb, fc.bigInt({ min: 0n, max: 2n ** 64n })), ([a, q]) => {
      const quote = q % (a + 2n);
      const p = tryCall(() => {
        assertSponsorFeeAcceptable(a, quote);
      });
      expect(p.ok).toBe(sponsorQuoteAcceptable(a, quote));
    });
  });
});
