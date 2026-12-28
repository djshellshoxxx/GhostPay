import { describe, expect, it } from 'vitest';
import { suggestCheapestChain, type ChainFeeQuote } from './cheapest.js';
import { buildFeePrivacyPreview, DEFAULT_FEE_SCHEDULE } from './preview.js';
import { adviseSweepTiming } from './timing.js';

const RECIPIENT = '0x1111111111111111111111111111111111111111';
const ATTACKER = '0x2222222222222222222222222222222222222222';
const NOW = 1_700_000_000n;
const quote: ChainFeeQuote = {
  chainId: 1,
  name: 'Chain A',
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
const payment = { gross: 1_000_000n, tokenDecimals: 6 };
const token = { answer: 1n, decimals: 0, asOf: NOW };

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
    const q1: ChainFeeQuote = {
      ...quote,
      get chainId(): number {
        chainReads++;
        return chainReads === 1 ? 1 : 2;
      },
    };
    const q2: ChainFeeQuote = { ...quote, name: 'Chain B' };
    const dup = suggestCheapestChain([q1, q2], payment, { now: NOW });
    expect(chainReads).toBe(1);
    expect(dup.status).toBe('none');
    expect(dup.excluded[0]?.reason).toBe('duplicate_chain');

    expect(() =>
      suggestCheapestChain([q2], payment, { now: NOW }, { fiatCurrency: 'bad', native: {}, token }),
    ).toThrowError(expect.objectContaining({ code: 'INVALID_INPUT' }));
    expect(() =>
      suggestCheapestChain(
        [q2],
        payment,
        { now: NOW },
        { fiatCurrency: 'USD', native: null as never, token },
      ),
    ).toThrowError(expect.objectContaining({ code: 'INVALID_INPUT' }));
    const atLimit = Array.from({ length: 1024 }, (_, i) => i + 1);
    expect(suggestCheapestChain([q2], payment, { now: NOW, supportedChainIds: atLimit }).bestChainId).toBe(1);
    for (const supportedChainIds of [new Array<number>(1), Array<number>(1025).fill(1), [0]]) {
      expect(() => suggestCheapestChain([q2], payment, { now: NOW, supportedChainIds })).toThrowError(
        expect.objectContaining({ code: 'INVALID_INPUT' }),
      );
    }
  });

  it('uses one native rate for all quotes with the same symbol', () => {
    let rateReads = 0;
    const native = {
      get ETH() {
        rateReads++;
        return { answer: rateReads === 1 ? 2_000n : 1n, decimals: 0, asOf: NOW };
      },
    };
    const quotes = [quote, { ...quote, chainId: 2 }];
    const result = suggestCheapestChain(
      quotes,
      payment,
      { now: NOW },
      {
        fiatCurrency: 'USD',
        token,
        native,
      },
    );
    expect(rateReads).toBe(1);
    expect(result.status).toBe('ok');
    expect(result.mode).toBe('fiat');
    expect(result.ranked.map((chain) => chain.networkFiatMicro)).toEqual([42_000n, 42_000n]);
  });

  it('adviseSweepTiming snapshots history and valueNative once', () => {
    let historyReads = 0;
    let valReads = 0;
    const out = adviseSweepTiming({
      get history() {
        historyReads++;
        return [10n, 20n, 30n, 40n];
      },
      now: NOW,
      gasUnits: 100_000n,
      get valueNative(): bigint {
        valReads++;
        return valReads === 1 ? 1_000_000n : 0n;
      },
    });
    expect(historyReads).toBe(1);
    expect(valReads).toBe(1);
    expect(typeof out.feeBpsOfValue).toBe('number');
    expect(out.feeBpsOfValue).toBe(40_000);
  });
});
