import { describe, expect, it } from 'vitest';
import fc from 'fast-check';
import { numberToBytesBE } from '@noble/curves/utils.js';
import { bytesToHex } from '@noble/hashes/utils.js';
import { GhostPayCryptoError } from './errors.js';
import { encodeMetaAddress, decodeMetaAddress, generateKeySet } from './keys.js';
import { buildErc20Metadata, buildNativeMetadata, parseMetadata } from './metadata.js';
import { seededRng } from './rng.testutil.js';
import { CURVE_ORDER, isScalarBytes, isZeroized, parseCompressedPoint, secretScalarFromBytes, unsafeRevealSecret, zeroize } from './secret.js';
import { checkAnnouncement, deriveStealthPayment, deriveStealthSecret } from './stealth.js';

function errorCode(fn: () => unknown): string {
  try {
    fn();
    return 'NO_THROW';
  } catch (e) {
    return e instanceof GhostPayCryptoError ? e.code : `NON_CRYPTO:${e instanceof Error ? e.name : typeof e}`;
  }
}

const keys = generateKeySet(seededRng('audit-core-crypto-keys'));
const meta = encodeMetaAddress(keys);
const derived = deriveStealthPayment(meta, seededRng('audit-core-crypto-pay'));
const TOKEN = '0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48';
const goodMetadata = buildErc20Metadata(derived.viewTag, TOKEN, 123_456n);
const goodAnn = {
  schemeId: 1n,
  stealthAddress: derived.stealthAddress,
  ephemeralPublicKey: `0x${bytesToHex(derived.ephemeralPublicKey)}`,
  metadata: `0x${bytesToHex(goodMetadata)}`,
};

describe('core-crypto audit regressions (AUD-P1-05, AUD-P3-01)', () => {
  it('AUD-P1-05: checkAnnouncement validates viewingSecret as canonical scalar even for bad announcements', () => {
    const zeroScalar = new Uint8Array(32) as never;
    const orderScalar = numberToBytesBE(CURVE_ORDER, 32) as never;
    const shortScalar = new Uint8Array(31) as never;
    const nonBytes = 'deadbeef' as never;
    for (const badView of [zeroScalar, orderScalar, shortScalar, nonBytes]) {
      expect(errorCode(() => checkAnnouncement(goodAnn, badView, keys.spendingPublicKey))).toBe('INVALID_SCALAR');
      expect(errorCode(() => checkAnnouncement({ ...goodAnn, stealthAddress: '0xbad' }, badView, keys.spendingPublicKey))).toBe('INVALID_SCALAR');
    }
  });

  it('AUD-P1-05: checkAnnouncement treats nullish/non-object announcements as non-match instead of crashing', () => {
    expect(checkAnnouncement(null as never, keys.viewingSecret, keys.spendingPublicKey)).toEqual({ matches: false });
    expect(checkAnnouncement(undefined as never, keys.viewingSecret, keys.spendingPublicKey)).toEqual({ matches: false });
    expect(checkAnnouncement('0x1234' as never, keys.viewingSecret, keys.spendingPublicKey)).toEqual({ matches: false });
    expect(checkAnnouncement(goodAnn, keys.viewingSecret, keys.spendingPublicKey, null as never)).toEqual({
      matches: true,
      stealthAddress: derived.stealthAddress,
    });
  });

  it('AUD-P1-05: deriveStealthSecret validates announcement container, key container, and both scalars', () => {
    const zeroScalar = new Uint8Array(32) as never;
    expect(errorCode(() => deriveStealthSecret(null as never, keys))).toBe('INVALID_ANNOUNCEMENT');
    expect(errorCode(() => deriveStealthSecret('bad' as never, keys))).toBe('INVALID_ANNOUNCEMENT');
    expect(errorCode(() => deriveStealthSecret(goodAnn, null as never))).toBe('INVALID_SCALAR');
    expect(errorCode(() => deriveStealthSecret(goodAnn, { viewingSecret: zeroScalar, spendingSecret: keys.spendingSecret }))).toBe('INVALID_SCALAR');
    expect(errorCode(() => deriveStealthSecret(goodAnn, { viewingSecret: keys.viewingSecret, spendingSecret: zeroScalar }))).toBe('INVALID_SCALAR');
    expect(errorCode(() => deriveStealthSecret(goodAnn, { viewingSecret: keys.viewingSecret, spendingSecret: 'bad' as never }))).toBe('INVALID_SCALAR');
    const derivedNullOpt = deriveStealthSecret(goodAnn, keys, null as never);
    try {
      expect(isZeroized(derivedNullOpt)).toBe(false);
    } finally {
      zeroize(derivedNullOpt);
    }
  });

  it('AUD-P1-05: unsafeRevealSecret, isScalarBytes, and parseCompressedPoint reject non-Uint8Array or non-canonical inputs', () => {
    expect(errorCode(() => unsafeRevealSecret(new Uint8Array(32) as never))).toBe('INVALID_SCALAR');
    expect(errorCode(() => unsafeRevealSecret(numberToBytesBE(CURVE_ORDER, 32) as never))).toBe('INVALID_SCALAR');
    expect(errorCode(() => unsafeRevealSecret('abc' as never))).toBe('INVALID_SCALAR');
    expect(isScalarBytes('abc' as never)).toBe(false);
    expect(errorCode(() => parseCompressedPoint('abc' as never))).toBe('INVALID_POINT');

    const fakeScalarProto = Object.create(Uint8Array.prototype, { length: { value: 32 } }) as never;
    const fakePointProto = Object.create(Uint8Array.prototype, { length: { value: 33 }, 0: { value: 2 } }) as never;
    const clamped = new Uint8ClampedArray(32).fill(1) as never;
    const int8 = new Int8Array(32).fill(1) as never;
    const dv = new DataView(new ArrayBuffer(32)) as never;
    for (const bad of [fakeScalarProto, clamped, int8, dv]) {
      expect(isScalarBytes(bad)).toBe(false);
      expect(errorCode(() => secretScalarFromBytes(bad))).toBe('INVALID_SCALAR');
      expect(errorCode(() => unsafeRevealSecret(bad))).toBe('INVALID_SCALAR');
    }
    expect(errorCode(() => parseCompressedPoint(fakePointProto))).toBe('INVALID_POINT');
    expect(errorCode(() => parseCompressedPoint(new Uint8ClampedArray(33).fill(2) as never))).toBe('INVALID_POINT');
    expect(errorCode(() => encodeMetaAddress(null as never))).toBe('INVALID_POINT');
    expect(errorCode(() => decodeMetaAddress(Symbol('meta') as never))).toBe('INVALID_META_ADDRESS');
    expect(errorCode(() => decodeMetaAddress(123 as never))).toBe('INVALID_META_ADDRESS');
  });

  it('AUD-P1-05: post-zeroization inspection uses isZeroized while unsafeRevealSecret/stealth primitives fail closed', () => {
    const raw = numberToBytesBE(42n, 32);
    const scalar = secretScalarFromBytes(raw);
    expect(isZeroized(scalar)).toBe(false);
    expect(unsafeRevealSecret(scalar)).toEqual(raw);

    zeroize(scalar);
    expect(isZeroized(scalar)).toBe(true);
    expect(errorCode(() => unsafeRevealSecret(scalar))).toBe('INVALID_SCALAR');
    expect(errorCode(() => checkAnnouncement(goodAnn, scalar, keys.spendingPublicKey))).toBe('INVALID_SCALAR');
    expect(errorCode(() => deriveStealthSecret(goodAnn, { viewingSecret: scalar, spendingSecret: keys.spendingSecret }))).toBe('INVALID_SCALAR');
    expect(errorCode(() => deriveStealthSecret(goodAnn, { viewingSecret: keys.viewingSecret, spendingSecret: scalar }))).toBe('INVALID_SCALAR');

    expect(isZeroized(new Uint8Array(0))).toBe(false);
    expect(isZeroized(Uint8Array.of(0, 0, 1))).toBe(false);
    expect(isZeroized(null as never)).toBe(false);
    expect(isZeroized({ length: 32 } as never)).toBe(false);
    expect(isZeroized(Object.create(Uint8Array.prototype, { length: { value: 32 } }) as never)).toBe(false);
  });

  it('AUD-P3-01: metadata helpers reject non-Uint8Array and non-bigint inputs with GhostPayCryptoError instead of TypeError', () => {
    expect(errorCode(() => buildErc20Metadata(null as never, TOKEN, 1n))).toBe('INVALID_VIEW_TAG');
    expect(errorCode(() => buildNativeMetadata({ length: 1, 0: 7 } as never, 1n))).toBe('INVALID_VIEW_TAG');
    expect(errorCode(() => buildNativeMetadata(Object.create(Uint8Array.prototype, { length: { value: 1 }, 0: { value: 7 } }) as never, 1n))).toBe('INVALID_VIEW_TAG');
    expect(errorCode(() => buildErc20Metadata(1, TOKEN, '100' as never))).toBe('INVALID_AMOUNT');
    expect(errorCode(() => buildNativeMetadata(1, 1.5 as never))).toBe('INVALID_AMOUNT');
    expect(errorCode(() => buildNativeMetadata(1, undefined as never))).toBe('INVALID_AMOUNT');
    expect(errorCode(() => parseMetadata(null as never))).toBe('INVALID_METADATA');
    expect(errorCode(() => parseMetadata({ length: 57 } as never))).toBe('INVALID_METADATA');
    expect(errorCode(() => parseMetadata(Object.create(Uint8Array.prototype, { length: { value: 57 } }) as never))).toBe('INVALID_METADATA');
  });

  it('fuzz: invalid scalars and malformed metadata/announcements always fail closed with GhostPayCryptoError', () => {
    fc.assert(
      fc.property(
        fc.oneof(
          fc.uint8Array({ minLength: 0, maxLength: 64 }).filter((b) => !isScalarBytes(b)),
          fc.constantFrom(null, undefined, 123, '0x00', { length: 32 }),
        ),
        (badScalar) => {
          expect(errorCode(() => secretScalarFromBytes(badScalar as never))).toBe('INVALID_SCALAR');
          expect(errorCode(() => unsafeRevealSecret(badScalar as never))).toBe('INVALID_SCALAR');
          expect(errorCode(() => checkAnnouncement(goodAnn, badScalar as never, keys.spendingPublicKey))).toBe('INVALID_SCALAR');
        },
      ),
      { seed: 0x434f5247, numRuns: 100 },
    );

    const out = deriveStealthSecret(goodAnn, keys);
    try {
      expect(checkAnnouncement(goodAnn, keys.viewingSecret, keys.spendingPublicKey)).toEqual({
        matches: true,
        stealthAddress: derived.stealthAddress,
      });
    } finally {
      zeroize(out);
    }
  });
});
