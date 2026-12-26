import { chainlinkAggregatorAbi, findFeed, type Address, type FeedConfig } from '@ghostpay/chain-adapters';
import { encodeFunctionResult } from 'viem/utils';
import { afterEach, describe, expect, it } from 'vitest';
import { fakeManifest } from '../test/fakeManifest';
import { makeParsed, NOW, USDC_84532 } from '../test/invoiceFixtures';
import { mockRpc, type RpcHandler } from '../test/mockRpc';
import { clearSession } from './session';
import {
  applySweepSimulationBounds,
  createPayContext,
  MAX_BUFFER_WEI,
  MAX_SIMULATED_RELAYED_SWEEP_GAS,
  MAX_SIMULATED_SWEEP_GAS,
  quoteBuffer,
  quoteMaxAgeSeconds,
  RELAYED_SWEEP_GAS_ESTIMATE,
  reviewInvoice,
  SWEEP_GAS_ESTIMATE,
  sweepGasBounds,
} from './pay';
import type { ManifestState } from './manifest';

const LOADED = (chainId: number): ManifestState => ({ status: 'loaded', manifest: fakeManifest(chainId) });
const PAYER = '0x5555555555555555555555555555555555555555' as Address;
const SEPOLIA_USDC = '0x1c7D4B196Cb0C7B01d743Fbc6116a902379C7238' as Address;

const noL1Fee = (h: RpcHandler): RpcHandler => (method, params) =>
  method === 'eth_call' && (params[0] as { to?: unknown } | undefined)?.to === '0x420000000000000000000000000000000000000F'
    ? `0x${'0'.repeat(64)}`
    : h(method, params);

function feedRpc(chainId: number, updatedAt: number, answer = 200_000_000_000n) {
  return mockRpc(chainId, (method, params) => {
    expect(method).toBe('eth_call');
    const data = (params[0] as { data: string }).data;
    if (data.startsWith('0x313ce567')) return encodeFunctionResult({ abi: chainlinkAggregatorAbi, functionName: 'decimals', result: 8 });
    return encodeFunctionResult({
      abi: chainlinkAggregatorAbi,
      functionName: 'latestRoundData',
      result: [1n, answer, BigInt(updatedAt), BigInt(updatedAt), 1n],
    });
  });
}

afterEach(() => {
  clearSession();
});

describe('C3-PAY quote freshness clamping against feed heartbeatSec', () => {
  it('clamps maxAgeSeconds to feed.heartbeatSec when the invoice quote lifetime is longer', () => {
    const baseEth = findFeed(84532, 'ETH', 'USD');
    const sepoliaEth = findFeed(11155111, 'ETH', 'USD');
    expect(baseEth?.heartbeatSec).toBe(1200);
    expect(sepoliaEth?.heartbeatSec).toBe(3600);

    const dayQuote = { timestamp: NOW, expiresAt: NOW + 86_400 };
    expect(quoteMaxAgeSeconds(dayQuote, baseEth)).toBe(1200n);
    expect(quoteMaxAgeSeconds(dayQuote, sepoliaEth)).toBe(3600n);
  });

  it('never loosens maxAgeSeconds beyond a tighter invoice quote lifetime', () => {
    const baseEth = findFeed(84532, 'ETH', 'USD');
    const baseUsdc = findFeed(84532, 'USDC', 'USD');
    const fifteenMinQuote = { timestamp: NOW, expiresAt: NOW + 900 };
    expect(quoteMaxAgeSeconds(fifteenMinQuote, baseEth)).toBe(900n);
    expect(quoteMaxAgeSeconds(fifteenMinQuote, baseUsdc)).toBe(900n);
  });

  it('handles missing, excessive, or malformed heartbeatSec safely without throwing', () => {
    const dayQuote = { timestamp: NOW, expiresAt: NOW + 86_400 };
    const zeroQuote = { timestamp: NOW, expiresAt: NOW };
    expect(quoteMaxAgeSeconds(dayQuote, undefined)).toBe(86_400n);
    expect(quoteMaxAgeSeconds(dayQuote, { heartbeatSec: undefined })).toBe(86_400n);
    expect(quoteMaxAgeSeconds(dayQuote, { heartbeatSec: 200_000 })).toBe(86_400n);
    expect(quoteMaxAgeSeconds(dayQuote, { heartbeatSec: 0 })).toBe(86_400n);
    expect(quoteMaxAgeSeconds(dayQuote, { heartbeatSec: -300 })).toBe(86_400n);
    expect(quoteMaxAgeSeconds(dayQuote, { heartbeatSec: Number.NaN })).toBe(86_400n);
    expect(quoteMaxAgeSeconds(dayQuote, { heartbeatSec: 12.5 })).toBe(86_400n);
    expect(quoteMaxAgeSeconds(zeroQuote, { heartbeatSec: 1200 })).toBe(60n);
  });

  it('rejects a Chainlink price older than feed.heartbeatSec even when the invoice quote TTL is 24 hours', async () => {
    // Base Sepolia ETH/USD has heartbeatSec = 1200; invoice has a 24-hour quote lifetime.
    const { parsed } = await makeParsed({
      chainId: 84532,
      token: 'native',
      amountMode: 'fiat_quote',
      quoteTtlMinutes: 1440,
    });
    const review = reviewInvoice(parsed, NOW, LOADED(84532));

    await expect(createPayContext(review, feedRpc(84532, NOW - 1201), { nowSeconds: NOW })).rejects.toThrow(/stale price/);
    const ok = await createPayContext(review, feedRpc(84532, NOW - 1200), { nowSeconds: NOW });
    expect(ok.quotedTokenAmount).toBeGreaterThan(0n);
  });

  it('enforces Ethereum Sepolia ETH/USD 3600 s heartbeat on a 24-hour quote and still honors tighter 15-minute quotes', async () => {
    const { parsed: daySepolia } = await makeParsed({
      chainId: 11155111,
      token: 'native',
      amountMode: 'fiat_quote',
      quoteTtlMinutes: 1440,
    });
    const dayReview = reviewInvoice(daySepolia, NOW, LOADED(11155111));
    await expect(createPayContext(dayReview, feedRpc(11155111, NOW - 3601), { nowSeconds: NOW })).rejects.toThrow(/stale price/);
    const okDay = await createPayContext(dayReview, feedRpc(11155111, NOW - 3600), { nowSeconds: NOW });
    expect(okDay.quotedTokenAmount).toBeGreaterThan(0n);

    const { parsed: shortBase } = await makeParsed({
      chainId: 84532,
      token: 'native',
      amountMode: 'fiat_quote',
      quoteTtlMinutes: 15,
    });
    const shortReview = reviewInvoice(shortBase, NOW, LOADED(84532));
    await expect(createPayContext(shortReview, feedRpc(84532, NOW - 901), { nowSeconds: NOW })).rejects.toThrow(/stale price/);
    const okShort = await createPayContext(shortReview, feedRpc(84532, NOW - 900), { nowSeconds: NOW });
    expect(okShort.quotedTokenAmount).toBeGreaterThan(0n);
  });

  it('falls back to quote lifetime when an injected feed has no heartbeatSec', async () => {
    const { parsed } = await makeParsed({
      chainId: 84532,
      token: 'native',
      amountMode: 'fiat_quote',
      quoteTtlMinutes: 15,
    });
    const review = reviewInvoice(parsed, NOW, LOADED(84532));
    const customFeed: FeedConfig = {
      chainId: 84532,
      address: '0x7777777777777777777777777777777777777777',
      base: 'ETH',
      quote: 'USD',
      decimals: 8,
      sourceRef: 'docs/chains/SOURCES-2026-11-04.md (retrieved 2026-11-04)',
    };
    const okCustom = await createPayContext(review, feedRpc(84532, NOW - 900), { nowSeconds: NOW, findFeedFn: () => customFeed });
    expect(okCustom.quotedTokenAmount).toBeGreaterThan(0n);
    await expect(
      createPayContext(review, feedRpc(84532, NOW - 901), { nowSeconds: NOW, findFeedFn: () => customFeed }),
    ).rejects.toThrow(/stale price/);
  });
});

describe('C3-PAY direct vs relayed sweep gas bounds', () => {
  it('preserves direct sweep invariants while exposing separate relayed sweep headroom covering Sepolia ~536k gas', () => {
    expect(SWEEP_GAS_ESTIMATE).toBe(100_000n);
    expect(MAX_SIMULATED_SWEEP_GAS).toBe(500_000n);
    expect(RELAYED_SWEEP_GAS_ESTIMATE).toBeGreaterThanOrEqual(536_000n);
    expect(MAX_SIMULATED_RELAYED_SWEEP_GAS).toBeGreaterThan(RELAYED_SWEEP_GAS_ESTIMATE);
    expect(MAX_SIMULATED_RELAYED_SWEEP_GAS).toBeLessThanOrEqual(1_000_000n);

    expect(sweepGasBounds('direct')).toEqual({
      mode: 'direct',
      defaultGas: SWEEP_GAS_ESTIMATE,
      maxSimulatedGas: MAX_SIMULATED_SWEEP_GAS,
    });
    expect(sweepGasBounds('relayed')).toEqual({
      mode: 'relayed',
      defaultGas: RELAYED_SWEEP_GAS_ESTIMATE,
      maxSimulatedGas: MAX_SIMULATED_RELAYED_SWEEP_GAS,
    });
  });

  it('bounds direct and relayed simulated gas independently and fails closed above each ceiling', () => {
    // Direct mode preserves 100k floor, +25% margin, and 500k ceiling.
    expect(applySweepSimulationBounds(50_000n, 'direct')).toBe(100_000n);
    expect(applySweepSimulationBounds(200_000n, 'direct')).toBe(250_000n);
    expect(applySweepSimulationBounds(500_000n, 'direct')).toBe(625_000n);
    expect(() => applySweepSimulationBounds(0n, 'direct')).toThrow(/unexpected amount of gas/);
    expect(() => applySweepSimulationBounds(-1n, 'direct')).toThrow(/unexpected amount of gas/);
    expect(() => applySweepSimulationBounds(500_001n, 'direct')).toThrow(/unexpected amount of gas/);

    // Relayed mode accommodates observed Ethereum Sepolia ~536k relayed sweep without weakening direct caps.
    expect(applySweepSimulationBounds(200_000n, 'relayed')).toBe(RELAYED_SWEEP_GAS_ESTIMATE);
    expect(applySweepSimulationBounds(536_000n, 'relayed')).toBe(670_000n);
    expect(applySweepSimulationBounds(MAX_SIMULATED_RELAYED_SWEEP_GAS, 'relayed')).toBe(
      (MAX_SIMULATED_RELAYED_SWEEP_GAS * 12_500n) / 10_000n,
    );
    expect(() => applySweepSimulationBounds(0n, 'relayed')).toThrow(/unexpected amount of gas/);
    expect(() => applySweepSimulationBounds(MAX_SIMULATED_RELAYED_SWEEP_GAS + 1n, 'relayed')).toThrow(/unexpected amount of gas/);
  });

  it('keeps quoteBuffer fail-closed on direct sweep simulation limits and MAX_BUFFER_WEI cap', async () => {
    const sepoliaSweep = { token: SEPOLIA_USDC, from: PAYER, amount: 1_000_000n };
    const rpcAt = (estimate: bigint, gasPrice = 1_000_000_000n) =>
      mockRpc(11155111, (method) => (method === 'eth_estimateGas' ? `0x${estimate.toString(16)}` : `0x${gasPrice.toString(16)}`));

    const atCeiling = await quoteBuffer(rpcAt(MAX_SIMULATED_SWEEP_GAS), NOW, sepoliaSweep);
    expect(atCeiling.gasLimit).toBe(625_000n);
    expect(atCeiling.bufferWei).toBeLessThanOrEqual(MAX_BUFFER_WEI);

    await expect(quoteBuffer(rpcAt(MAX_SIMULATED_SWEEP_GAS + 1n), NOW, sepoliaSweep)).rejects.toThrow(/unexpected amount of gas/);

    const baseRpc = mockRpc(84532, noL1Fee(() => '0x3b9aca00'));
    const baseDefault = await quoteBuffer(baseRpc, NOW);
    expect(baseDefault.gasLimit).toBe(SWEEP_GAS_ESTIMATE);
    expect(baseDefault.bufferWei).toBe(240_000_000_000_000n);
    expect(USDC_84532).toMatch(/^0x[0-9a-f]{40}$/);
  });
});
