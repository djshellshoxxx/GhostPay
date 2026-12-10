/**
 * I-1 defence in depth: the HKDF info encoder refuses a value outside 0..2^32-1 instead of wrapping it
 * (`DataView.setUint32(2 ** 32 + 31337)` writes 31337). Only the three testnet chain ids pass the public
 * guard today, so this file stubs `assertTestnetChain` to reach the encoder with a chain id that a wider
 * allow-list, or a bypass, could let through. Invoice indices share the same encoder.
 */
import { describe, expect, it, vi } from 'vitest';
import { deriveChainKeys, deriveInvoiceKeyRange, deriveInvoiceKeys } from './derive.js';
import { MetadataHardeningError } from './guard.js';
import { SEED } from './testutil.testutil.js';

vi.mock('./guard.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('./guard.js')>();
  // Any integer chain id passes; everything else in guard.js stays real.
  const assertTestnetChain = (chainId: number): void => {
    if (!Number.isInteger(chainId)) real.assertTestnetChain(chainId);
  };
  return { ...real, assertTestnetChain };
});

function codeOf(fn: () => unknown): string {
  try {
    fn();
  } catch (e) {
    if (e instanceof MetadataHardeningError) return e.code;
    throw e;
  }
  return 'NO_THROW';
}

describe('I-1: u32 fields of the HKDF info never wrap', () => {
  it('the stub is in effect: a u32 chain id outside the testnet list derives in this file', () => {
    expect(deriveInvoiceKeys(SEED, 0, { chainId: 1 }).chainId).toBe(1);
  });

  it('a chain id of 2^32 + 31337 fails typed instead of reusing the chain 31337 keys', () => {
    expect(codeOf(() => deriveInvoiceKeys(SEED, 0, { chainId: 2 ** 32 + 31337 }))).toBe('INVALID_INPUT');
  });

  it('negative and too-large chain ids fail typed for every entry point', () => {
    for (const chainId of [-1, 2 ** 32, 2 ** 53 - 1]) {
      expect(codeOf(() => deriveInvoiceKeys(SEED, 7, { chainId }))).toBe('INVALID_INPUT');
      expect(codeOf(() => deriveInvoiceKeyRange(SEED, 0, 2, { chainId }))).toBe('INVALID_INPUT');
      expect(codeOf(() => deriveChainKeys(SEED, chainId))).toBe('INVALID_INPUT');
    }
  });
});
