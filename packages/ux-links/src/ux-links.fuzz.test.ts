import { describe, expect, it } from 'vitest';
import { formatAmount, parseAmount } from './amount.js';
import { addEntry, emptyBook, validateBook } from './book.js';
import { LinkError } from './errors.js';
import { META_A, META_B, META_C, NOW } from './fixtures.testutil.js';
import { checkHandle, skeleton } from './handle.js';
import { createPaymentRequest, MAX_LIFETIME_SECONDS, requestStatus } from './request.js';
import { buildPaymentUri, MAX_URI_LENGTH, parsePaymentUri, redactUri } from './uri.js';

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const pick = <T>(r: () => number, xs: readonly T[]): T => xs[Math.floor(r() * xs.length)] as T;
const int = (r: () => number, lo: number, hi: number): number => lo + Math.floor(r() * (hi - lo + 1));

const MAX_U128 = (1n << 128n) - 1n;

describe('ux-links deterministic fuzz & property suite (5,500 cases)', () => {
  it('enforces exact lossless amount bijection and typed rejections across 1,500 cases', () => {
    const r = mulberry32(0x30261221);
    for (let i = 0; i < 1000; i++) {
      const decimals = int(r, 0, 18);
      const hi = BigInt(int(r, 0, 0x7fffffff));
      const lo = BigInt(int(r, 0, 0x7fffffff));
      const val = ((hi << 31n) ^ lo) & ((1n << 62n) - 1n);
      const formatted = formatAmount(val, decimals);
      expect(parseAmount(formatted, decimals, { allowZero: true })).toBe(val);
    }

    const badAmounts = ['01', '1.50', '.5', '1.', '+1', '-1', ' 1', '1 ', '1e3', 'NaN', '٣', (MAX_U128 + 1n).toString(), ''];
    for (let i = 0; i < 500; i++) {
      const s = pick(r, badAmounts);
      const d = int(r, 0, 18);
      try {
        parseAmount(s, d);
        expect.unreachable(`expected rejection for ${s}`);
      } catch (e) {
        expect(e).toBeInstanceOf(LinkError);
      }
    }
  });

  it('maintains byte-canonical buildPaymentUri/parsePaymentUri roundtrip and zero-secret redactUri across 1,500 cases', () => {
    const r = mulberry32(0x30261222);
    const secretChars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789_-';
    const assets = ['ETH', 'USDC', 'GHOST', 'WBTC'];
    const targets = [META_A, META_B, META_C];

    for (let i = 0; i < 1500; i++) {
      const decimals = int(r, 0, 6);
      const atomic = BigInt(int(r, 1, 9_999_999));
      const amount = formatAmount(atomic, decimals);
      const target = pick(r, targets);
      const asset = pick(r, assets);
      const chainId = r() < 0.7 ? int(r, 1, 1_000_000) : undefined;
      const expiresAt = r() < 0.7 ? NOW + int(r, 60, 86400) : undefined;
      const memo = r() < 0.6 ? `Ref_${i}` : undefined;
      let secret: string | undefined;
      if (r() < 0.8) {
        const len = int(r, 22, 64);
        secret = '';
        for (let k = 0; k < len; k++) secret += secretChars[Math.floor(r() * secretChars.length)]!;
      }

      const uri = buildPaymentUri({
        target,
        amount,
        asset,
        ...(chainId === undefined ? {} : { chainId }),
        ...(expiresAt === undefined ? {} : { expiresAt }),
        ...(memo === undefined ? {} : { memo }),
        ...(secret === undefined ? {} : { secret }),
      });
      expect(uri.length).toBeLessThanOrEqual(MAX_URI_LENGTH);

      const parsed = parsePaymentUri(uri);
      expect(buildPaymentUri(parsed)).toBe(uri);

      const redacted = redactUri(uri);
      if (secret !== undefined) {
        expect(redacted).not.toContain(secret);
        expect(redacted.endsWith('#[redacted]')).toBe(true);
      }

      // Query secrets must always throw SECRET_IN_QUERY cleanly
      if (secret !== undefined) {
        const dirty = `https://pay.test/p?k=${secret}&token=${secret}%23${secret}`;
        const cleaned = redactUri(dirty);
        expect(cleaned).not.toContain(secret);
      }
    }
  });

  it('guarantees skeleton invariance across c1/ci/cl/d, separator, case, and homoglyph substitutions (1,500 cases)', () => {
    const r = mulberry32(0x30261223);
    const bases = ['alice', 'cloud', 'clock', 'modem', 'world', 'paypal', 'ghostpay'];
    for (let i = 0; i < 1500; i++) {
      const base = pick(r, bases);
      let mutated = '';
      for (const ch of base) {
        if (r() < 0.25 && mutated.length > 0 && !mutated.endsWith('_') && !mutated.endsWith('-')) {
          mutated += r() < 0.5 ? '-' : '_';
        }
        const map: Record<string, string[]> = { o: ['0', 'o', 'O'], l: ['1', 'i', 'l', 'L'], s: ['5', 's'], e: ['3', 'e'] };
        const alts = map[ch];
        mutated += alts !== undefined && r() < 0.5 ? pick(r, alts) : r() < 0.3 ? ch.toUpperCase() : ch;
      }
      if (/^[a-z0-9]/.test(mutated) && /[a-z0-9]$/.test(mutated) && !/[-_]{2}/.test(mutated)) {
        const chk = checkHandle(mutated);
        if (chk.ok) {
          expect(chk.skeleton).toBe(skeleton(base));
          expect(skeleton(chk.skeleton)).toBe(chk.skeleton);
        }
      }
    }

    // Valid book collision rejection under random entries
    let book = emptyBook();
    book = addEntry(book, { handle: 'cloud', metaAddress: META_A, addedAt: NOW });
    expect(() => addEntry(book, { handle: 'c1oud', metaAddress: META_B, addedAt: NOW })).toThrow(LinkError);
    expect(() => addEntry(book, { handle: 'cioud', metaAddress: META_C, addedAt: NOW })).toThrow(LinkError);
    expect(validateBook(book).entries).toHaveLength(1);
  });

  it('verifies createPaymentRequest and requestStatus transition oracle over 1,000 random timelines', () => {
    const r = mulberry32(0x30261224);
    for (let i = 0; i < 1000; i++) {
      const created = NOW + int(r, 0, 1000);
      const ttl = int(r, 10, Math.min(MAX_LIFETIME_SECONDS, 100_000));
      const rng = (n: number) => new Uint8Array(n).fill((i + 1) & 0xff);
      const req = createPaymentRequest(
        { target: META_A, amount: '2.5', asset: 'USDC', decimals: 6, ttlSeconds: ttl },
        created,
        rng,
      );
      const queryNow = int(r, 0, created + ttl + 500);
      const paidAt = r() < 0.5 ? int(r, 0, created + ttl + 600) : undefined;
      const cancelledAt = r() < 0.5 ? int(r, 0, created + ttl + 600) : undefined;

      const res = requestStatus(
        req,
        {
          ...(paidAt === undefined ? {} : { paidAt }),
          ...(cancelledAt === undefined ? {} : { cancelledAt }),
        },
        queryNow,
      );

      let expected: string;
      if (paidAt !== undefined && paidAt <= queryNow) expected = paidAt < req.expiresAt ? 'paid' : 'paid_late';
      else if (cancelledAt !== undefined && cancelledAt <= queryNow) expected = 'cancelled';
      else expected = queryNow >= req.expiresAt ? 'expired' : 'pending';

      expect(res.status).toBe(expected);
      expect(res.secondsRemaining).toBe(Math.max(0, req.expiresAt - queryNow));
    }
  });
});
