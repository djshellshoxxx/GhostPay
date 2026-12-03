import { eip712DomainSeparator, erc20MetadataAbi, erc2612PermitAbi, loadDeployment, type Address } from '@ghostpay/chain-adapters';
import { deriveStealthPayment, type PublicAnnouncement } from '@ghostpay/core-crypto';
import { encodeFunctionResult } from 'viem/utils';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
// Real relayer HTTP server and request parsers (apps/relayer test harness, scripted chain), as relayerContract.test.ts.
import { CHAIN_ID, FEE_TO, NOW_SEC, SWEEP_CONTRACT, USDC, startHarness, type Harness, type HarnessOptions } from '../../../relayer/src/harness.testutil';
import { fakeManifestJson } from '../test/fakeManifest';
import { mockRpc } from '../test/mockRpc';
import type { FetchFn } from './relayerClient';
import { clearSession, generateSession } from './session';
import { getSweepQuote, quoteExpiryMargin, relayedDeadlineSeconds, relayedSweep, type SweepTarget } from './sweep';

// R2-8: a relayed sweep must follow the relayer's published policy. The relayer's config parser accepts quoteTtlSeconds
// 10..60 and any deadline window inside 1..1800; a fixed 30 s expiry margin and a fixed 20 minute deadline made every
// relay through such a relayer fail locally or at the relayer.
const DEST = '0x6666666666666666666666666666666666666666' as Address;
const AMOUNT = 100_000_000n;

const manifest = loadDeployment(
  JSON.stringify({ ...(JSON.parse(fakeManifestJson(CHAIN_ID)) as Record<string, unknown>), sweepRelayer: SWEEP_CONTRACT, feeRecipient: FEE_TO }),
  CHAIN_ID,
);

const permitRpc = mockRpc(CHAIN_ID, (_m, params) => {
  const data = (params[0] as { data: string }).data;
  if (data.startsWith('0x06fdde03')) return encodeFunctionResult({ abi: erc20MetadataAbi, functionName: 'name', result: 'USDC' });
  if (data.startsWith('0x7ecebe00')) return encodeFunctionResult({ abi: erc2612PermitAbi, functionName: 'nonces', result: 0n });
  return eip712DomainSeparator({ name: 'USDC', version: '2', chainId: CHAIN_ID, verifyingContract: USDC });
});

let target: SweepTarget & { token: Address };
let h: Harness | undefined;
let posted: string[];
const recordingFetch: FetchFn = (url, init) => {
  posted.push(`${init.method ?? 'GET'} ${new URL(url).pathname}`);
  return fetch(url, init);
};

beforeEach(() => {
  const pub = generateSession();
  const p = deriveStealthPayment(pub.metaAddress);
  const hex = (b: Uint8Array): `0x${string}` => `0x${Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('')}`;
  const announcement: PublicAnnouncement = { schemeId: 1n, stealthAddress: p.stealthAddress, ephemeralPublicKey: hex(p.ephemeralPublicKey), metadata: hex(p.viewTag) };
  target = { chainId: CHAIN_ID, token: USDC, owner: p.stealthAddress, announcement };
  posted = [];
});
afterEach(async () => {
  clearSession();
  await h?.stop();
  h = undefined;
});

/** Quote and relay at the same instant (zero user delay) against a relayer started with `config`. */
async function quoteThenRelayImmediately(config: NonNullable<HarnessOptions['config']>): Promise<unknown> {
  h = await startHarness({ config });
  const { quote } = await getSweepQuote(h.url, target, DEST, AMOUNT, NOW_SEC, manifest.feeRecipient, recordingFetch);
  return relayedSweep({
    target, manifest, destination: DEST, amount: AMOUNT, quote, relayerUrl: h.url, rpc: permitRpc,
    nowSeconds: () => NOW_SEC, fetchFn: recordingFetch, randomNonce: () => 7n,
  }).catch((e: unknown) => e);
}
const HASH = /^0x[0-9a-f]{64}$/;
const show = (out: unknown): unknown => (out instanceof Error ? `${out.name}:${(out as { code?: string }).code ?? out.message}` : out);

describe('relayed sweep vs relayer configurations the relayer config parser accepts (R2-8)', () => {
  it.each([30, 10])('quoteTtlSeconds %i: a quote accepted by getSweepQuote is relayed when signed at once', async (ttl) => {
    const out = await quoteThenRelayImmediately({ quoteTtlSeconds: ttl });
    expect(show(out)).toMatch(HASH);
    expect(posted).toEqual(['POST /v1/quote', 'GET /v1/info', 'POST /v1/sweep']);
    expect(h?.fake.sent).toHaveLength(1);
  });

  it('deadline.maxSeconds 600: the order deadline fits the relayer window', async () => {
    expect(show(await quoteThenRelayImmediately({ maxDeadlineSeconds: 600 }))).toMatch(HASH);
    expect(h?.fake.sent).toHaveLength(1);
  });

  it('deadline.minSeconds 1500: the order deadline fits the relayer window', async () => {
    expect(show(await quoteThenRelayImmediately({ minDeadlineSeconds: 1500, maxDeadlineSeconds: 1800 }))).toMatch(HASH);
    expect(h?.fake.sent).toHaveLength(1);
  });

  it('control: the reference config (quote TTL 60, window 30..1800) relays', async () => {
    expect(show(await quoteThenRelayImmediately({ quoteTtlSeconds: 60 }))).toMatch(HASH);
  });
});

describe('quote margin and deadline helpers', () => {
  it('keeps the 30 s margin for quotes of 60 s or more, or with no receipt time, and halves shorter lifetimes', () => {
    expect(quoteExpiryMargin({ expiresAt: 1060 })).toBe(30);
    expect(quoteExpiryMargin({ expiresAt: 1060, receivedAt: 1000 })).toBe(30);
    expect(quoteExpiryMargin({ expiresAt: 1030, receivedAt: 1000 })).toBe(15);
    expect(quoteExpiryMargin({ expiresAt: 1010, receivedAt: 1000 })).toBe(5);
    expect(quoteExpiryMargin({ expiresAt: 1002, receivedAt: 1000 })).toBe(3);
  });

  it('keeps 20 minutes without a published window and stays inside any valid one (seeded sweep)', () => {
    expect(relayedDeadlineSeconds()).toBe(1200);
    let seed = 0x1234abcd;
    const next = (m: number): number => { seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0; return seed % m; };
    for (let i = 0; i < 1000; i += 1) {
      const min = 1 + next(1700);
      const max = min + 1 + next(1800 - min);
      const d = relayedDeadlineSeconds({ min, max });
      expect(d >= min && d <= max).toBe(true);
    }
    expect(relayedDeadlineSeconds({ min: 30, max: 1800 })).toBe(1200);
  });
});
