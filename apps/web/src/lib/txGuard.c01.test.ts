import { describe, expect, it } from 'vitest';
import { fakeManifest } from '../test/fakeManifest';
import { reviewPolicy } from './txGuard';

describe('txGuard reviewPolicy chain matching', () => {
  it('builds a policy when manifest.chainId matches target chainId', () => {
    const manifest = fakeManifest(84532);
    expect(reviewPolicy(manifest, 84532).feeRecipient).toBe(manifest.feeRecipient);
  });

  it('fails closed when manifest.chainId does not match target chainId', () => {
    const baseManifest = fakeManifest(84532);
    expect(() => reviewPolicy(baseManifest, 11155111)).toThrow(/CHAIN_MISMATCH/);
    expect(() => reviewPolicy(fakeManifest(11155111), 84532)).toThrow(/CHAIN_MISMATCH/);
  });
});
