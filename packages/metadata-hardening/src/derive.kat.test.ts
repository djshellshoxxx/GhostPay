/**
 * Known-answer vectors for `deriveInvoiceKeys` (lead review M3, 2026-12-03).
 *
 * `derive.ts` feeds an HKDF-SHA256 stream into core-crypto's `generateKeySet` through its
 * `RandomSource` hook, so the derived keys depend on how core-crypto consumes that stream
 * (32 bytes per scalar, rejection outside [1, n)). The vectors below were computed by the
 * independent reference implementation in this file (raw `@noble/hashes` HKDF + `@noble/curves`
 * secp256k1, no core-crypto), and are pinned as literals: a change to core-crypto's sampling, the
 * info encoding or the role labels fails CI here instead of silently changing every user's keys.
 * See `docs/DERIVATION.md`.
 */
import { hkdf } from '@noble/hashes/hkdf.js';
import { sha256 } from '@noble/hashes/sha2.js';
import { bytesToHex, concatBytes } from '@noble/hashes/utils.js';
import { secp256k1 } from '@noble/curves/secp256k1.js';
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { decodeMetaAddress } from '@ghostpay/core-crypto';
import { deriveInvoiceKeys, publicKeyHex } from './derive.js';

const SEED = Uint8Array.from({ length: 32 }, (_, i) => i + 1);
const N = secp256k1.Point.CURVE().n;
const enc = new TextEncoder();
const u32 = (n: number): Uint8Array => {
  const b = new Uint8Array(4);
  new DataView(b.buffer).setUint32(0, n, false);
  return b;
};

/** Reference: the two public keys (spend, view) for one (role, chain, index) stream. */
function reference(seed: Uint8Array, role: string, chain: number | undefined, index: number | undefined): [string, string] {
  const c = chain === undefined ? new Uint8Array([0]) : concatBytes(new Uint8Array([1]), u32(chain));
  const i = index === undefined ? new Uint8Array([0]) : concatBytes(new Uint8Array([1]), u32(index));
  const label = chain === undefined ? 'ghostpay/mh/id/v1' : 'ghostpay/mh/chain/v1';
  const info = concatBytes(enc.encode(label), new Uint8Array([0]), enc.encode(role), new Uint8Array([0]), c, i);
  const out: string[] = [];
  for (let j = 0; out.length < 2; j++) {
    const block = hkdf(sha256, seed, undefined, concatBytes(info, u32(j)), 32);
    const v = BigInt('0x' + bytesToHex(block));
    if (v >= 1n && v < N) out.push(bytesToHex(secp256k1.getPublicKey(block, true)));
  }
  return [out[0] as string, out[1] as string];
}

function keysOf(k: ReturnType<typeof deriveInvoiceKeys>): { spend: string; view: string; signer: string } {
  const d = decodeMetaAddress(k.metaAddress);
  return { spend: bytesToHex(d.spendingPublicKey), view: bytesToHex(d.viewingPublicKey), signer: publicKeyHex(k.signer.publicKey) };
}

describe('derive known-answer vectors (SEED = 0x01..0x20)', () => {
  it('stealth key sets per index and chain', () => {
    const cases: [number | undefined, number, string, string][] = [
      [undefined, 0, '02d5f412f6d3a9c69a86a0a1b0978cfccb0dc046988b21deae0075ca04bd3d7044', '0335f8a036cfb5713aac932a416540ee39b469224682b58151490e91ec7db48562'],
      [undefined, 0xffff_ffff, '0219653178da1577969c9ba8d4e29a4d2f15a867bdfa4462e3cb85c9146c7288f9', '0240b4cb93b289a4ec3405747d43cbff63ebcc0f9c25ff7903a8a5dd02259c9a01'],
      [11155111, 0, '0350015fc37fdc0daf990b4f57b47d9b286316c9287519c78dc573b7f940a22410', '02d4654f1c399f6def3810efbe6389ec6805f362c599c447b0a9f1d28ea2d112c7'],
      [84532, 7, '0219a53350462ec52d00f2b10d5ca440edb083c23fc3c885112af9e7eeaad5a23b', '03773b3f6d25a86a52af56fb71b0aefa30e62e631cbe5be4e30486fce53f9d4ca1'],
    ];
    for (const [chainId, index, spend, view] of cases) {
      const k = keysOf(deriveInvoiceKeys(SEED, index, chainId === undefined ? {} : { chainId }));
      expect([k.spend, k.view], `${chainId}/${index}`).toEqual([spend, view]);
    }
  });
  it('signer keys for every signer mode', () => {
    expect(keysOf(deriveInvoiceKeys(SEED, 9, { signerMode: 'long-lived' })).signer).toBe('0262d1f4474bc5d8eac586e514efb18e2c70ea7d8dcf08cc944b26d48c6955cda1');
    expect(keysOf(deriveInvoiceKeys(SEED, 9, { chainId: 31337, signerMode: 'per-chain' })).signer).toBe('036b8048a1ad4cc510a21577dceb4444e830b9797e22d2685e87ecab4c8a59b4e6');
    expect(keysOf(deriveInvoiceKeys(SEED, 3, { signerMode: 'per-invoice' })).signer).toBe('0380c08fd52ded4b058b3d80c42dfe4e44ddb9d970c1ba13abc210f00ee6c6fcfb');
  });
  it('matches the independent reference for random seeds, chains and indices', () => {
    fc.assert(
      fc.property(fc.uint8Array({ minLength: 32, maxLength: 64 }), fc.constantFrom(undefined, 31337, 11155111, 84532), fc.nat({ max: 0xffff_ffff }), (seed, chainId, index) => {
        const k = keysOf(deriveInvoiceKeys(seed, index, chainId === undefined ? {} : { chainId }));
        expect([k.spend, k.view]).toEqual(reference(seed, 'stealth', chainId, index));
        expect(k.signer).toBe(reference(seed, 'signer', chainId, index)[0]);
      }),
      { seed: 0x6b61_7401, numRuns: 60 },
    );
  });
});
