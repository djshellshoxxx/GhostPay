// Re-verification bypass of WS-1 (2026-12-03): Chromium 158 also splits integrity tokens on U+000B
// (vertical tab), which `verifySri` did not, so a value could pass here while the browser picked a
// different strongest hash. verifySri now returns false for any character outside printable ASCII
// and the five HTML whitespace characters, so a `true` never depends on how a browser splits tokens.
import { describe, expect, it } from 'vitest';
import { sriDigest, verifySri } from './web.js';

const good = new TextEncoder().encode('console.log("good")');
const evil = new TextEncoder().encode('console.log("evil")');

describe('verifySri refuses separators a browser may read differently', () => {
  it('a vertical tab that hides a stronger hash of another file gives false (Chromium splits on it)', () => {
    expect(verifySri(good, `junk\u000b${sriDigest(evil, 'sha512')} ${sriDigest(good, 'sha384')}`)).toBe(false);
    expect(verifySri(good, `\u000b${sriDigest(evil, 'sha512')} ${sriDigest(good, 'sha384')}`)).toBe(false);
  });
  it('any control character, no-break or other Unicode space, or non-ASCII text gives false', () => {
    for (const ch of ['\u000b', '\u0000', '\u0001', '\u001f', '\u007f', '\u0085', ' ', ' ', ' ', ' ', '　', '﻿', 'é']) {
      expect(verifySri(good, `${sriDigest(good, 'sha384')}${ch}`), JSON.stringify(ch)).toBe(false);
      expect(verifySri(good, `${ch}${sriDigest(good, 'sha384')}`), JSON.stringify(ch)).toBe(false);
    }
  });
  it('the five HTML whitespace characters still separate tokens', () => {
    for (const ws of [' ', '\t', '\n', '\f', '\r', ' \r\n\t ']) {
      expect(verifySri(good, `${ws}${sriDigest(good, 'sha384')}${ws}${sriDigest(evil, 'sha256')}${ws}`)).toBe(true);
    }
  });
});
