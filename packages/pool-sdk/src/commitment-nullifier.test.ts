import { readFileSync } from 'node:fs';
import { hkdf } from '@noble/hashes/hkdf.js';
import { sha256 } from '@noble/hashes/sha2.js';
import type { Address } from 'viem';
import { describe, expect, it } from 'vitest';
import {
  MAX_VALUE,
  POOL_CHAIN_IDS,
  PoolSdkError,
  SNARK_SCALAR_FIELD,
  commitment,
  deriveNoteSecrets,
  inField,
  noteCommitment,
  nullifierHash,
  poseidonT2,
  poseidonT3,
  poseidonT4,
  precommitment,
} from './index.js';

interface VectorFile {
  readonly poseidon: {
    readonly t2: readonly { readonly in: readonly [string]; readonly out: string }[];
    readonly t3: readonly { readonly in: readonly [string, string]; readonly out: string }[];
    readonly t4: readonly { readonly in: readonly [string, string, string]; readonly out: string }[];
  };
  readonly notes: readonly {
    readonly value: string;
    readonly label: string;
    readonly nullifier: string;
    readonly secret: string;
    readonly precommitment: string;
    readonly commitment: string;
    readonly nullifierHash: string;
  }[];
}

const vectors = JSON.parse(
  readFileSync(new URL('../../../test-vectors/shielded-pool.json', import.meta.url), 'utf8'),
) as VectorFile;

const POOL_A = '0x00000000000000000000000000000000000000a1' as Address;
const POOL_B = '0x00000000000000000000000000000000000000b2' as Address;
const MIXED_CASE_POOL = '0xaAaAaAaaAaAaAaaAaAAAAAAAAaaaAaAaAaaAaaAa' as Address;
const LOWER_POOL = MIXED_CASE_POOL.toLowerCase() as Address;

function bytesToBigInt(bytes: Uint8Array): bigint {
  let out = 0n;
  for (const b of bytes) out = (out << 8n) | BigInt(b);
  return out;
}

function splitmix64(state: { s: bigint }): bigint {
  state.s = (state.s + 0x9e3779b97f4a7c15n) & 0xffffffffffffffffn;
  let z = state.s;
  z = ((z ^ (z >> 30n)) * 0xbf58476d1ce4e5b9n) & 0xffffffffffffffffn;
  z = ((z ^ (z >> 27n)) * 0x94d049bb133111ebn) & 0xffffffffffffffffn;
  return z ^ (z >> 31n);
}

function expectInvalidInput(fn: () => unknown): void {
  let err: unknown;
  try {
    fn();
  } catch (e) {
    err = e;
  }
  expect(err).toBeInstanceOf(PoolSdkError);
  expect((err as PoolSdkError).code).toBe('INVALID_INPUT');
}

describe('ZK02 commitment and nullifier correctness', () => {
  it('matches every Poseidon T2/T3/T4 and note hash vector in test-vectors/shielded-pool.json', () => {
    for (const v of vectors.poseidon.t2) {
      expect(poseidonT2(BigInt(v.in[0]))).toBe(BigInt(v.out));
      expect(nullifierHash(BigInt(v.in[0]))).toBe(BigInt(v.out));
    }
    for (const v of vectors.poseidon.t3) {
      expect(poseidonT3(BigInt(v.in[0]), BigInt(v.in[1]))).toBe(BigInt(v.out));
    }
    for (const v of vectors.poseidon.t4) {
      expect(poseidonT4(BigInt(v.in[0]), BigInt(v.in[1]), BigInt(v.in[2]))).toBe(BigInt(v.out));
    }
    for (const n of vectors.notes) {
      const value = BigInt(n.value);
      const label = BigInt(n.label);
      const nullifier = BigInt(n.nullifier);
      const secret = BigInt(n.secret);
      const pre = precommitment({ nullifier, secret });
      expect(pre).toBe(BigInt(n.precommitment));
      expect(commitment(value, label, pre)).toBe(BigInt(n.commitment));
      expect(nullifierHash(nullifier)).toBe(BigInt(n.nullifierHash));
      expect(
        noteCommitment({
          value,
          label,
          nullifier,
          secret,
        }),
      ).toBe(BigInt(n.commitment));
    }
  });

  it('derives secrets matching exact HKDF-SHA256 spec with domain separation across chainId, pool, and index', () => {
    const seed = new Uint8Array(32).map((_, i) => (i * 17 + 5) & 0xff);
    const derived = deriveNoteSecrets((f) => f(new Uint8Array(seed)), 31337, POOL_A, 7);

    // Reference derivation matching notes.ts: HKDF(sha256, poolSeed, new Uint8Array(0), info, 64) mod P
    const infoPool = new Uint8Array(24);
    new DataView(infoPool.buffer).setUint32(0, 31337, false);
    const poolHex = POOL_A.slice(2);
    for (let i = 0; i < 20; i++) infoPool[4 + i] = parseInt(poolHex.slice(i * 2, i * 2 + 2), 16);
    const poolSeed = hkdf(sha256, seed, new TextEncoder().encode('ghostpay/shielded-pool/v1'), infoPool, 32);

    const nInfo = new Uint8Array(5);
    nInfo[0] = 'n'.charCodeAt(0);
    new DataView(nInfo.buffer).setUint32(1, 7, false);
    const sInfo = new Uint8Array(5);
    sInfo[0] = 's'.charCodeAt(0);
    new DataView(sInfo.buffer).setUint32(1, 7, false);
    const refN = bytesToBigInt(hkdf(sha256, poolSeed, new Uint8Array(0), nInfo, 64)) % SNARK_SCALAR_FIELD;
    const refS = bytesToBigInt(hkdf(sha256, poolSeed, new Uint8Array(0), sInfo, 64)) % SNARK_SCALAR_FIELD;

    expect(derived.nullifier).toBe(refN);
    expect(derived.secret).toBe(refS);

    const seen = new Set<string>();
    for (const chainId of POOL_CHAIN_IDS) {
      for (const pool of [POOL_A, POOL_B]) {
        for (const index of [0, 1, 2, 0xffffffff]) {
          const s = deriveNoteSecrets((f) => f(new Uint8Array(seed)), chainId, pool, index);
          expect(s.nullifier).toBeGreaterThan(0n);
          expect(s.nullifier).toBeLessThan(SNARK_SCALAR_FIELD);
          expect(s.secret).toBeGreaterThan(0n);
          expect(s.secret).toBeLessThan(SNARK_SCALAR_FIELD);
          expect(s.nullifier).not.toBe(s.secret);
          const tag = `${s.nullifier}:${s.secret}`;
          expect(seen.has(tag)).toBe(false);
          seen.add(tag);
        }
      }
    }

    // Address checksum case maps identically to 20-byte pool domain separator
    const a1 = deriveNoteSecrets((f) => f(new Uint8Array(seed)), 11155111, MIXED_CASE_POOL, 3);
    const a2 = deriveNoteSecrets((f) => f(new Uint8Array(seed)), 11155111, LOWER_POOL, 3);
    expect(a1).toEqual(a2);
  });

  it('rejects out-of-range note indices, non-testnet chains, short seeds, and out-of-field elements on every argument', () => {
    const seed = new Uint8Array(32).fill(1);
    expect(() => deriveNoteSecrets((f) => f(new Uint8Array(seed)), 1, POOL_A, 0)).toThrowError(/chain/i);
    expectInvalidInput(() => deriveNoteSecrets((f) => f(new Uint8Array(seed)), 31337, POOL_A, -1));
    expectInvalidInput(() => deriveNoteSecrets((f) => f(new Uint8Array(seed)), 31337, POOL_A, 1.5));
    expectInvalidInput(() => deriveNoteSecrets((f) => f(new Uint8Array(seed)), 31337, POOL_A, 2 ** 32));
    expectInvalidInput(() => deriveNoteSecrets((f) => f(new Uint8Array(15)), 31337, POOL_A, 0));

    expect(inField(0n)).toBe(true);
    expect(inField(SNARK_SCALAR_FIELD - 1n)).toBe(true);
    expect(inField(-1n)).toBe(false);
    expect(inField(SNARK_SCALAR_FIELD)).toBe(false);

    for (const bad of [-1n, SNARK_SCALAR_FIELD, SNARK_SCALAR_FIELD + 1n]) {
      expectInvalidInput(() => poseidonT2(bad));
      expectInvalidInput(() => poseidonT3(bad, 1n));
      expectInvalidInput(() => poseidonT3(1n, bad));
      expectInvalidInput(() => poseidonT4(bad, 2n, 3n));
      expectInvalidInput(() => poseidonT4(1n, bad, 3n));
      expectInvalidInput(() => poseidonT4(1n, 2n, bad));
      expectInvalidInput(() => nullifierHash(bad));
      expectInvalidInput(() => precommitment({ nullifier: bad, secret: 1n }));
      expectInvalidInput(() => precommitment({ nullifier: 1n, secret: bad }));
      expectInvalidInput(() => commitment(bad, 0n, 0n));
      expectInvalidInput(() => commitment(1n, bad, 1n));
      expectInvalidInput(() => commitment(1n, 1n, bad));
    }
    // Change notes can have value 0 and notes accept field elements up to MAX_VALUE < P
    expect(inField(commitment(0n, 0n, 0n))).toBe(true);
    expect(inField(commitment(MAX_VALUE, 0n, 0n))).toBe(true);
    expect(inField(poseidonT2(SNARK_SCALAR_FIELD - 1n))).toBe(true);
  });

  it('preserves collision-free distinct precommitments and commitments across 500 deterministic derivations', () => {
    const prng = { s: 0x123456789abcdef0n };
    const preSet = new Set<bigint>();
    const commSet = new Set<bigint>();
    for (let i = 0; i < 500; i++) {
      const seed = new Uint8Array(32);
      const dv = new DataView(seed.buffer);
      dv.setBigUint64(0, splitmix64(prng));
      dv.setBigUint64(8, splitmix64(prng));
      dv.setBigUint64(16, splitmix64(prng));
      dv.setBigUint64(24, splitmix64(prng));
      const secrets = deriveNoteSecrets((f) => f(seed), 31337, POOL_A, i);
      const pre = precommitment(secrets);
      const comm = commitment(BigInt(i + 1), BigInt(i + 1000), pre);
      expect(inField(pre)).toBe(true);
      expect(inField(comm)).toBe(true);
      expect(preSet.has(pre)).toBe(false);
      expect(commSet.has(comm)).toBe(false);
      preSet.add(pre);
      commSet.add(comm);
    }
  });
});
