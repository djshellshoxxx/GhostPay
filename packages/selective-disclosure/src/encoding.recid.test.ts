import { sha256 } from '@noble/hashes/sha2.js';
import { utf8ToBytes } from '@noble/hashes/utils.js';
import { describe, expect, it, vi } from 'vitest';
import { SelectiveDisclosureError } from './types.js';

const state = vi.hoisted(() => ({ recid: 0 }));

vi.mock('@noble/curves/secp256k1.js', async (orig) => {
  const m = await orig<typeof import('@noble/curves/secp256k1.js')>();
  const real = m.secp256k1;
  const wrapped = {
    ...real,
    sign: (...args: Parameters<typeof real.sign>): Uint8Array => {
      const out = Uint8Array.from(real.sign(...args) as Uint8Array);
      out[0] = state.recid;
      return out;
    },
  };
  return { ...m, secp256k1: wrapped };
});

const { signEip191 } = await import('./encoding.js');

describe('F5 signEip191 recovery id', () => {
  const D = sha256(utf8ToBytes('d'));
  const S = Uint8Array.from({ length: 32 }, (_, i) => i + 1);
  it('accepts 0 and 1 (v = 27, 28)', () => {
    state.recid = 0;
    expect(signEip191(D, S)[64]).toBe(27);
    state.recid = 1;
    expect(signEip191(D, S)[64]).toBe(28);
  });
  it.each([2, 3, 255])('rejects recovery id %i with BAD_SECRET', (r) => {
    state.recid = r;
    expect(() => signEip191(D, S)).toThrow(SelectiveDisclosureError);
    try {
      signEip191(D, S);
    } catch (e) {
      expect((e as SelectiveDisclosureError).code).toBe('BAD_SECRET');
    }
  });
});
