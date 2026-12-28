import { describe, expect, it, vi } from 'vitest';
import { FAKE_FEE_RECIPIENT } from '../test/fakeManifest';
import type { FetchFn } from './relayerClient';
import { getSweepQuote } from './sweep';

const NOW = 1_800_000_000;
const OWNER = '0x5555555555555555555555555555555555555555';
const DEST = '0x6666666666666666666666666666666666666666';
const target = {
  chainId: 84532,
  owner: OWNER,
  token: '0x7777777777777777777777777777777777777777',
  announcement: { stealthAddress: OWNER, ephemeralPublicKey: '0x', metadata: '0x' },
} as const;

function reply(seconds: number): Response {
  return new Response(JSON.stringify({ fee: '5000', feeTo: FAKE_FEE_RECIPIENT, expiresAt: NOW + seconds, quoteToken: 'tok' }));
}

function quoteFetch(seconds: number) {
  return vi.fn<FetchFn>().mockResolvedValue(reply(seconds));
}

function request(nowSeconds: number | (() => number), fetchFn: FetchFn) {
  return getSweepQuote('https://relay.test', target, DEST, 1_000_000n, nowSeconds, FAKE_FEE_RECIPIENT, fetchFn);
}

describe('getSweepQuote expiry at admission', () => {
  const expired = { translation: { key: 'error.sweep.theRelayerQuoteHasAlreadyExpired' } };
  const expiring = { translation: { key: 'error.sweep.theRelayerQuoteHasExpiredOrIsAboutToRequest' } };
  const invalidClock = { translation: { key: 'error.sweep.theLocalClockIsInvalidRefusingToSignASweep' } };

  it.each([-1, 0])('keeps the expired error at %i s remaining', async (seconds) => {
    await expect(request(NOW, quoteFetch(seconds))).rejects.toMatchObject(expired);
  });

  it.each([1, 29, 30])('refuses a quote with %i s until expiry', async (seconds) => {
    await expect(request(NOW, quoteFetch(seconds))).rejects.toMatchObject(expiring);
  });

  it.each([
    { kind: 'numeric', clock: NOW },
    { kind: 'callback', clock: () => NOW },
  ])('accepts 31 seconds with a $kind clock and preserves the quote and net', async ({ clock }) => {
    const fetchFn = quoteFetch(31);
    await expect(request(clock, fetchFn)).resolves.toEqual({
      quote: { fee: 5000n, feeTo: FAKE_FEE_RECIPIENT, expiresAt: NOW + 31, quoteToken: 'tok' },
      net: 995_000n,
    });
    expect(fetchFn).toHaveBeenCalledTimes(1);
    expect(fetchFn).toHaveBeenCalledWith('https://relay.test/v1/quote', expect.objectContaining({ method: 'POST' }));
  });

  it.each([
    { delay: 1, error: expiring },
    { delay: 31, error: expired },
  ])('reads the clock once after a $delay s reply delay without retrying', async ({ delay, error }) => {
    let now = NOW;
    const clock = vi.fn(() => now);
    const fetchFn = vi.fn<FetchFn>(async () => {
      await Promise.resolve();
      now += delay;
      return reply(31);
    });
    await expect(request(clock, fetchFn)).rejects.toMatchObject(error);
    expect(clock).toHaveBeenCalledTimes(1);
    expect(fetchFn).toHaveBeenCalledTimes(1);
  });

  it.each([-1, NOW + 0.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1])('refuses invalid clock value %s', async (now) => {
    await expect(request(now, quoteFetch(31))).rejects.toMatchObject(invalidClock);
  });

  it('also validates the time returned by a clock callback', async () => {
    await expect(request(() => NaN, quoteFetch(31))).rejects.toMatchObject(invalidClock);
  });
});
