import { describe, expect, it } from 'vitest';
import { suggestCheapestChain, type ChainFeeQuote } from './cheapest.js';
import { buildFeePrivacyPreview, DEFAULT_FEE_SCHEDULE } from './preview.js';
import { adviseSweepTiming } from './timing.js';

const RECIPIENT = '0x1111111111111111111111111111111111111111';
const ATTACKER = '0x2222222222222222222222222222222222222222';
const NOW = 1_700_000_000n;

describe('ux-fees snapshot and validation hardening regressions (2026-12-27)', () => {
  it('buildFeePrivacyPreview snapshots feeRecipient, routerFeeBps, and guards null nested objects', () => {
    let recReads = 0;
    let bpsReads = 0;
    const out = buildFeePrivacyPreview({
      asset: { id: 'usdc', symbol: 'USDC', decimals: 6 },
      amount: 100_000n,
      route: 'router',
      amountMode: 'net',
      feeSchedule: {
        ...DEFAULT_FEE_SCHEDULE,
        get routerFeeBps(): number {
          bpsReads++;
          return bpsReads === 1 ? 25 : 10_000;
        },
      },
      get feeRecipient(): string {
        recReads++;
        return recReads === 1 ? RECIPIENT : ATTACKER;
      },
      recipientFromSignedManifest: true,
      privacy: { usesStealthAddress: true, sweepMode: 'self', timingJitter: true },
    });
    expect(out.canProceed).toBe(true);
    expect(out.lines.find((l) => l.id === 'F-PAY')?.recipient).toBe(RECIPIENT);
    expect(recReads).toBe(1);
    expect(bpsReads).toBe(1);

    expect(() =>
      buildFeePrivacyPreview({
        asset: { id: 'usdc', symbol: 'USDC', decimals: 6 },
        amount: 100_000n,
        route: 'direct',
        amountMode: 'gross',
        feeSchedule: null as unknown as typeof DEFAULT_FEE_SCHEDULE,
        privacy: { usesStealthAddress: true, sweepMode: 'self', timingJitter: true },
      }),
    ).toThrowError(expect.objectContaining({ code: 'INVALID_INPUT' }));
  });

  it('suggestCheapestChain snapshots quotes once, enforces duplicate exclusion, rejects invalid rates, and bounds supportedChainIds', () => {
    let chainReads = 0;
    const baseQuote: Omit<ChainFeeQuote, 'chainId' | 'name'> = {
      nativeSymbol: 'ETH',
      nativeDecimals: 18,
      enabled: true,
      gasUnits: 21_000n,
      maxFeePerGas: 1_000_000_000n,
      checkout: 'enforced',
      checkoutBps: 25,
      blockTimeMs: 12_000,
      finalityDepth: 2,
      quotedAt: NOW,
    };
    const q1: ChainFeeQuote = {
      ...baseQuote,
      get chainId(): number {
        chainReads++;
        return chainReads === 1 ? 1 : 2;
      },
      name: 'Chain A',
    };
    const q2: ChainFeeQuote = { ...baseQuote, chainId: 1, name: 'Chain B' };
    const dup = suggestCheapestChain([q1, q2], { gross: 1_000_000n, tokenDecimals: 6 }, { now: NOW });
    expect(chainReads).toBe(1);
    expect(dup.status).toBe('none');
    expect(dup.excluded[0]?.reason).toBe('duplicate_chain');

    expect(() =>
      suggestCheapestChain(
        [q2],
        { gross: 1_000_000n, tokenDecimals: 6 },
        { now: NOW },
        { fiatCurrency: 'bad', native: {}, token: { answer: 100_000_000n, decimals: 8, asOf: NOW } },
      ),
    ).toThrowError(expect.objectContaining({ code: 'INVALID_INPUT' }));

    let ethRateReads = 0;
    const ethRate = { answer: 200_000_000_000n, decimals: 8, asOf: NOW };
    const q3: ChainFeeQuote = { ...baseQuote, chainId: 10, name: 'Chain C', maxFeePerGas: 2_000_000_000n };
    const priced = suggestCheapestChain(
      [q2, q3],
      { gross: 1_000_000n, tokenDecimals: 6 },
      { now: NOW },
      {
        fiatCurrency: 'USD',
        native: {
          get ETH() {
            ethRateReads++;
            return ethRateReads === 1 ? ethRate : { answer: 1n, decimals: 8, asOf: NOW };
          },
        },
        token: { answer: 100_000_000n, decimals: 8, asOf: NOW },
      },
    );
    expect(ethRateReads).toBe(1);
    expect(priced.status).toBe('ok');
    expect(priced.mode).toBe('fiat');
  });

  it('adviseSweepTiming snapshots history and valueNative once', () => {
    let valReads = 0;
    const out = adviseSweepTiming({
      history: [10n, 20n, 30n, 40n],
      now: NOW,
      gasUnits: 100_000n,
      get valueNative(): bigint {
        valReads++;
        return valReads === 1 ? 1_000_000n : 0n;
      },
    });
    expect(valReads).toBe(1);
    expect(typeof out.feeBpsOfValue).toBe('number');
  });
});
