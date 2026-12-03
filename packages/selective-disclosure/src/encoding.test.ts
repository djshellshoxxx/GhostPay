import { secp256k1 } from '@noble/curves/secp256k1.js';
import { sha256 } from '@noble/hashes/sha2.js';
import { utf8ToBytes } from '@noble/hashes/utils.js';
import { describe, expect, it } from 'vitest';
import {
  addressOf,
  eip191Digest,
  recoverEip191Address,
  signCompact,
  signEip191,
  taggedKeccak,
  taggedSha256,
  verifyCompact,
} from './encoding.js';
import { SelectiveDisclosureError } from './types.js';

const SECRET = Uint8Array.from({ length: 32 }, (_, i) => i + 1);
const PUB = secp256k1.getPublicKey(SECRET, true);
const D32 = sha256(utf8ToBytes('digest'));
const codeOf = (f: () => unknown): string => {
  try {
    f();
  } catch (e) {
    return e instanceof SelectiveDisclosureError ? e.code : 'OTHER';
  }
  return 'NONE';
};

describe('F5 encoding hardening', () => {
  it('taggedSha256 / taggedKeccak require a tag ending in NUL', () => {
    expect(codeOf(() => taggedSha256('GhostPay/x/v1', D32))).toBe('BAD_INPUT');
    expect(codeOf(() => taggedKeccak('GhostPay/x/v1', D32))).toBe('BAD_INPUT');
    expect(codeOf(() => taggedSha256('', D32))).toBe('BAD_INPUT');
    expect(codeOf(() => taggedSha256('GhostPay/x/v1\0', D32))).toBe('NONE');
    expect(codeOf(() => taggedKeccak('GhostPay/x/v1\0', D32))).toBe('NONE');
  });
  it('digest length must be 32 for signing, recovery and compact verification', () => {
    const sig = signEip191(D32, SECRET);
    const compact = signCompact(D32, SECRET);
    for (const bad of [new Uint8Array(0), new Uint8Array(31), new Uint8Array(33), new Uint8Array(64)]) {
      expect(codeOf(() => signEip191(bad, SECRET))).toBe('BAD_INPUT');
      expect(codeOf(() => signCompact(bad, SECRET))).toBe('BAD_INPUT');
      expect(recoverEip191Address(bad, sig)).toBeUndefined();
      expect(verifyCompact(compact, bad, PUB)).toBe(false);
    }
    expect(recoverEip191Address(D32, sig)).toBeDefined();
    expect(verifyCompact(compact, D32, PUB)).toBe(true);
    expect(recoverEip191Address(eip191Digest('x'), sig)).not.toBe(recoverEip191Address(D32, sig));
  });
  it('verifyCompact requires a 33-byte public key', () => {
    const compact = signCompact(D32, SECRET);
    expect(verifyCompact(compact, D32, secp256k1.getPublicKey(SECRET, false))).toBe(false);
    expect(verifyCompact(compact, D32, PUB.subarray(0, 32))).toBe(false);
    expect(verifyCompact(compact, D32, new Uint8Array(0))).toBe(false);
    expect(verifyCompact(compact.subarray(0, 63), D32, PUB)).toBe(false);
  });
  it('addressOf throws BAD_INPUT for infinity', () => {
    expect(codeOf(() => addressOf(secp256k1.Point.ZERO))).toBe('BAD_INPUT');
    expect(addressOf(secp256k1.Point.BASE)).toMatch(/^0x[0-9a-f]{40}$/);
  });
});
