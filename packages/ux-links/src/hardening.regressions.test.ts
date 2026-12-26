import { describe, expect, it } from 'vitest';
import { addEntry, emptyBook, findLookalikes, validateBook } from './book.js';
import { LinkError } from './errors.js';
import { code, fixedRng, META_A, META_B, NOW } from './fixtures.testutil.js';
import { checkHandle, skeleton } from './handle.js';
import { createPaymentRequest, requestFromUri, requestStatus } from './request.js';
import { buildPaymentUri, parsePaymentUri, redactUri } from './uri.js';
import { exactRecord } from './validate.js';

describe('exactRecord Proxy and TOCTOU hardening', () => {
  it('returns a detached snapshot immune to getter mutation between reads and wraps getter throws in LinkError', () => {
    let reads = 0;
    const mutating = {
      get amount() {
        reads++;
        return reads === 1 ? '1' : '999999';
      },
      target: META_A,
      asset: 'USDC',
    };
    const uri = buildPaymentUri(mutating);
    expect(uri).toBe(`ghostpay:${META_A}?amount=1&asset=USDC`);
    expect(parsePaymentUri(uri).amount).toBe('1');
    expect(reads).toBe(1);

    const throwing = {
      get amount(): string {
        throw new Error('boom from hostile proxy');
      },
    };
    expect(() => exactRecord(throwing, ['amount'], ['amount'], 'REQUEST', 'req')).toThrow(LinkError);
    expect(code(() => exactRecord(throwing, ['amount'], ['amount'], 'REQUEST', 'req'))).toBe('REQUEST');
    expect(() => buildPaymentUri(throwing as unknown as Parameters<typeof buildPaymentUri>[0])).toThrow(LinkError);
    expect(code(() => buildPaymentUri(throwing as unknown as Parameters<typeof buildPaymentUri>[0]))).toBe('URI_FORMAT');
  });
});

describe('handle skeleton homoglyph-before-digraph ordering', () => {
  it('folds digit homoglyphs before digraph folding so c1 and ci match cl and d', () => {
    expect(skeleton('c1oud')).toBe(skeleton('cloud'));
    expect(skeleton('c1oud')).toBe(skeleton('doud'));
    expect(skeleton('cioud')).toBe(skeleton('doud'));
    expect(skeleton('c1ock')).toBe(skeleton('clock'));
    expect(skeleton('c1ock')).toBe(skeleton('dock'));

    expect(checkHandle('c1oud')).toEqual({ ok: true, handle: 'c1oud', skeleton: 'doud' });
    const book = addEntry(emptyBook(), { handle: 'doud', metaAddress: META_A, addedAt: NOW });
    expect(findLookalikes(book, 'c1oud').map((e) => e.handle)).toEqual(['doud']);
    expect(code(() => addEntry(book, { handle: 'c1oud', metaAddress: META_B, addedAt: NOW }))).toBe('BOOK');
  });
});

describe('redactUri security hardening', () => {
  it('handles non-strings safely and redacts encoded fragments and query secret parameters', () => {
    const badInputs: readonly unknown[] = [null, undefined, 42, {}, []];
    for (const bad of badInputs) {
      expect(() => redactUri(bad as string)).not.toThrow();
      expect(redactUri(bad as string)).toBe('');
    }
    const shortSecret = 'ShortSecretToken123456';
    expect(redactUri(`https://pay.test/p?k=${shortSecret}&a=1`)).not.toContain(shortSecret);
    expect(redactUri(`https://pay.test/p?k%3D${shortSecret}`)).not.toContain(shortSecret);
    expect(redactUri(`https://pay.test/share?url=https%3A%2F%2Fpay.test%2Fp%3Fk%3D${shortSecret}`)).not.toContain(shortSecret);
    expect(redactUri(`https://pay.test/p?a=1%26access_token%3D${shortSecret}`)).not.toContain(shortSecret);
    expect(redactUri(`https://pay.test/p?gpi=v1.${shortSecret}`)).not.toContain(shortSecret);
    expect(redactUri(`https://pay.test/p?secret=${shortSecret}&token=abc`)).not.toContain(shortSecret);
    expect(redactUri('ghostpay:' + META_A + '%23privateFrag')).not.toContain('privateFrag');
    expect(redactUri('ghostpay:' + META_A + '%2523doubleEncFrag')).not.toContain('doubleEncFrag');

    // Existing redaction guarantees remain intact
    expect(redactUri(`ghostpay:${META_A}#memo=secret`)).toBe(`ghostpay:${META_A}#[redacted]`);

    // Percent-encoded, double-encoded, bracketed, semicolon-separated query secrets and URL userinfo credentials
    expect(redactUri(`https://pay.test/p?%6b=${shortSecret}`)).not.toContain(shortSecret);
    expect(redactUri(`https://pay.test/p?%256b%253D${shortSecret}`)).not.toContain(shortSecret);
    expect(redactUri(`https://pay.test/p?%73ecret=${shortSecret}`)).not.toContain(shortSecret);
    expect(redactUri(`https://pay.test/p?access%5Ftoken=${shortSecret}`)).not.toContain(shortSecret);
    expect(redactUri(`https://pay.test/p?%67pi=v1.${shortSecret}`)).not.toContain(shortSecret);
    expect(redactUri(`https://pay.test/p?auth[token]=${shortSecret}`)).not.toContain(shortSecret);
    expect(redactUri(`https://pay.test/p?a=1;k=${shortSecret};b=2`)).toBe('https://pay.test/p?a=1;k=[redacted];b=2');
    expect(redactUri(`https://pay.test/p?a%3D1%26k%3D${shortSecret}`)).not.toContain(shortSecret);
    expect(redactUri(`https://alice:${shortSecret}@pay.test/p?amount=1`)).toBe(
      'https://[redacted]@pay.test/p?amount=1',
    );
    expect(redactUri(`https://alice:p@ss${shortSecret}@pay.test/p`)).toBe('https://[redacted]@pay.test/p');
    expect(redactUri(`https://pay.test/p?next=https://bob:${shortSecret}@other.test/x`)).toBe(
      'https://pay.test/p?next=https://[redacted]@other.test/x',
    );
    // Email address in query stays intact when not in authority
    expect(redactUri('https://pay.test/p?contact=a@b.test')).toBe('https://pay.test/p?contact=a@b.test');
    // Authority passwords with %23, ';', '&', percent-encoded nested authorities, bracketed short keys, and >2x encoding
    expect(redactUri(`https://alice:secret%23pw${shortSecret}@pay.test/p`)).toBe('https://[redacted]@pay.test/p');
    expect(redactUri(`https://alice:p;w${shortSecret}@pay.test/p`)).toBe('https://[redacted]@pay.test/p');
    expect(redactUri(`https://alice:p&w${shortSecret}@pay.test/p`)).toBe('https://[redacted]@pay.test/p');
    expect(redactUri(`https://pay.test/share?url=https%3A%2F%2Fuser%3A${shortSecret}%40other.test%2Fx`)).toBe(
      'https://pay.test/share?url=https%3A%2F%2F[redacted]@other.test%2Fx',
    );
    expect(redactUri(`https://pay.test/p?k[]=${shortSecret}&k[0]=${shortSecret}&gpi[v1]=${shortSecret}`)).not.toContain(shortSecret);
    expect(redactUri(`https://pay.test/p?%25256b=${shortSecret}`)).not.toContain(shortSecret);
  });

  it('keeps semicolons inside a masked value unless a new parameter follows', () => {
    for (const separator of [';', '%3B', '%253b']) {
      expect(redactUri(`https://pay.test/?k=part${separator}tail&amount=2`)).toBe(
        'https://pay.test/?k=[redacted]&amount=2',
      );
    }
    expect(redactUri('https://pay.test/?k=part%3Btail=value&amount=2')).toBe(
      'https://pay.test/?k=[redacted]&amount=2',
    );
    expect(redactUri('https://pay.test/?a=1;k=part;token=tail;b=2')).toBe(
      'https://pay.test/?a=1;k=[redacted];token=[redacted];b=2',
    );
  });

  it('ignores prototype-inherited fields in snapshotFields', () => {
    const inherited = Object.create({ memo: 'inherited-memo', secret: 'A'.repeat(32) }) as { target: string };
    inherited.target = META_A;
    expect(buildPaymentUri(inherited)).toBe(`ghostpay:${META_A}`);
  });
});

describe('address book and payment request LinkError safety', () => {
  it('rejects sparse book arrays, throwing array element getters, and snapshots addEntry inputs', () => {
    const sparse = new Array<unknown>(2);
    sparse[1] = { handle: 'alice', metaAddress: META_A, addedAt: NOW };
    expect(code(() => validateBook({ version: 1, entries: sparse }))).toBe('BOOK');
    expect(
      code(() => addEntry({ version: 1, entries: sparse } as unknown as ReturnType<typeof emptyBook>, { handle: 'bob', metaAddress: META_B, addedAt: NOW })),
    ).toBe('BOOK');

    const throwingArr: unknown[] = [];
    Object.defineProperty(throwingArr, 0, {
      get() {
        throw new Error('hostile array getter');
      },
    });
    expect(code(() => validateBook({ version: 1, entries: throwingArr }))).toBe('BOOK');

    let reads = 0;
    const hostileEntry = {
      handle: 'bob',
      get metaAddress() {
        reads++;
        return reads === 1 ? META_A : META_B;
      },
      addedAt: NOW,
    };
    const book = addEntry(emptyBook(), hostileEntry);
    expect(book.entries[0]!.metaAddress).toBe(META_A);
    expect(reads).toBe(1);
  });

  it('wraps throwing rng, non-object requests/opts, and malformed events in typed LinkError(REQUEST)', () => {
    const input = { target: META_A, amount: '1', asset: 'USDC', decimals: 6, ttlSeconds: 3600 };
    const req = createPaymentRequest(input, NOW, fixedRng(7));
    expect(() =>
      createPaymentRequest(input, NOW, () => {
        throw new Error('entropy unavailable');
      }),
    ).toThrow(LinkError);
    expect(
      code(() =>
        createPaymentRequest(input, NOW, () => {
          throw new Error('entropy unavailable');
        }),
      ),
    ).toBe('REQUEST');

    expect(code(() => requestStatus(null as unknown as typeof req, {}, NOW))).toBe('REQUEST');
    expect(code(() => requestStatus(req, null as unknown as Parameters<typeof requestStatus>[1], NOW))).toBe('REQUEST');
    expect(code(() => requestStatus({ ...req, expiresAt: -1 }, {}, NOW))).toBe('REQUEST');

    const validUri = buildPaymentUri({ target: META_A, amount: '1', asset: 'USDC', expiresAt: NOW + 100 });
    expect(code(() => requestFromUri(validUri, NOW, null as unknown as { maxLifetime?: number }))).toBe('REQUEST');
    let lifeReads = 0;
    const hostileOpts = {
      get maxLifetime() {
        lifeReads++;
        return lifeReads === 1 ? 500 : -1;
      },
    };
    expect(requestFromUri(validUri, NOW, hostileOpts).expired).toBe(false);
    expect(lifeReads).toBe(1);
  });

  it('redacts fragments across newlines in linear time without polynomial regex backtracking', () => {
    expect(redactUri(`ghostpay:${META_A}?amount=1#k=supersecret\nleaked-line`)).toBe(
      `ghostpay:${META_A}?amount=1#[redacted]`,
    );
    expect(redactUri(`ghostpay:${META_A}%23k=supersecret\r\nleaked-line`)).toBe(
      `ghostpay:${META_A}#[redacted]`,
    );

    const pathological = `ghostpay:${META_A}${'#'.repeat(25_000)}\ntrailer`;
    const out = redactUri(pathological);
    expect(out).toBe(`ghostpay:${META_A}#[redacted]`);
  });
});
