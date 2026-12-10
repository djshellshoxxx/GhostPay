import type { Address } from 'viem';
import { describe, expect, it, vi } from 'vitest';

const POOL_A = '0x00000000000000000000000000000000000000a1' as Address;

const seenInfo: Uint8Array[] = [];

vi.mock('@noble/hashes/hkdf.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@noble/hashes/hkdf.js')>();
  return {
    ...actual,
    hkdf(hash: unknown, ikm: Uint8Array, salt: Uint8Array | undefined, info: Uint8Array, len: number) {
      // Initial poolSeed extraction uses len=32; scalar expansions use len=64 with tag+u32be(index)[+ctr].
      if (len === 64 && info) {
        seenInfo.push(new Uint8Array(info));
        // Return all-zero scalar on ctr=0 (5-byte info) for tag 'n' so expandScalar must retry with ctr=1 (6-byte info).
        if (info.length === 5 && info[0] === 'n'.charCodeAt(0)) {
          return new Uint8Array(64);
        }
      }
      return actual.hkdf(hash as Parameters<typeof actual.hkdf>[0], ikm, salt, info, len);
    },
  };
});

describe('ZK02 deriveNoteSecrets zero-scalar retry', () => {
  it('retries with counter byte appended when HKDF expansion yields 0 mod P', async () => {
    const { deriveNoteSecrets, SNARK_SCALAR_FIELD } = await import('./index.js');
    const seed = new Uint8Array(32).fill(9);
    const out = deriveNoteSecrets((f) => f(seed), 31337, POOL_A, 0);

    expect(out.nullifier).toBeGreaterThan(0n);
    expect(out.nullifier).toBeLessThan(SNARK_SCALAR_FIELD);
    expect(out.secret).toBeGreaterThan(0n);
    expect(out.secret).toBeLessThan(SNARK_SCALAR_FIELD);
    // 'n' tried ctr=0 (len 5) then ctr=1 (len 6, ending with byte 1)
    expect(seenInfo.some((b) => b.length === 5 && b[0] === 'n'.charCodeAt(0))).toBe(true);
    expect(seenInfo.some((b) => b.length === 6 && b[0] === 'n'.charCodeAt(0) && b[5] === 1)).toBe(true);
  });
});
