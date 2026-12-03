import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { decodeBase64Url, encodeBase64Url } from './base64url.js';
import { Base64UrlError } from './errors.js';
import { within } from './fuzz-r2.testutil.js';

const ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';

describe('base64url fuzz round 2', () => {
  it('canonical round trip: decode(encode(bytes)) is the identity and matches Node', () => {
    fc.assert(
      fc.property(fc.uint8Array({ maxLength: 600 }), (bytes) => {
        const text = encodeBase64Url(bytes);
        expect(text).toBe(Buffer.from(bytes).toString('base64url'));
        expect(decodeBase64Url(text)).toEqual(bytes);
      }),
      { seed: 0xb641, numRuns: 500 },
    );
  });

  it('every accepted alphabet string is the unique canonical encoding of its bytes (differential vs Node)', () => {
    fc.assert(
      fc.property(fc.string({ unit: fc.constantFrom(...ALPHABET.split('')), maxLength: 200 }), (s) => {
        const out = within(() => decodeBase64Url(s), [Base64UrlError]);
        if (out.ok) {
          expect(encodeBase64Url(out.value)).toBe(s);
          expect(Buffer.from(out.value)).toEqual(Buffer.from(s, 'base64url'));
        } else {
          // Rejected only for length mod 4 == 1 or non-zero trailing bits (Node is lenient on both).
          const canonical = Buffer.from(s, 'base64url').toString('base64url');
          expect(s.length % 4 === 1 || canonical !== s).toBe(true);
        }
      }),
      { seed: 0xb642, numRuns: 800 },
    );
  });

  it('mutations of a valid encoding: padding, +/, whitespace, %-escapes, non-ASCII look-alikes, flipped tail bits', () => {
    const muts: readonly ((s: string, i: number) => string)[] = [
      (s) => `${s}=`, (s) => `${s}==`, (s, i) => s.slice(0, i) + '+' + s.slice(i + 1), (s, i) => s.slice(0, i) + '/' + s.slice(i + 1),
      (s, i) => s.slice(0, i) + ' ' + s.slice(i), (s, i) => s.slice(0, i) + '\n' + s.slice(i), (s, i) => s.slice(0, i) + '%41' + s.slice(i),
      (s, i) => s.slice(0, i) + 'Ａ' + s.slice(i + 1), (s, i) => s.slice(0, i) + 'А' + s.slice(i + 1),
      (s, i) => s.slice(0, i) + '​' + s.slice(i), (s, i) => s.slice(0, i) + '\u0000' + s.slice(i),
      (s, i) => s.slice(0, i) + String.fromCharCode(s.charCodeAt(i) + 128) + s.slice(i + 1),
      (s) => s.slice(0, -1) + ALPHABET[(ALPHABET.indexOf(s.slice(-1)) | 1) % 64],
    ];
    fc.assert(
      fc.property(fc.uint8Array({ minLength: 1, maxLength: 64 }), fc.constantFrom(...muts), fc.nat(), (bytes, mut, at) => {
        const s = encodeBase64Url(bytes);
        const m = mut(s, at % s.length);
        const out = within(() => decodeBase64Url(m), [Base64UrlError]);
        if (out.ok) expect(encodeBase64Url(out.value)).toBe(m);
      }),
      { seed: 0xb643, numRuns: 600 },
    );
  });

  it('arbitrary strings, non-strings and large inputs fail closed with Base64UrlError', () => {
    fc.assert(
      fc.property(fc.string({ unit: 'binary', maxLength: 100 }), (s) => {
        const out = within(() => decodeBase64Url(s), [Base64UrlError]);
        if (out.ok) expect(encodeBase64Url(out.value)).toBe(s);
      }),
      { seed: 0xb644, numRuns: 500 },
    );
    const nonStrings: unknown[] = [null, undefined, 1, {}, [], new String('AA')];
    for (const v of nonStrings) {
      expect(() => decodeBase64Url(v as string)).toThrow(Base64UrlError);
    }
    expect(within(() => decodeBase64Url('A'.repeat(200_001)), [Base64UrlError]).ok).toBe(false);
    expect(within(() => decodeBase64Url('A'.repeat(199_998) + 'B'), [Base64UrlError]).ok).toBe(false);
    expect(within(() => decodeBase64Url('A'.repeat(200_000)), [Base64UrlError]).ok).toBe(true);
  });
});
