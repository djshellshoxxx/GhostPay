import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { Base64UrlError, decodeBase64Url, encodeBase64Url } from './index.js';

describe('base64url', () => {
  it('matches Node base64url for arbitrary bytes and round trips', () => {
    fc.assert(
      fc.property(fc.uint8Array({ maxLength: 300 }), (bytes) => {
        const enc = encodeBase64Url(bytes);
        expect(enc).toBe(Buffer.from(bytes).toString('base64url'));
        expect(decodeBase64Url(enc)).toEqual(bytes);
      }),
      { numRuns: 300 },
    );
  });
  it.each([12 * 1024, 24 * 1024])('matches Node on offset views around the %i-byte chunk boundary', (boundary) => {
    const backing = Uint8Array.from({ length: boundary + 8 }, (_, i) => i & 255);
    for (let length = boundary - 2; length <= boundary + 3; length++) {
      const view = backing.subarray(3, 3 + length);
      expect(encodeBase64Url(view)).toBe(Buffer.from(view).toString('base64url'));
    }
  });
  it('rejects padding, std alphabet, whitespace, non-ASCII, impossible lengths', () => {
    for (const bad of ['QQ==', 'QQ=', 'a+b/', 'a b', 'ab\n', 'é', 'A', 'AAAAA', '\u0000AAA', 'ab\u{1F600}']) {
      expect(() => decodeBase64Url(bad)).toThrow(Base64UrlError);
    }
  });
  it('rejects non-canonical trailing bits', () => {
    expect(decodeBase64Url('QQ')).toEqual(Uint8Array.of(0x41));
    expect(() => decodeBase64Url('QR')).toThrow(Base64UrlError); // 0x41 with a stray low bit
    expect(() => decodeBase64Url('QUF')).toThrow(Base64UrlError);
    expect(decodeBase64Url('QUE')).toEqual(Uint8Array.of(0x41, 0x41));
  });
  it('rejects non-string runtime inputs with a fixed decoder error', () => {
    const inputs: unknown[] = [
      undefined,
      null,
      0,
      false,
      [],
      { length: 0 },
      new Uint8Array([0x41]),
      { length: 2, charCodeAt: () => 0x51 },
    ];
    for (const input of inputs) {
      expect(() => decodeBase64Url(input as string)).toThrow(Base64UrlError);
    }
  });
  it('empty string is empty bytes', () => {
    expect(decodeBase64Url('')).toEqual(new Uint8Array(0));
    expect(encodeBase64Url(new Uint8Array(0))).toBe('');
  });
});
