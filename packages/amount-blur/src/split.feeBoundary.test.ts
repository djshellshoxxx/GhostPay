import { describe, expect, it } from 'vitest';
import { seeded } from './rng.testutil.js';
import { planSplit, reviewPlan, type PlanOptions } from './split.js';

// Qualify the existing dormant caller only. These tests neither enable splitting nor
// change its floor-rounded per-part fee semantics.
const MAX_GROSS = ((1n << 256n) - 1n) / 25n;
const forwardNet = (gross: bigint): bigint => gross - gross / 400n;
const MAX_NET = forwardNet(MAX_GROSS);

function oracleGross(net: bigint): bigint {
  let low = 1n;
  let high = MAX_GROSS;
  while (low < high) {
    const middle = (low + high) / 2n;
    if (forwardNet(middle) < net) low = middle + 1n;
    else high = middle;
  }
  return low;
}

const options = (invoiceNet: bigint, k: number): PlanOptions => ({
  mode: 'split', chainId: 84532, decimals: 6, invoiceNet,
  kMin: k, kMax: k, minPartBase: 400n,
  gapMinSec: 1, gapMaxSec: 2, horizonSec: 3600, expiresInSec: 86_400,
  roundMaxBps: 0, random: seeded(796 + k),
});

describe('planSplit fee-inverse caller boundaries', () => {
  it.each([
    { k: 2, belowMax: 0n }, { k: 4, belowMax: 0n }, { k: 8, belowMax: 0n },
    { k: 2, belowMax: 1n }, { k: 4, belowMax: 1n }, { k: 8, belowMax: 1n },
  ])('preserves the aggregate gross and part floors for $k parts at maxNet - $belowMax', ({ k, belowMax }) => {
    const invoiceNet = MAX_NET - belowMax;
    const expectedGross = oracleGross(invoiceNet);
    const plan = planSplit(options(invoiceNet, k));
    expect(plan.parts).toHaveLength(k);
    expect(plan.grossTotal).toBe(expectedGross);
    expect(plan.snapSlackGross).toBe(0n);
    expect(forwardNet(expectedGross)).toBe(invoiceNet);
    expect(forwardNet(expectedGross - 1n)).toBeLessThan(invoiceNet);

    let grossTotal = 0n;
    let feeTotal = 0n;
    let netTotal = 0n;
    for (const part of plan.parts) {
      expect(part.gross).toBeGreaterThanOrEqual(400n);
      expect(part.gross).toBeLessThanOrEqual(MAX_GROSS);
      expect(part.fee).toBe(part.gross / 400n);
      expect(part.net).toBe(part.gross - part.fee);
      grossTotal += part.gross;
      feeTotal += part.fee;
      netTotal += part.net;
    }
    expect(plan).toMatchObject({ grossTotal, feeTotal, netTotal });
    expect(grossTotal).toBe(netTotal + feeTotal);
    expect(netTotal).toBeGreaterThanOrEqual(invoiceNet);
    expect(netTotal - invoiceNet).toBeLessThanOrEqual(BigInt(k - 1));
    expect(plan.overpayNet).toBe(netTotal - invoiceNet);
    expect(reviewPlan(plan)).toMatchObject({
      grossTotal, feeTotal, netTotal, feeDeltaBase: grossTotal / 400n - feeTotal,
      overpayNet: netTotal - invoiceNet, walletPrompts: k,
    });
  });

  it('rejects the next net above the single-router gross bound for every tested part count', () => {
    for (const k of [2, 4, 8]) {
      expect(() => planSplit(options(MAX_NET + 1n, k))).toThrow(expect.objectContaining({ code: 'INVALID_INPUT' }));
    }
  });

  it('preserves the two-part minimum floor at the 798/799-net boundary', () => {
    expect(() => planSplit(options(798n, 2))).toThrow(expect.objectContaining({ code: 'PART_BELOW_FLOOR' }));
    const plan = planSplit(options(799n, 2));
    expect(plan.parts.map((part) => part.gross).sort((a, b) => a < b ? -1 : 1)).toEqual([400n, 401n]);
    expect(plan).toMatchObject({ grossTotal: 801n, feeTotal: 2n, netTotal: 799n, overpayNet: 0n, snapSlackGross: 0n });
  });
});
