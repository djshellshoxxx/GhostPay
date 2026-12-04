/**
 * WS-1: `verifySri` must never report a match the browser does not enforce.
 *
 * Chromium 158 (probed with real loads of a matching and a tampered file): `SHA384-<hash>` and
 * `Sha384-<hash>` are ignored as unknown (any file loads, nothing is pinned), `sha-384-<hash>` is
 * honoured as SHA-384 (so `sha-512-<wrong> sha384-<right>` blocks the right file), and an
 * `ed25519-<key>` token makes the engine demand a response signature. The SRI spec reads algorithm
 * names ASCII case-insensitively, so engines disagree. Only the exact lowercase names count here,
 * and any other spelling of a SHA-2 name, or a signature token, makes the whole value fail closed.
 */
import { describe, expect, it } from 'vitest';
import { sriDigest, verifySri } from './web.js';

const enc = new TextEncoder();
const good = enc.encode('window.__sri = 1;');
const other = enc.encode('window.__sri = 2;');
const d256 = sriDigest(good, 'sha256');
const d384 = sriDigest(good, 'sha384');
const d512 = sriDigest(good, 'sha512');
const wrong384 = sriDigest(other, 'sha384');
const wrong512 = sriDigest(other, 'sha512');
/** 32 bytes 0x01..0x20, base64: a well-formed Ed25519 public key value. */
const KEY = 'AQIDBAUGBwgJCgsMDQ4PEBESExQVFhcYGRobHB0eHyA=';

describe('WS-1 verifySri: only the exact lowercase sha256/sha384/sha512 names count', () => {
  it('an upper or mixed-case algorithm name fails (Chromium ignores it, so nothing is pinned)', () => {
    for (const alg of ['SHA384', 'Sha384', 'sHA384', 'shA384']) expect(verifySri(good, d384.replace('sha384', alg)), alg).toBe(false);
    expect(verifySri(good, d256.replace('sha256', 'SHA256'))).toBe(false);
    expect(verifySri(good, d512.replace('sha512', 'Sha512'))).toBe(false);
  });

  it('the dashed alias sha-NNN fails (Chromium honours it, possibly as the strongest algorithm)', () => {
    expect(verifySri(good, d384.replace('sha384', 'sha-384'))).toBe(false);
    expect(verifySri(good, d384.replace('sha384', 'SHA-384'))).toBe(false);
    expect(verifySri(good, d384.replace('sha384', 'sha_384'))).toBe(false);
    // Chromium blocks `good` for both values below (the dashed token is its strongest set).
    expect(verifySri(good, `${wrong512.replace('sha512', 'sha-512')} ${d384}`)).toBe(false);
    expect(verifySri(good, `${d256} ${wrong384.replace('sha384', 'sha-384')}`)).toBe(false);
  });

  it('a non-canonical SHA-2 spelling anywhere fails the whole value, even beside a matching canonical token', () => {
    expect(verifySri(good, `${d384} ${wrong512.replace('sha512', 'SHA512')}`)).toBe(false);
    expect(verifySri(good, `${wrong512.replace('sha512', 'SHA512')} ${d384}`)).toBe(false);
    expect(verifySri(good, `SHA512 ${d384}`)).toBe(false);
    expect(verifySri(good, `${d384} sha-256?x`)).toBe(false);
  });

  it('a signature-based (ed25519) token fails: Chromium then requires a signature this function cannot check', () => {
    expect(verifySri(good, `ed25519-${KEY} ${d384}`)).toBe(false);
    expect(verifySri(good, `${d384} ED25519-${KEY}`)).toBe(false);
    expect(verifySri(good, 'ed25519')).toBe(false);
  });

  it('canonical tokens, unknown algorithms and options behave exactly as before', () => {
    expect(verifySri(good, d384)).toBe(true);
    expect(verifySri(good, `${wrong384} ${d384}`)).toBe(true);
    expect(verifySri(good, `md5-AAAA sha1-AAAA sha3-AAAA sha-AAAA sha2560-AAAA ${d256}`)).toBe(true);
    expect(verifySri(good, `${d512}?ct=text/javascript`)).toBe(true);
    expect(verifySri(good, `${wrong512} ${d384}`)).toBe(false);
  });
});
