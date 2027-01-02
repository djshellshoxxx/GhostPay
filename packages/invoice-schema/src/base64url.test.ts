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
  it('accepts exactly canonical base64url when starting from alphabet strings', () => {
    const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
    fc.assert(
      fc.property(fc.string({ unit: fc.constantFrom(...alphabet), maxLength: 200 }), (text) => {
        const bytes = Buffer.from(text, 'base64url');
        if (bytes.toString('base64url') !== text) {
          expect(() => decodeBase64Url(text)).toThrow(Base64UrlError);
          return;
        }
        const decoded = decodeBase64Url(text);
        expect(decoded).toEqual(new Uint8Array(bytes));
        expect(encodeBase64Url(decoded)).toBe(text);
      }),
      { seed: 0xb642, numRuns: 800 },
    );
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
