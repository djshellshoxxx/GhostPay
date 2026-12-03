import { secp256k1 } from '@noble/curves/secp256k1.js';
import { bytesToNumberBE, numberToBytesBE } from '@noble/curves/utils.js';
import { sha256, sha512 } from '@noble/hashes/sha2.js';
import { concatBytes, utf8ToBytes } from '@noble/hashes/utils.js';
import { describe, expect, it } from 'vitest';
import { proveDleq, verifyDleq } from './dleq.js';
import { CURVE_ORDER } from './encoding.js';
import { SelectiveDisclosureError } from './types.js';

const G = secp256k1.Point.BASE;
const secret = (n: bigint): Uint8Array => numberToBytesBE(n, 32);
const digest = (s: string): Uint8Array => sha256(utf8ToBytes(s));
const aux = digest('aux');
const P = 0x1234567890abcdefn;
const Rpt = G.multiply(0xdeadbeefn);
const setup = (p = P, R = Rpt, d = digest('facts')) => {
  const proof = proveDleq(secret(p), R, d, aux);
  return { pView: G.multiply(p), R, S: R.multiply(p), d, ...proof };
};

describe('dleq', () => {
  it('completeness over many keys', () => {
    for (let i = 1n; i <= 20n; i++) {
      const p = i * 0x9e3779b97f4a7c15n + 1n;
      const t = setup(p, G.multiply(i + 100n), digest(`f${i}`));
      expect(verifyDleq(t.pView, t.R, t.S, t.d, t.c, t.s)).toBe(true);
    }
  });
  it('is deterministic for fixed aux and random otherwise', () => {
    const a = proveDleq(secret(P), Rpt, digest('x'), aux);
    const b = proveDleq(secret(P), Rpt, digest('x'), aux);
    expect(a).toEqual(b);
    const r1 = proveDleq(secret(P), Rpt, digest('x'));
    const r2 = proveDleq(secret(P), Rpt, digest('x'));
    expect(r1.c).not.toEqual(r2.c);
    expect(verifyDleq(G.multiply(P), Rpt, Rpt.multiply(P), digest('x'), r1.c, r1.s)).toBe(true);
  });
  it('matches independent noble recomputation of the challenge', () => {
    const t = setup();
    const k =
      bytesToNumberBE(
        sha512(
          concatBytes(
            utf8ToBytes('GhostPay/sd/stealth-receipt/nonce/v1\0'),
            secret(P),
            aux,
            t.pView.toBytes(true),
            t.R.toBytes(true),
            t.S.toBytes(true),
            t.d,
          ),
        ),
      ) % CURVE_ORDER;
    const c =
      bytesToNumberBE(
        sha512(
          concatBytes(
            utf8ToBytes('GhostPay/sd/stealth-receipt/dleq/v1\0'),
            G.toBytes(true),
            t.pView.toBytes(true),
            t.R.toBytes(true),
            t.S.toBytes(true),
            G.multiply(k).toBytes(true),
            t.R.multiply(k).toBytes(true),
            t.d,
          ),
        ),
      ) % CURVE_ORDER;
    expect(bytesToNumberBE(t.c)).toBe(c);
    expect(bytesToNumberBE(t.s)).toBe((((k - c * P) % CURVE_ORDER) + CURVE_ORDER) % CURVE_ORDER);
  });
  it('rejects wrong secret (S from different key)', () => {
    const t = setup();
    expect(verifyDleq(t.pView, t.R, t.R.multiply(P + 1n), t.d, t.c, t.s)).toBe(false);
    expect(verifyDleq(G.multiply(P + 1n), t.R, t.S, t.d, t.c, t.s)).toBe(false);
    const wrong = proveDleq(secret(P + 1n), t.R, t.d, aux); // prover knows a different key
    expect(verifyDleq(t.pView, t.R, t.S, t.d, wrong.c, wrong.s)).toBe(false);
  });
  it('rejects a dishonest S proven with mismatched secrets', () => {
    // pView = P*G but S = q*R with q != P: no valid proof exists; reuse honest proof for q.
    const q = P + 7n;
    const proof = proveDleq(secret(q), Rpt, digest('facts'), aux);
    expect(verifyDleq(G.multiply(P), Rpt, Rpt.multiply(q), digest('facts'), proof.c, proof.s)).toBe(false);
  });
  it('F6: s = 0 is rejected (range is [1, n-1])', () => {
    const t = setup();
    expect(verifyDleq(t.pView, t.R, t.S, t.d, t.c, new Uint8Array(32))).toBe(false);
    expect(verifyDleq(t.pView, t.R, t.S, t.d, t.c, numberToBytesBE(CURVE_ORDER, 32))).toBe(false);
    // Forged transcript with s = 0: A1 = c*P_view, A2 = c*S; pick c as the hash of that transcript's fixed point.
    // Even if such a (c, 0) pair were self-consistent, verification must refuse it without calling multiply(0).
    for (let i = 1n; i < 40n; i++) {
      expect(verifyDleq(t.pView, t.R, t.S, t.d, numberToBytesBE(i, 32), new Uint8Array(32))).toBe(false);
    }
  });
  it('proveDleq never returns s = 0 or c = 0 (property over many keys)', () => {
    for (let i = 1n; i <= 30n; i++) {
      const t = setup(i * 7919n, G.multiply(i + 5n), digest(`z${i}`));
      expect(bytesToNumberBE(t.s)).toBeGreaterThan(0n);
      expect(bytesToNumberBE(t.s)).toBeLessThan(CURVE_ORDER);
      expect(bytesToNumberBE(t.c)).toBeGreaterThan(0n);
    }
  });
  it('rejects swapped R/S and swapped c/s', () => {
    const t = setup();
    expect(verifyDleq(t.pView, t.S, t.R, t.d, t.c, t.s)).toBe(false);
    expect(verifyDleq(t.pView, t.R, t.S, t.d, t.s, t.c)).toBe(false);
  });
  it('rejects every single bit flip in c and s', () => {
    const t = setup();
    for (const which of ['c', 's'] as const) {
      for (let bit = 0; bit < 256; bit++) {
        const x = Uint8Array.from(t[which]);
        x[bit >> 3] = (x[bit >> 3] as number) ^ (1 << (bit & 7));
        const ok =
          which === 'c'
            ? verifyDleq(t.pView, t.R, t.S, t.d, x, t.s)
            : verifyDleq(t.pView, t.R, t.S, t.d, t.c, x);
        expect(ok).toBe(false);
      }
    }
  });
  it('rejects out-of-range scalars', () => {
    const t = setup();
    const v = (c: Uint8Array, s: Uint8Array) => verifyDleq(t.pView, t.R, t.S, t.d, c, s);
    expect(v(secret(0n), t.s)).toBe(false);
    expect(v(secret(CURVE_ORDER), t.s)).toBe(false);
    expect(v(secret(CURVE_ORDER + 1n), t.s)).toBe(false);
    expect(v(t.c, secret(CURVE_ORDER))).toBe(false);
    expect(v(t.c, secret(CURVE_ORDER + 5n))).toBe(false);
    expect(v(t.c.subarray(1), t.s)).toBe(false);
    expect(v(t.c, new Uint8Array(33))).toBe(false);
    expect(verifyDleq(t.pView, t.R, t.S, new Uint8Array(31), t.c, t.s)).toBe(false);
  });
  it('rejects infinity inputs and infinity commitments', () => {
    const t = setup();
    const Z = secp256k1.Point.ZERO;
    expect(verifyDleq(Z, t.R, t.S, t.d, t.c, t.s)).toBe(false);
    expect(verifyDleq(t.pView, Z, t.S, t.d, t.c, t.s)).toBe(false);
    expect(verifyDleq(t.pView, t.R, Z, t.d, t.c, t.s)).toBe(false);
    // s = -c*P-ish forging attempt where A1 = s*G + c*P_view = infinity: pick s = n - c*p for pView=p*G
    const c = 5n;
    const p = 11n;
    const s = (CURVE_ORDER - ((c * p) % CURVE_ORDER)) % CURVE_ORDER;
    expect(verifyDleq(G.multiply(p), Rpt, Rpt.multiply(p), t.d, secret(c), secret(s))).toBe(false);
  });
  it('rejects a proof transplanted to another factsDigest', () => {
    const t = setup();
    expect(verifyDleq(t.pView, t.R, t.S, digest('other'), t.c, t.s)).toBe(false);
    expect(verifyDleq(t.pView, t.R, t.S, t.d, t.c, t.s)).toBe(true);
  });
  it('rejects a proof transplanted to another R', () => {
    const t = setup();
    const R2 = G.multiply(77n);
    expect(verifyDleq(t.pView, R2, R2.multiply(P), t.d, t.c, t.s)).toBe(false);
  });
  it('validates prove inputs with fixed codes and no secret in message', () => {
    const code = (f: () => unknown): string => {
      try {
        f();
      } catch (e) {
        expect(e).toBeInstanceOf(SelectiveDisclosureError);
        expect((e as Error).message).not.toMatch(/[0-9a-f]{16}/);
        return (e as SelectiveDisclosureError).code;
      }
      return 'none';
    };
    const d = digest('f');
    expect(code(() => proveDleq(secret(0n), Rpt, d))).toBe('BAD_SECRET');
    expect(code(() => proveDleq(secret(CURVE_ORDER), Rpt, d))).toBe('BAD_SECRET');
    expect(code(() => proveDleq(new Uint8Array(31), Rpt, d))).toBe('BAD_SECRET');
    expect(code(() => proveDleq(secret(1n), secp256k1.Point.ZERO, d))).toBe('BAD_INPUT');
    expect(code(() => proveDleq(secret(1n), Rpt, new Uint8Array(5)))).toBe('BAD_INPUT');
    expect(code(() => proveDleq(secret(1n), Rpt, d, new Uint8Array(5)))).toBe('BAD_INPUT');
    expect(code(() => proveDleq(secret(CURVE_ORDER - 1n), Rpt, d, aux))).toBe('none');
  });
  it('accepts s = 0 proofs only if equations hold (verify path with zero s)', () => {
    // Craft: for honest proof s=0 needs k = c*p; just check the verifier does not throw on s = 0.
    const t = setup();
    expect(verifyDleq(t.pView, t.R, t.S, t.d, t.c, secret(0n))).toBe(false);
  });
});
