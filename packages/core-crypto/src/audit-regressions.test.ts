import vm from 'node:vm';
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

  it('rejects detached Uint8Array buffers cleanly without non-crypto exceptions', () => {
    const abScalar = new ArrayBuffer(32);
    new Uint8Array(abScalar).set(numberToBytesBE(7n, 32));
    const detachedScalar = new Uint8Array(abScalar);
    structuredClone(abScalar, { transfer: [abScalar] });

    expect(isScalarBytes(detachedScalar)).toBe(false);
    expect(isZeroized(detachedScalar)).toBe(false);
    expect(errorCode(() => secretScalarFromBytes(detachedScalar))).toBe('INVALID_SCALAR');
    expect(errorCode(() => unsafeRevealSecret(detachedScalar as never))).toBe('INVALID_SCALAR');

    const abPoint = new ArrayBuffer(33);
    new Uint8Array(abPoint).set(keys.spendingPublicKey);
    const detachedPoint = new Uint8Array(abPoint);
    structuredClone(abPoint, { transfer: [abPoint] });
    expect(errorCode(() => parseCompressedPoint(detachedPoint))).toBe('INVALID_POINT');

    const abMeta = new ArrayBuffer(57);
    new Uint8Array(abMeta).set(goodMetadata);
    const detachedMeta = new Uint8Array(abMeta);
    structuredClone(abMeta, { transfer: [abMeta] });
    expect(errorCode(() => parseMetadata(detachedMeta))).toBe('INVALID_METADATA');

    const abTag = new ArrayBuffer(1);
    new Uint8Array(abTag)[0] = 7;
    const detachedTag = new Uint8Array(abTag);
    structuredClone(abTag, { transfer: [abTag] });
    expect(errorCode(() => buildNativeMetadata(detachedTag, 1n))).toBe('INVALID_VIEW_TAG');
  });

  it('ignores poisoned Symbol.iterator and overridden .length / index properties on Uint8Array', () => {
    const poisonedPoint = new Uint8Array(33);
    Object.defineProperty(poisonedPoint, Symbol.iterator, {
      value: () => keys.spendingPublicKey.values(),
      configurable: true,
    });
    expect(errorCode(() => parseCompressedPoint(poisonedPoint))).toBe('INVALID_POINT');

    const poisonedMeta = new Uint8Array(57);
    Object.defineProperty(poisonedMeta, Symbol.iterator, {
      value: () => goodMetadata.values(),
      configurable: true,
    });
    expect(errorCode(() => parseMetadata(poisonedMeta))).toBe('INVALID_METADATA');

    const nonZeroSpoofLen = new Uint8Array(32);
    nonZeroSpoofLen[1] = 1;
    Object.defineProperty(nonZeroSpoofLen, 'length', { value: 1, configurable: true });
    expect(isZeroized(nonZeroSpoofLen)).toBe(false);

    class SubclassSpoofLen extends Uint8Array {
      public override get length(): number {
        return 1;
      }
    }
    const subSpoof = new SubclassSpoofLen(32);
    subSpoof[31] = 1;
    expect(isZeroized(subSpoof)).toBe(false);

    const spoofedBufferU8 = new SubclassSpoofLen(32);
    spoofedBufferU8[31] = 1;
    Object.defineProperty(spoofedBufferU8, 'buffer', { value: new ArrayBuffer(32), configurable: true });
    Object.defineProperty(spoofedBufferU8, 'byteOffset', { value: 0, configurable: true });
    expect(isZeroized(spoofedBufferU8)).toBe(false);
    expect(isScalarBytes(spoofedBufferU8)).toBe(true);

    const proxied = new Proxy(new Uint8Array(32).fill(1), {});
    expect(isScalarBytes(proxied)).toBe(false);
    expect(isZeroized(proxied)).toBe(false);
    expect(errorCode(() => secretScalarFromBytes(proxied))).toBe('INVALID_SCALAR');
    expect(errorCode(() => unsafeRevealSecret(proxied as never))).toBe('INVALID_SCALAR');

    const overLongScalar = new Uint8Array(33);
    overLongScalar[31] = 1;
    Object.defineProperty(overLongScalar, 'length', { value: 32, configurable: true });
    expect(isScalarBytes(overLongScalar)).toBe(false);
    expect(errorCode(() => secretScalarFromBytes(overLongScalar))).toBe('INVALID_SCALAR');
    expect(errorCode(() => unsafeRevealSecret(overLongScalar as never))).toBe('INVALID_SCALAR');

    const overLongTag = new Uint8Array([7, 9]);
    Object.defineProperty(overLongTag, 'length', { value: 1, configurable: true });
    expect(errorCode(() => buildNativeMetadata(overLongTag, 1n))).toBe('INVALID_VIEW_TAG');
  });

  it('rejects SharedArrayBuffer views and forged Symbol.toStringTag while accepting cross-realm Uint8Array and Buffer', () => {
    const sabScalar = new Uint8Array(new SharedArrayBuffer(32));
    sabScalar.set(numberToBytesBE(7n, 32));
    const crossSabScalar = vm.runInNewContext(
      '(() => { const b = new Uint8Array(new SharedArrayBuffer(32)); b[31] = 7; return b; })()',
    ) as Uint8Array;
    for (const sab of [sabScalar, crossSabScalar]) {
      expect(isScalarBytes(sab)).toBe(false);
      expect(isZeroized(sab)).toBe(false);
      expect(errorCode(() => secretScalarFromBytes(sab))).toBe('INVALID_SCALAR');
      expect(errorCode(() => unsafeRevealSecret(sab as never))).toBe('INVALID_SCALAR');
    }
    const sabPoint = new Uint8Array(new SharedArrayBuffer(33));
    sabPoint.set(keys.spendingPublicKey);
    expect(errorCode(() => parseCompressedPoint(sabPoint))).toBe('INVALID_POINT');
    const sabMeta = new Uint8Array(new SharedArrayBuffer(57));
    sabMeta.set(goodMetadata);
    expect(errorCode(() => parseMetadata(sabMeta))).toBe('INVALID_METADATA');
    const sabTag = new Uint8Array(new SharedArrayBuffer(1));
    sabTag[0] = 7;
    expect(errorCode(() => buildNativeMetadata(sabTag, 1n))).toBe('INVALID_VIEW_TAG');

    const forgedTagPlain = { [Symbol.toStringTag]: 'Uint8Array', length: 32 };
    const forgedTagDv = new DataView(new ArrayBuffer(32));
    Object.defineProperty(forgedTagDv, Symbol.toStringTag, { value: 'Uint8Array' });
    const forgedTagInt8 = new Int8Array(32).fill(1);
    Object.defineProperty(forgedTagInt8, Symbol.toStringTag, { value: 'Uint8Array' });
    for (const forged of [forgedTagPlain, forgedTagDv, forgedTagInt8]) {
      expect(isScalarBytes(forged as never)).toBe(false);
      expect(isZeroized(forged as never)).toBe(false);
      expect(errorCode(() => secretScalarFromBytes(forged as never))).toBe('INVALID_SCALAR');
      expect(errorCode(() => unsafeRevealSecret(forged as never))).toBe('INVALID_SCALAR');
    }

    const crossRealmScalar = vm.runInNewContext(
      '(() => { const b = new Uint8Array(32); b[31] = 9; return b; })()',
    ) as Uint8Array;
    const crossRealmPoint = vm.runInNewContext(
      `Uint8Array.from(${JSON.stringify(Array.from(keys.spendingPublicKey))})`,
    ) as Uint8Array;
    const crossRealmMeta = vm.runInNewContext(
      `Uint8Array.from(${JSON.stringify(Array.from(goodMetadata))})`,
    ) as Uint8Array;
    const crossRealmTag = vm.runInNewContext('Uint8Array.of(9)') as Uint8Array;
    const sCross = secretScalarFromBytes(crossRealmScalar);
    try {
      expect(unsafeRevealSecret(sCross)).toEqual(numberToBytesBE(9n, 32));
      expect(parseCompressedPoint(crossRealmPoint)).toEqual(keys.spendingPublicKey);
      expect(parseMetadata(crossRealmMeta).netAmount).toBe(123_456n);
      expect(buildNativeMetadata(crossRealmTag, 1n)[0]).toBe(9);
    } finally {
      zeroize(sCross);
    }

    const nodeBufScalar = Buffer.from(numberToBytesBE(11n, 32));
    const sBuf = secretScalarFromBytes(nodeBufScalar);
    try {
      expect(unsafeRevealSecret(sBuf)).toEqual(numberToBytesBE(11n, 32));
    } finally {
      zeroize(sBuf);
    }
  });

  it('snapshots viewingSecret and spendingSecret before parseAnnouncement against announcement-getter TOCTOU zeroize', () => {
    const viewRaw = unsafeRevealSecret(keys.viewingSecret);
    const spendRaw = unsafeRevealSecret(keys.spendingSecret);
    const mutableView = secretScalarFromBytes(viewRaw);
    const mutableSpend = secretScalarFromBytes(spendRaw);
    zeroize(viewRaw, spendRaw);

    const annMutatingView = {
      schemeId: 1n,
      stealthAddress: goodAnn.stealthAddress,
      ephemeralPublicKey: goodAnn.ephemeralPublicKey,
      get metadata(): string {
        zeroize(mutableView);
        return goodAnn.metadata;
      },
    };
    try {
      expect(checkAnnouncement(annMutatingView, mutableView, keys.spendingPublicKey)).toEqual({
        matches: true,
        stealthAddress: derived.stealthAddress,
      });
    } finally {
      zeroize(mutableView);
    }

    const view2Raw = unsafeRevealSecret(keys.viewingSecret);
    const mutableView2 = secretScalarFromBytes(view2Raw);
    zeroize(view2Raw);
    const annMutatingBoth = {
      schemeId: 1n,
      stealthAddress: goodAnn.stealthAddress,
      ephemeralPublicKey: goodAnn.ephemeralPublicKey,
      get metadata(): string {
        zeroize(mutableView2, mutableSpend);
        return goodAnn.metadata;
      },
    };
    const out = deriveStealthSecret(annMutatingBoth, {
      viewingSecret: mutableView2,
      spendingSecret: mutableSpend,
    });
    const refOut = deriveStealthSecret(goodAnn, keys);
    try {
      expect(unsafeRevealSecret(out)).toEqual(unsafeRevealSecret(refOut));
    } finally {
      zeroize(mutableView2, mutableSpend, out, refOut);
    }
  });

  it('validates announcement metadata encoding without hiding valid >1024-byte ERC-5564 announcements', () => {
    const largeValid = { ...goodAnn, metadata: `${goodAnn.metadata}${'ee'.repeat(64 * 1024)}` };
    const nonString = { ...goodAnn, metadata: 123 as unknown as string };
    const badHexTail = { ...goodAnn, metadata: `${goodAnn.metadata}${'00'.repeat(1024)}zz` };
    const emptyHex = { ...goodAnn, metadata: '0x' };
    const oddHex = { ...goodAnn, metadata: '0x0' };
    const upperPrefix = { ...goodAnn, metadata: `0X${goodAnn.metadata.slice(2)}` };

    for (const bad of [nonString, badHexTail, emptyHex, oddHex, upperPrefix]) {
      expect(checkAnnouncement(bad, keys.viewingSecret, keys.spendingPublicKey)).toEqual({ matches: false });
      expect(errorCode(() => deriveStealthSecret(bad, keys))).toBe('INVALID_ANNOUNCEMENT');
    }

    expect(checkAnnouncement(largeValid, keys.viewingSecret, keys.spendingPublicKey)).toEqual({
      matches: true,
      stealthAddress: derived.stealthAddress,
    });
    const largeSecret = deriveStealthSecret(largeValid, keys);
    const refSecret = deriveStealthSecret(goodAnn, keys);
    try {
      expect(unsafeRevealSecret(largeSecret)).toEqual(unsafeRevealSecret(refSecret));
    } finally {
      zeroize(largeSecret, refSecret);
    }
  });
});
