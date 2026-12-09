// Differential: independent oracle vs @ghostpay/chain-adapters fee math (production TypeScript).
// Boundary vectors here; seeded random campaigns live in src/fuzz/.
import {
  MAX_ROUTER_GROSS,
  assertSponsorFeeAcceptable,
  calculateBuffer,
  grossForNet,
  routerFee,
  routerNet,
  routerSplit,
  sponsorFee,
} from '@ghostpay/chain-adapters';
import { describe, expect, it } from 'vitest';
import { ORACLE_MAX_GROSS, ORACLE_MAX_NET, expectRouterPayment, oracleGrossForNet, oracleRouterFee } from '../oracle/router.js';
import { UINT256_MAX } from '../oracle/spec.js';
import { expectBuffer, expectSponsorFee, sponsorQuoteAcceptable } from '../oracle/sweep.js';
import { boundaryGrosses, boundaryNets, tryCall } from './vectors.testutil.js';

describe('router fee: oracle vs chain-adapters', () => {
  it('agrees on the representable bound', () => {
    expect(MAX_ROUTER_GROSS).toBe(ORACLE_MAX_GROSS);
  });

  it('agrees on fee, net and split at every boundary gross', () => {
    for (const g of boundaryGrosses()) {
      const o = expectRouterPayment({ gross: g, minNet: 0n, metadataNet: g - (g <= ORACLE_MAX_GROSS ? oracleRouterFee(g) : 0n) });
      const fee = tryCall(() => routerFee(g));
      const net = tryCall(() => routerNet(g));
      const split = tryCall(() => routerSplit(g));
      if (o.kind === 'success') {
        expect(fee, `fee(${g})`).toEqual({ ok: true, value: o.fee });
        expect(net, `net(${g})`).toEqual({ ok: true, value: o.net });
        expect(split).toEqual({ ok: true, value: { gross: g, fee: o.fee, net: o.net } });
      } else {
        // The router reverts or the value is not a uint256: production must refuse the net/split too.
        expect(net.ok, `net(${g}) must fail closed`).toBe(false);
        expect(split.ok).toBe(false);
        if (g !== 0n) expect(fee.ok, `fee(${g}) must fail closed`).toBe(false);
      }
    }
  });
});

describe('gross-for-net: oracle vs chain-adapters', () => {
  it('agrees at every boundary net, including the representable maximum', () => {
    const mismatches: string[] = [];
    for (const n of boundaryNets()) {
      const o = oracleGrossForNet(n);
      const p = tryCall(() => grossForNet(n));
      if (o.kind === 'ok') {
        if (!(p.ok && p.value === o.gross)) mismatches.push(`net=${n}: oracle ${o.gross}, production ${p.ok ? p.value : `threw ${p.error}`}`);
      } else if (p.ok) {
        mismatches.push(`net=${n}: oracle ${o.kind}, production returned ${p.value}`);
      }
    }
    // Recorded finding FIN-F01 (owner #796/#897) is asserted separately below; everything else must agree.
    expect(mismatches.filter((m) => !m.startsWith(`net=${ORACLE_MAX_NET}:`))).toEqual([]);
  });

  it('FIN-F01: at the maximum representable net production fails closed or agrees, never returns a wrong gross', () => {
    const o = oracleGrossForNet(ORACLE_MAX_NET);
    expect(o).toEqual({ kind: 'ok', gross: ORACLE_MAX_GROSS });
    const p = tryCall(() => grossForNet(ORACLE_MAX_NET));
    // main b40f2eca throws INVALID_INPUT here (owner #796/#897); after their fix it must return ORACLE_MAX_GROSS.
    if (p.ok) expect(p.value).toBe(ORACLE_MAX_GROSS);
    else expect(p.error).toMatch(/net too large/);
  });
});

describe('sponsor fee and buffer: oracle vs chain-adapters', () => {
  const amounts = [1n, 2n, 33n, 34n, 199n, 200n, 201n, 399n, 400n, 10_000n, 10n ** 6n, 10n ** 18n, 2n ** 128n, UINT256_MAX / 300n];
  const gases = [0n, 1n, 9n, 10n, 11n, 45n, 46n, 101n, 10n ** 6n, 10n ** 20n];

  it('production sponsor fee lies in the oracle interval, below the amount and within the cap', () => {
    for (const a of amounts) {
      for (const g of gases) {
        const o = expectSponsorFee(a, g);
        const p = tryCall(() => sponsorFee(a, g));
        expect(o.kind).toBe('ok');
        expect(p.ok, `sponsorFee(${a},${g})`).toBe(true);
        if (o.kind !== 'ok' || !p.ok) continue;
        expect(p.value.fee >= o.value.lo && p.value.fee <= o.value.hi, `fee ${p.value.fee} not in [${o.value.lo},${o.value.hi}]`).toBe(true);
        expect(p.value.fee + p.value.net).toBe(a);
        expect(p.value.fee < a).toBe(true);
        expect(p.value.fee <= o.value.cap).toBe(true);
        if (p.value.capped) expect(p.value.fee).toBe(o.value.cap);
        if (o.value.hi < o.value.cap) expect(p.value.capped).toBe(false);
      }
    }
    expect(tryCall(() => sponsorFee(0n, 0n)).ok).toBe(false);
  });

  it('production quote acceptance equals the oracle rule', () => {
    for (const a of amounts) {
      for (const q of [0n, 1n, a - 1n, a, a + 1n, (a * 300n) / 10_000n, (a * 300n) / 10_000n + 1n]) {
        if (q < 0n) continue;
        const ok = tryCall(() => {
          assertSponsorFeeAcceptable(a, q);
        }).ok;
        expect(ok, `accept(${a},${q})`).toBe(sponsorQuoteAcceptable(a, q));
      }
    }
  });

  it('production gas buffer equals the oracle ceiling and fails closed where the oracle does', () => {
    for (const [gas, fee, safety] of [
      [21_000n, 3n, 2_000n], [1n, 1n, 0n], [1n, 1n, 1n], [7n, 13n, 333n], [10n ** 7n, 10n ** 12n, 2_000n], [0n, 1n, 0n], [1n, 0n, 0n], [UINT256_MAX, 2n, 0n], [UINT256_MAX, 1n, 1n],
    ] as Array<[bigint, bigint, bigint]>) {
      const o = expectBuffer(gas, fee, safety);
      const p = tryCall(() => calculateBuffer({ estimatedSweepGas: gas, maxFeePerGas: fee, safetyBps: safety }));
      if (o.kind === 'ok') expect(p, `buffer(${gas},${fee},${safety})`).toEqual({ ok: true, value: o.bufferWei });
      else expect(p.ok, `buffer(${gas},${fee},${safety}) must fail closed`).toBe(false);
    }
  });
});
