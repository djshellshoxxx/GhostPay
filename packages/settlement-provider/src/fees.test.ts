import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { SettlementError } from './errors.js';
import {
  REQUIRED_FEE_KINDS, assertDisclosureComplete, assertFeeConservation, feeFromBps, renderFeeSummary, validateFeeDisclosure,
  type FeeComponent, type FeeDisclosure,
} from './fees.js';

const SEED = 0xfee5;
const code = (f: () => unknown): string => {
  try {
    f();
  } catch (e) {
    if (e instanceof SettlementError) return e.code;
    throw e;
  }
  return 'NO_ERROR';
};

const TUSD = { id: '0x7e57000000000000000000000000000000000001', symbol: 'tUSD', decimals: 6 } as const;
const ETH = { id: 'native', symbol: 'tETH', decimals: 18 } as const;
const NOW = 1_800_000_000;

const shieldFee: FeeComponent = { kind: 'protocol-shield', payer: 'sender', asset: TUSD, amount: { kind: 'exact', value: 2_500n }, bps: 25, deductedFromAmount: true, source: 'on-chain-read' };
const gas: FeeComponent = { kind: 'network-gas', payer: 'sender', asset: ETH, amount: { kind: 'bounded', min: 10n ** 12n, max: 3n * 10n ** 12n }, deductedFromAmount: false, source: 'estimate' };
const service: FeeComponent = { kind: 'ghostpay-service', payer: 'sender', asset: TUSD, amount: { kind: 'exact', value: 0n }, deductedFromAmount: true, source: 'quote' };
const base: FeeDisclosure = { asset: TUSD, grossAmount: 1_000_000n, netAmount: 997_500n, components: [shieldFee, gas, service], expiresAt: NOW + 60 };

describe('fee disclosure', () => {
  it('accepts a complete, conserving disclosure and returns a frozen copy', () => {
    const d = assertDisclosureComplete(base, ['protocol-shield'], NOW);
    expect(Object.isFrozen(d) && Object.isFrozen(d.components)).toBe(true);
    expect(REQUIRED_FEE_KINDS).toEqual(['network-gas', 'ghostpay-service']);
  });

  it('refuses authorization when any component is unknown or a required kind is missing', () => {
    const unknown = { ...base, components: [shieldFee, { ...gas, amount: { kind: 'unknown' as const } }, service] };
    expect(code(() => assertDisclosureComplete(unknown, [], NOW))).toBe('FEE_DISCLOSURE_INCOMPLETE');
    const noService = { ...base, netAmount: 997_500n, components: [shieldFee, gas] };
    expect(code(() => assertDisclosureComplete(noService, [], NOW))).toBe('FEE_DISCLOSURE_INCOMPLETE');
    expect(code(() => assertDisclosureComplete(base, ['broadcaster'], NOW))).toBe('FEE_DISCLOSURE_INCOMPLETE');
    expect(code(() => assertDisclosureComplete(base, ['bogus' as never], NOW))).toBe('INVALID_INPUT');
  });

  it('refuses expired quotes', () => {
    expect(code(() => assertDisclosureComplete(base, [], NOW + 60))).toBe('QUOTE_EXPIRED');
    expect(code(() => assertDisclosureComplete(base, [], Number.NaN))).toBe('INVALID_INPUT');
  });

  it('checks conservation with bigint: gross = net + deducted exact fees', () => {
    expect(() => assertFeeConservation(base)).not.toThrow();
    expect(code(() => assertFeeConservation({ ...base, netAmount: 997_501n }))).toBe('FEE_CONSERVATION');
    expect(code(() => assertFeeConservation({ ...base, netAmount: 997_499n }))).toBe('FEE_CONSERVATION');
    const boundedDeducted = { ...base, components: [{ ...shieldFee, amount: { kind: 'bounded' as const, min: 1n, max: 3_000n } }, gas, service] };
    expect(code(() => assertFeeConservation(boundedDeducted))).toBe('FEE_CONSERVATION');
    const otherAsset = { ...base, components: [{ ...shieldFee, asset: ETH }, gas, service] };
    expect(code(() => assertFeeConservation(otherAsset))).toBe('FEE_CONSERVATION');
    const badBps = { ...base, components: [{ ...shieldFee, bps: 30 }, gas, service] };
    expect(code(() => assertFeeConservation(badBps))).toBe('FEE_CONSERVATION');
  });

  it('validates every field (fail closed on junk)', () => {
    const bad: unknown[] = [
      null, {}, { ...base, grossAmount: 0n }, { ...base, grossAmount: 1 }, { ...base, netAmount: -1n }, { ...base, netAmount: 2_000_000n },
      { ...base, components: 'x' }, { ...base, expiresAt: 1.5 }, { ...base, asset: { ...TUSD, decimals: 40 } },
      { ...base, asset: { ...TUSD, id: '0xABC' } }, { ...base, asset: { ...TUSD, symbol: '' } }, { ...base, asset: null },
      { ...base, components: [{ ...gas, kind: 'tip' }] }, { ...base, components: [{ ...gas, payer: 'nobody' }] },
      { ...base, components: [{ ...gas, source: 'guess' }] }, { ...base, components: [{ ...gas, bps: 10_001 }] },
      { ...base, components: [{ ...gas, bps: 1.5 }] }, { ...base, components: [{ ...gas, deductedFromAmount: 'no' }] },
      { ...base, components: [{ ...gas, amount: { kind: 'exact', value: -1n } }] },
      { ...base, components: [{ ...gas, amount: { kind: 'bounded', min: 5n, max: 4n } }] },
      { ...base, components: [{ ...gas, amount: { kind: 'bounded', min: -1n, max: 4n } }] },
      { ...base, components: [{ ...gas, amount: { kind: 'maybe' } }] }, { ...base, components: [{ ...gas, amount: null }] },
      { ...base, components: [gas, gas] }, { ...base, components: [null] },
    ];
    for (const b of bad) expect(code(() => validateFeeDisclosure(b))).toBe('INVALID_INPUT');
  });

  it('feeFromBps rounds explicitly with bigint', () => {
    expect(feeFromBps(1_000_000n, 25, 'floor')).toBe(2_500n);
    expect(feeFromBps(1_001n, 25, 'floor')).toBe(2n);
    expect(feeFromBps(1_001n, 25, 'ceil')).toBe(3n);
    expect(feeFromBps(1_000n, 0, 'ceil')).toBe(0n);
    expect(code(() => feeFromBps(-1n, 25, 'floor'))).toBe('INVALID_INPUT');
    expect(code(() => feeFromBps(1n, 10_001, 'floor'))).toBe('INVALID_INPUT');
  });

  it('renders a plain-language summary without floats', () => {
    const lines = renderFeeSummary(assertDisclosureComplete(base, [], NOW));
    expect(lines).toEqual([
      'Amount: 1 tUSD; credited after deducted fees: 0.9975 tUSD; fees paid on top are listed separately.',
      'Protocol shield fee: 0.0025 tUSD (0.25%), deducted from the amount, paid by the sender, read on-chain, exact.',
      'Network gas: between 0.000001 and 0.000003 tETH, paid on top, paid by the sender, estimated, bounded.',
      'GhostPay service fee: 0 tUSD, deducted from the amount, paid by the sender, quoted, exact.',
    ]);
    const withUnknown = renderFeeSummary({ ...base, components: [{ ...gas, amount: { kind: 'unknown' } }] });
    expect(withUnknown[1]).toBe('Network gas: UNKNOWN, paid on top, paid by the sender, estimated, unknown.');
  });

  it('property: conservation holds exactly when net = gross - sum(deducted)', () => {
    fc.assert(
      fc.property(
        fc.bigInt({ min: 1n, max: 2n ** 120n }),
        fc.integer({ min: 0, max: 10_000 }),
        fc.bigInt({ min: -3n, max: 3n }),
        (gross, bps, delta) => {
          const fee = feeFromBps(gross, bps, 'floor');
          const d: FeeDisclosure = {
            ...base,
            grossAmount: gross,
            netAmount: gross - fee + delta,
            components: [{ ...shieldFee, bps, amount: { kind: 'exact', value: fee } }, gas, service],
          };
          const ok = code(() => assertFeeConservation(d)) === 'NO_ERROR';
          const net = gross - fee + delta;
          if (net < 0n || net > gross) return code(() => assertFeeConservation(d)) === 'INVALID_INPUT';
          return ok === (delta === 0n);
        },
      ),
      { seed: SEED, numRuns: 1500 },
    );
  });
});
