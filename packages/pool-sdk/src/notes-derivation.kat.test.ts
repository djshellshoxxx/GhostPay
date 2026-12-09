// GPZK-01 regression: note-secret derivation known-answer tests (SP-SDK-1).
//
// The earlier README, spec and JSDoc described the per-note step as "HKDF-Expand(poolSeed, info, 64)". The code has
// always run full HKDF (Extract with an empty salt, then Expand). Both readings are valid HKDF uses, but they give
// different scalars, so a second implementation that followed the text could not recover notes from the seed.
// The documented formula is now the implemented one; these vectors pin it so neither side can drift again.
// Reference: node:crypto (OpenSSL) HKDF, independent of the @noble/hashes implementation the SDK uses.
import { createHmac, hkdfSync } from 'node:crypto';
import type { Address } from 'viem';
import { describe, expect, it } from 'vitest';
import { deriveNoteSecrets, SNARK_SCALAR_FIELD } from './index.js';

const u32be = (n: number): Buffer => {
  const b = Buffer.alloc(4);
  b.writeUInt32BE(n);
  return b;
};

/** SP-SDK-1 as documented: both steps are full RFC 5869 HKDF-SHA256 (Extract then Expand). */
function reference(seed: Uint8Array, chainId: number, pool: Address, index: number): { nullifier: bigint; secret: bigint } {
  const info = Buffer.concat([u32be(chainId), Buffer.from(pool.slice(2), 'hex')]);
  const poolSeed = Buffer.from(hkdfSync('sha256', seed, Buffer.from('ghostpay/shielded-pool/v1'), info, 32));
  const scalar = (tag: string): bigint => {
    for (let ctr = 0; ctr < 256; ctr++) {
      const i = Buffer.concat([Buffer.from(tag), u32be(index), ctr === 0 ? Buffer.alloc(0) : Buffer.from([ctr])]);
      const v = BigInt(`0x${Buffer.from(hkdfSync('sha256', poolSeed, Buffer.alloc(0), i, 64)).toString('hex')}`) % SNARK_SCALAR_FIELD;
      if (v !== 0n) return v;
    }
    throw new Error('unreachable');
  };
  return { nullifier: scalar('n'), secret: scalar('s') };
}

/** The earlier text taken literally: RFC 5869 Expand only, poolSeed used directly as the PRK. */
function expandOnly(poolSeed: Buffer, info: Buffer, len: number): Buffer {
  const out: Buffer[] = [];
  let t = Buffer.alloc(0);
  for (let i = 1; out.length * 32 < len; i++) {
    t = createHmac('sha256', poolSeed).update(Buffer.concat([t, info, Buffer.from([i])])).digest();
    out.push(t);
  }
  return Buffer.concat(out).subarray(0, len);
}

const seq = (n: number, f: (i: number) => number): Uint8Array => Uint8Array.from({ length: n }, (_, i) => f(i));

// Pinned outputs. Changing any of these breaks seed-only recovery of every existing note: do not regenerate.
const KAT = [
  { seed: seq(16, (i) => i), chainId: 31337, pool: '0x00000000000000000000000000000000000000a1' as Address, index: 0,
    nullifier: 7385731490190954068450258861639614214240567327336517857405855737304446978283n,
    secret: 15750685955826936117994489682263672416946597135844932498254718548677971710952n },
  { seed: seq(32, () => 9), chainId: 31337, pool: '0x00000000000000000000000000000000000000a1' as Address, index: 1,
    nullifier: 5894056159554940122529265705009584070335753769492663735238494537676675277078n,
    secret: 7978413253377471179654338488267944952201909503001838720039331762754970647574n },
  { seed: seq(32, () => 9), chainId: 11155111, pool: '0x00000000000000000000000000000000000000a1' as Address, index: 0,
    nullifier: 3249245036404681533304993170327788704764729480648169182073658876061050582017n,
    secret: 18383326207087387177682269889665967326692755077024458756009044750670918953230n },
  { seed: seq(64, (i) => 255 - i), chainId: 84532, pool: '0x5fbdb2315678afecb367f032d93f642f64180aa3' as Address, index: 0xffffffff,
    nullifier: 3906070659650404792366173908795312990411809245534927983800191202585701613119n,
    secret: 18084007862990555262573557569986542767461787801556496107536787699794908763834n },
] as const;

describe('GPZK-01 note derivation known answers (SP-SDK-1)', () => {
  it.each(KAT.map((k, i) => [i, k] as const))('vector %i matches the pinned output and the node:crypto reference', (_i, k) => {
    const got = deriveNoteSecrets((f) => f(Uint8Array.from(k.seed)), k.chainId, k.pool, k.index);
    expect(got).toEqual({ nullifier: k.nullifier, secret: k.secret });
    expect(reference(k.seed, k.chainId, k.pool, k.index)).toEqual(got);
  });

  it('agrees with the node:crypto reference on 200 seeded random inputs', () => {
    let x = 0x20261209;
    const next = (): number => {
      x = (Math.imul(x ^ (x >>> 15), 0x2c1b3c6d) + 0x9e3779b9) >>> 0;
      return x;
    };
    const chains = [31337, 11155111, 84532];
    for (let n = 0; n < 200; n++) {
      const seed = seq(16 + (next() % 49), () => next() & 0xff);
      const pool: Address = `0x${Array.from({ length: 20 }, () => (next() & 0xff).toString(16).padStart(2, '0')).join('')}`;
      const chainId = chains[next() % 3] ?? 31337;
      const index = next();
      expect(deriveNoteSecrets((f) => f(seed), chainId, pool, index)).toEqual(reference(seed, chainId, pool, index));
    }
  });

  it('is not the Expand-only reading of the earlier text (documents why GPZK-01 mattered)', () => {
    const k = KAT[1];
    const poolSeed = Buffer.from(hkdfSync('sha256', k.seed, Buffer.from('ghostpay/shielded-pool/v1'), Buffer.concat([u32be(k.chainId), Buffer.from(k.pool.slice(2), 'hex')]), 32));
    const literal = BigInt(`0x${expandOnly(poolSeed, Buffer.concat([Buffer.from('n'), u32be(k.index)]), 64).toString('hex')}`) % SNARK_SCALAR_FIELD;
    expect(literal).not.toBe(k.nullifier);
  });
});
