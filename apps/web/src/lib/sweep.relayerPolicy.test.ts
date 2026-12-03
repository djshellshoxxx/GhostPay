import { eip712DomainSeparator, erc20MetadataAbi, erc2612PermitAbi, loadDeployment, type Address } from '@ghostpay/chain-adapters';
import { deriveStealthPayment, type PublicAnnouncement } from '@ghostpay/core-crypto';
import { encodeFunctionResult } from 'viem/utils';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
// Real relayer HTTP server and request parsers (apps/relayer test harness, scripted chain), as relayerContract.test.ts.
import { CHAIN_ID, FEE_TO, NOW_SEC, SWEEP_CONTRACT, USDC, startHarness, type Harness, type HarnessOptions } from '../../../relayer/src/harness.testutil';
import { fakeManifestJson } from '../test/fakeManifest';
import { mockRpc } from '../test/mockRpc';
import { requestDeadlineWindow, type FetchFn } from './relayerClient';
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

describe('quote validation before signing (R2-8 follow-ups)', () => {
  const quoteWith = (extra: Record<string, unknown>) => ({ fee: 25_000n, feeTo: manifest.feeRecipient, expiresAt: NOW_SEC + 5, quoteToken: 'tok', ...extra });
  const relayInput = (quote: ReturnType<typeof quoteWith>, fetchFn: FetchFn) => ({
    target, manifest, destination: DEST, amount: AMOUNT, quote, relayerUrl: 'https://relay.test', rpc: permitRpc,
    nowSeconds: () => NOW_SEC, fetchFn, randomNonce: () => 7n,
  });

  it.each([Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, 1.5, NOW_SEC + 10])('an unvalidated receivedAt (%s) cannot shrink the margin: the near-expired quote is refused and nothing is fetched', async (receivedAt) => {
    const fetchFn = vi.fn<FetchFn>(() => Promise.reject(new Error('must not be called')));
    await expect(relayedSweep(relayInput(quoteWith({ receivedAt }), fetchFn))).rejects.toThrow(/expired or is about to/);
    expect(fetchFn).not.toHaveBeenCalled();
  });

  it('getSweepQuote refuses an invalid local clock', async () => {
    const fetchFn: FetchFn = () => Promise.resolve(new Response(JSON.stringify({ fee: '25000', feeTo: manifest.feeRecipient, expiresAt: NOW_SEC + 60, quoteToken: 'tok' })));
    for (const now of [Number.NaN, Number.POSITIVE_INFINITY, -1, 1.5]) {
      await expect(getSweepQuote('https://relay.test', target, DEST, AMOUNT, now, manifest.feeRecipient, fetchFn)).rejects.toThrow(/local clock/);
    }
  });

  it.each([[1, false], [2, false], [3, false], [4, true], [10, true]])('a quote living %i s is %s as signable', async (lifetime, offered) => {
    const fetchFn: FetchFn = () => Promise.resolve(new Response(JSON.stringify({ fee: '25000', feeTo: manifest.feeRecipient, expiresAt: NOW_SEC + lifetime, quoteToken: 'tok' })));
    const result = getSweepQuote('https://relay.test', target, DEST, AMOUNT, NOW_SEC, manifest.feeRecipient, fetchFn);
    if (offered) await expect(result).resolves.toMatchObject({ quote: { receivedAt: NOW_SEC } });
    else await expect(result).rejects.toThrow(/expired or is about to/);
  });

  it('a relayer window that no deadline within 30 minutes can satisfy is refused before anything is signed or posted', async () => {
    const posted: string[] = [];
    const fetchFn: FetchFn = (url) => {
      posted.push(new URL(url).pathname);
      return Promise.resolve(new Response(JSON.stringify({ feePolicy: { deadlineWindowSeconds: { min: 1800, max: 3600 } } })));
    };
    await expect(relayedSweep(relayInput(quoteWith({ expiresAt: NOW_SEC + 60 }), fetchFn))).rejects.toThrow(/deadline window is not supported/);
    expect(posted).toEqual(['/v1/info']);
    expect(() => relayedDeadlineSeconds({ min: 1800, max: 3600 })).toThrow();
    expect(relayedDeadlineSeconds({ min: 1500, max: 1800 })).toBeLessThanOrEqual(1800);
  });
});

describe('the optional settings read gives up quickly (R2-8 follow-up)', () => {
  afterEach(() => { vi.useRealTimers(); });

  it('settles undefined at 4 s, so a short quote stays signable', async () => {
    vi.useFakeTimers();
    // A relayer that never answers: the request ends only when its signal aborts.
    const fetchFn: FetchFn = (_url, init) => new Promise<Response>((_resolve, reject) => {
      init.signal?.addEventListener('abort', () => { reject(new Error('aborted')); });
    });
    let settled: unknown = 'pending';
    void requestDeadlineWindow('https://relay.test', fetchFn).then((w) => { settled = w; });
    await vi.advanceTimersByTimeAsync(3_999);
    expect(settled).toBe('pending');
    await vi.advanceTimersByTimeAsync(1);
    expect(settled).toBeUndefined();
  });

  it('keeps credentials omitted, no redirects, no referrer, no cache and sends no body or content type on the GET', async () => {
    let seen: RequestInit | undefined;
    const fetchFn: FetchFn = (_url, init) => { seen = init; return Promise.resolve(new Response('{}')); };
    await requestDeadlineWindow('https://relay.test', fetchFn);
    expect(seen).toMatchObject({ method: 'GET', credentials: 'omit', redirect: 'error', referrerPolicy: 'no-referrer', cache: 'no-store' });
    expect(seen?.body).toBeUndefined();
    expect(seen?.headers).toEqual({ accept: 'application/json' });
  });
});
