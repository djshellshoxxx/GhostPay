/**
 * R2-CV-GAP (fee part, spec CV-01): exhaustive agreement of the fee-terms model with an independent step search for
 * EVERY D5 rate (900..3199) and EVERY amount 1..5000, for both fee responsibilities.
 *
 * Oracle: plain `number` arithmetic (every product here is below 2^53), no formula shared with fee-terms.ts. For the
 * sender-pays gross the oracle walks `g = a, a+1, ...` until `g - floor(g * r / 10^6) >= a`; because that net grows by
 * 0 or 1 per step, the first hit is the minimal gross and must net exactly `a`. The recipient-pays split is the same
 * floor rule on `a` itself.
 *
 * The amounts 1..1111 are below the sampled-term dust bound, so the arithmetic is driven with the `protocol-fixed`
 * label (the rate arithmetic does not check the CT-1 pairing; `assertFeeEnforceable` does) and the refusal itself is
 * pinned separately at the boundary for every rate. Sharded in four rate ranges so the file stays well under 30 s.
 */
import { describe, expect, it } from 'vitest';
import { toResult } from '../errors.js';
import { expectedNetFor, grossForAmount, splitTransferred } from './fee-terms.js';
import { SAMPLED_MIN_AMOUNT_EXCLUSIVE, type FeeTermsV1 } from './model.js';

const AMOUNT_MAX = 5000;
const DUST = Number(SAMPLED_MIN_AMOUNT_EXCLUSIVE);
const SCALE = 1_000_000;
const termsAt = (ratePpm: number, responsibility: 'sender' | 'recipient', rateSource: 'sampled' | 'protocol-fixed'): FeeTermsV1 => ({
  schema: 'ghostpay.p13.fee-terms/v1',
  ratePpm,
  rateSource,
  basis: 'transferred',
  rounding: 'floor',
  responsibility,
  collection: 'confidential',
});
const codeOf = (fn: () => unknown): string => {
  const r = toResult(fn);
  return r.ok ? 'ok' : r.code;
};

/** Independent oracle: net of a transferred amount, in plain numbers. */
const feeNum = (t: number, r: number): number => Math.floor((t * r) / SCALE);
const netNum = (t: number, r: number): number => t - feeNum(t, r);

/** Returns the first few disagreements (empty when the model equals the oracle everywhere in the shard). */
function disagreements(rateFrom: number, rateTo: number): { bad: string[]; checked: number } {
  const bad: string[] = [];
  let checked = 0;
  const note = (msg: string): void => {
    if (bad.length < 8) bad.push(msg);
  };
  for (let r = rateFrom; r <= rateTo; r++) {
    const senderFixed = termsAt(r, 'sender', 'protocol-fixed');
    const senderSampled = termsAt(r, 'sender', 'sampled');
    const recipientFixed = termsAt(r, 'recipient', 'protocol-fixed');
    const recipientSampled = termsAt(r, 'recipient', 'sampled');
    for (let a = 1; a <= AMOUNT_MAX; a++) {
      const amount = BigInt(a);
      const dust = a <= DUST;
      // sender pays: minimal gross by step search
      let g = a;
      while (netNum(g, r) < a) g++;
      if (netNum(g, r) !== a) note(`oracle r=${String(r)} a=${String(a)}`);
      const gross = grossForAmount(amount, dust ? senderFixed : senderSampled);
      if (gross !== BigInt(g)) note(`sender gross r=${String(r)} a=${String(a)}`);
      const split = splitTransferred(gross, senderFixed);
      const fee = feeNum(g, r);
      if (split.gross !== BigInt(g) || split.fee !== BigInt(fee) || split.net !== BigInt(g - fee)) note(`sender split r=${String(r)} a=${String(a)}`);
      if (split.net !== amount || split.net + split.fee !== split.gross) note(`sender conservation r=${String(r)} a=${String(a)}`);
      if (g > a && netNum(g - 1, r) >= a) note(`sender minimality r=${String(r)} a=${String(a)}`);
      if (expectedNetFor(amount, dust ? senderFixed : senderSampled) !== amount) note(`sender net r=${String(r)} a=${String(a)}`);
      // recipient pays: the invoice amount is the gross
      const rt = dust ? recipientFixed : recipientSampled;
      if (grossForAmount(amount, rt) !== amount) note(`recipient gross r=${String(r)} a=${String(a)}`);
      const rs = splitTransferred(amount, recipientFixed);
      const rfee = feeNum(a, r);
      if (rs.gross !== amount || rs.fee !== BigInt(rfee) || rs.net !== BigInt(a - rfee) || rs.net + rs.fee !== amount) note(`recipient split r=${String(r)} a=${String(a)}`);
      if (expectedNetFor(amount, rt) !== BigInt(a - rfee)) note(`recipient net r=${String(r)} a=${String(a)}`);
      checked += 2;
    }
  }
  return { bad, checked };
}

const SHARDS: readonly (readonly [number, number])[] = [
  [900, 1474],
  [1475, 2049],
  [2050, 2624],
  [2625, 3199],
];

describe('CV-01 exhaustive: every rate 900..3199 x every amount 1..5000, both responsibilities', () => {
  for (const [from, to] of SHARDS) {
    it(`rates ${String(from)}..${String(to)} agree with the independent step search`, () => {
      const { bad, checked } = disagreements(from, to);
      expect(bad).toEqual([]);
      expect(checked).toBe((to - from + 1) * AMOUNT_MAX * 2);
    });
  }

  it('the shards partition 900..3199 exactly', () => {
    expect(SHARDS[0]?.[0]).toBe(900);
    expect(SHARDS[SHARDS.length - 1]?.[1]).toBe(3199);
    SHARDS.slice(1).forEach(([from], i) => expect(from).toBe((SHARDS[i] as readonly [number, number])[1] + 1));
  });

  it('the oracle itself is minimal: one gross less never nets the amount (self-check on a sample of rates)', () => {
    for (const r of [900, 1234, 2500, 3199]) {
      for (let a = 1; a <= AMOUNT_MAX; a++) {
        let g = a;
        while (netNum(g, r) < a) g++;
        expect(g === a || netNum(g - 1, r) < a).toBe(true);
      }
    }
  });

  it('the dust rule at its boundary holds for every rate: <= 1111 refused as sampled, 1112 accepted', () => {
    for (let r = 900; r <= 3199; r++) {
      for (const responsibility of ['sender', 'recipient'] as const) {
        const t = termsAt(r, responsibility, 'sampled');
        const refused = [1n, BigInt(DUST)].map((a) => codeOf(() => grossForAmount(a, t)) + codeOf(() => expectedNetFor(a, t)));
        expect(refused).toEqual(['P13_FEE_UNSUPPORTED' + 'P13_FEE_UNSUPPORTED', 'P13_FEE_UNSUPPORTED' + 'P13_FEE_UNSUPPORTED']);
        expect(codeOf(() => grossForAmount(BigInt(DUST + 1), t))).toBe('ok');
      }
    }
  });
});
