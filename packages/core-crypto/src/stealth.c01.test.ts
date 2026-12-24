import {
  checkStealthAddress,
  computeStealthKey,
  generateStealthAddress,
  VALID_SCHEME_ID,
} from '@scopelift/stealth-address-sdk';
import { bytesToNumberBE, numberToBytesBE } from '@noble/curves/utils.js';
import { bytesToHex, hexToBytes } from '@noble/hashes/utils.js';
import { publicKeyToAddress } from 'viem/utils';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { CryptoErrorCode, PublicAnnouncement, SecretScalar } from './index.js';
import type { RandomSource } from './rng.js';

const hooks = vi.hoisted(() => ({
  forcedDigests: [] as Uint8Array[],
  throwOnKeccak: false,
  throwOnBytesToNumberDigest: false,
  throwOnBytesToNumberSpend: false,
  throwOnGetPublicKey: false,
  throwOnGetPublicKeyCallsLeft: 0,
  lastSharedDigest: null as Uint8Array | null,
  lastRevealedSpend: null as Uint8Array | null,
  capturedSharedSecrets: [] as Uint8Array[],
  capturedSharedDigests: [] as Uint8Array[],
  capturedEphemerals: [] as Uint8Array[],
  capturedKeyBytes: [] as Uint8Array[],
  capturedRevealedSpend: [] as Uint8Array[],
  capturedRandomScalars: [] as Uint8Array[],
}));

vi.mock('@noble/hashes/sha3.js', async (orig) => {
  const real = await orig<typeof import('@noble/hashes/sha3.js')>();
  const keccak_256 = ((msg: Uint8Array) => {
    if (hooks.throwOnKeccak) {
      hooks.throwOnKeccak = false;
      throw new Error('forced keccak_256 failure');
    }
    const out = msg.length === 33 ? (hooks.forcedDigests.shift() ?? real.keccak_256(msg)) : real.keccak_256(msg);
    if (msg.length === 33) {
      hooks.lastSharedDigest = out;
      hooks.capturedSharedDigests.push(out);
    }
    return out;
  }) as typeof real.keccak_256;
  return { ...real, keccak_256 };
});

vi.mock('@noble/curves/secp256k1.js', async (orig) => {
  const real = await orig<typeof import('@noble/curves/secp256k1.js')>();
  const realSecp = real.secp256k1;
  const secp256k1 = {
    ...realSecp,
    getSharedSecret(privKey: Uint8Array, pubKey: Uint8Array, isCompressed?: boolean): Uint8Array {
      hooks.capturedEphemerals.push(privKey);
      const shared = realSecp.getSharedSecret(privKey, pubKey, isCompressed);
      hooks.capturedSharedSecrets.push(shared);
      return shared;
    },
    getPublicKey(privKey: Uint8Array, isCompressed?: boolean): Uint8Array {
      hooks.capturedKeyBytes.push(privKey);
      if (hooks.throwOnGetPublicKey) {
        if (hooks.throwOnGetPublicKeyCallsLeft <= 1) {
          hooks.throwOnGetPublicKey = false;
          throw new Error('forced getPublicKey failure');
        }
        hooks.throwOnGetPublicKeyCallsLeft -= 1;
      }
      return realSecp.getPublicKey(privKey, isCompressed);
    },
  };
  return { ...real, secp256k1 };
});

vi.mock('@noble/curves/utils.js', async (orig) => {
  const real = await orig<typeof import('@noble/curves/utils.js')>();
  return {
    ...real,
    bytesToNumberBE(bytes: Uint8Array): bigint {
      if (hooks.throwOnBytesToNumberDigest && bytes === hooks.lastSharedDigest) {
        hooks.throwOnBytesToNumberDigest = false;
        throw new Error('forced bytesToNumberBE digest failure');
      }
      if (hooks.throwOnBytesToNumberSpend && bytes === hooks.lastRevealedSpend) {
        hooks.throwOnBytesToNumberSpend = false;
        throw new Error('forced bytesToNumberBE spend failure');
      }
      return real.bytesToNumberBE(bytes);
    },
  };
});

vi.mock('./secret.js', async (orig) => {
  const real = await orig<typeof import('./secret.js')>();
  return {
    ...real,
    unsafeRevealSecret(secret: SecretScalar): Uint8Array {
      const out = real.unsafeRevealSecret(secret);
      hooks.lastRevealedSpend = out;
      hooks.capturedRevealedSpend.push(out);
      return out;
    },
  };
});

vi.mock('./rng.js', async (orig) => {
  const real = await orig<typeof import('./rng.js')>();
  return {
    ...real,
    randomScalar(rng?: RandomSource): SecretScalar {
      const s = real.randomScalar(rng);
      hooks.capturedRandomScalars.push(s);
      return s;
    },
  };
});

const { secp256k1 } = await import('@noble/curves/secp256k1.js');
const {
  CURVE_ORDER,
  GhostPayCryptoError,
  buildErc20Metadata,
  buildNativeMetadata,
  checkAnnouncement,
  decodeMetaAddress,
  deriveStealthPayment,
  deriveStealthSecret,
  encodeMetaAddress,
  generateKeySet,
  parseCompressedPoint,
  parseMetadata,
  randomScalar,
  secretScalarFromBytes,
  unsafeRevealSecret,
  zeroize,
} = await import('./index.js');
const { isScalarBytes } = await import('./secret.js');
const { constantRng, scriptedRng, seededRng } = await import('./rng.testutil.js');
const { G, compress, eip55, mul, refScheme1 } = await import('./secp256k1-ref.testutil.js');

const hex0x = (b: Uint8Array): `0x${string}` => `0x${bytesToHex(b)}`;
const allZero = (b: Uint8Array): boolean => Array.from(b).every((v) => v === 0);

function resetHooks(): void {
  hooks.forcedDigests.length = 0;
  hooks.throwOnKeccak = false;
  hooks.throwOnBytesToNumberDigest = false;
  hooks.throwOnBytesToNumberSpend = false;
  hooks.throwOnGetPublicKey = false;
  hooks.throwOnGetPublicKeyCallsLeft = 0;
  hooks.lastSharedDigest = null;
  hooks.lastRevealedSpend = null;
  hooks.capturedSharedSecrets.length = 0;
  hooks.capturedSharedDigests.length = 0;
  hooks.capturedEphemerals.length = 0;
  hooks.capturedKeyBytes.length = 0;
  hooks.capturedRevealedSpend.length = 0;
  hooks.capturedRandomScalars.length = 0;
}

function errorCode(fn: () => unknown): CryptoErrorCode | 'NOT_A_CRYPTO_ERROR' | 'NO_THROW' {
  try {
    fn();
  } catch (e) {
    return e instanceof GhostPayCryptoError ? e.code : 'NOT_A_CRYPTO_ERROR';
  }
  return 'NO_THROW';
}

const USDC = '0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48';

describe('M01 scheme-1 derivation hardening & isolation', () => {
  beforeEach(() => {
    resetHooks();
  });

  const baseKeys = generateKeySet(seededRng('c01-base-keys'));
  const baseMeta = encodeMetaAddress(baseKeys);
  const basePay = deriveStealthPayment(baseMeta, seededRng('c01-base-pay'));
  const baseAnn: PublicAnnouncement = {
    schemeId: 1n,
    stealthAddress: basePay.stealthAddress,
    ephemeralPublicKey: hex0x(basePay.ephemeralPublicKey),
    metadata: hex0x(basePay.metadataPrefix),
  };

  describe('scalar validation in deriveStealthSecret and checkAnnouncement', () => {
    it('rejects invalid spendingSecret in deriveStealthSecret without reducing mod n', () => {
      const zeroedSpend = secretScalarFromBytes(numberToBytesBE(5n, 32));
      zeroize(zeroedSpend);

      const badSpends: unknown[] = [
        new Uint8Array(32), // 0
        numberToBytesBE(CURVE_ORDER, 32), // n
        numberToBytesBE(CURVE_ORDER + 1n, 32), // n + 1
        new Uint8Array(32).fill(0xff), // >= n
        new Uint8Array(31).fill(1), // short
        new Uint8Array(33).fill(1), // long
        zeroedSpend, // zeroized SecretScalar
        null,
        undefined,
        '0x' + '01'.repeat(32),
        Array.from(numberToBytesBE(1n, 32)),
        12345,
      ];

      for (const badSpend of badSpends) {
        expect(
          errorCode(() =>
            deriveStealthSecret(baseAnn, {
              viewingSecret: baseKeys.viewingSecret,
              spendingSecret: badSpend as SecretScalar,
            }),
          ),
        ).toBe('INVALID_SCALAR');

        // Even when announcement is malformed or null, key validation runs first.
        expect(
          errorCode(() =>
            deriveStealthSecret(null as unknown as PublicAnnouncement, {
              viewingSecret: baseKeys.viewingSecret,
              spendingSecret: badSpend as SecretScalar,
            }),
          ),
        ).toBe('INVALID_SCALAR');
      }

      // Specifically verify CURVE_ORDER + 1n is NEVER reduced mod n (to 1n) even when the announcement pays spendKey = 1n.
      const spendOne = secretScalarFromBytes(numberToBytesBE(1n, 32));
      const oneMeta = encodeMetaAddress({
        spendingPublicKey: parseCompressedPoint(secp256k1.getPublicKey(unsafeRevealSecret(spendOne), true)),
        viewingPublicKey: baseKeys.viewingPublicKey,
      });
      const payForOne = deriveStealthPayment(oneMeta, seededRng('c01-one'));
      const annForOne: PublicAnnouncement = {
        schemeId: 1n,
        stealthAddress: payForOne.stealthAddress,
        ephemeralPublicKey: hex0x(payForOne.ephemeralPublicKey),
        metadata: hex0x(payForOne.metadataPrefix),
      };
      // Sanity: valid 1n succeeds
      expect(
        errorCode(() =>
          deriveStealthSecret(annForOne, { viewingSecret: baseKeys.viewingSecret, spendingSecret: spendOne }),
        ),
      ).toBe('NO_THROW');
      // n + 1 bytes must throw INVALID_SCALAR, never reduce to 1n
      const nPlusOne = numberToBytesBE(CURVE_ORDER + 1n, 32);
      expect(
        errorCode(() =>
          deriveStealthSecret(annForOne, {
            viewingSecret: baseKeys.viewingSecret,
            spendingSecret: nPlusOne as unknown as SecretScalar,
          }),
        ),
      ).toBe('INVALID_SCALAR');
    });

    it('rejects non-object / null keys argument in deriveStealthSecret', () => {
      for (const badKeys of [null, undefined, 'keys', 42]) {
        expect(
          errorCode(() =>
            deriveStealthSecret(baseAnn, badKeys as unknown as Pick<typeof baseKeys, 'viewingSecret' | 'spendingSecret'>),
          ),
        ).toBe('INVALID_SCALAR');
      }
    });

    it('rejects invalid viewingSecret in checkAnnouncement and deriveStealthSecret even for malformed or null announcements', () => {
      const zeroedView = secretScalarFromBytes(numberToBytesBE(7n, 32));
      zeroize(zeroedView);

      const badViews: unknown[] = [
        new Uint8Array(32),
        numberToBytesBE(CURVE_ORDER, 32),
        numberToBytesBE(CURVE_ORDER + 1n, 32),
        new Uint8Array(32).fill(0xff),
        new Uint8Array(31).fill(1),
        new Uint8Array(33).fill(1),
        zeroedView,
        null,
        undefined,
        '0x' + '02'.repeat(32),
        Array.from(numberToBytesBE(2n, 32)),
      ];

      const malformedAnnouncements: unknown[] = [
        baseAnn,
        null,
        undefined,
        'not-an-object',
        { ...baseAnn, schemeId: 9n },
        { ...baseAnn, ephemeralPublicKey: '0x04' },
        { ...baseAnn, ephemeralPublicKey: '0x' + '02'.repeat(500) },
      ];

      for (const badView of badViews) {
        for (const ann of malformedAnnouncements) {
          expect(
            errorCode(() =>
              checkAnnouncement(ann as PublicAnnouncement, badView as SecretScalar, baseKeys.spendingPublicKey),
            ),
          ).toBe('INVALID_SCALAR');

          expect(
            errorCode(() =>
              deriveStealthSecret(ann as PublicAnnouncement, {
                viewingSecret: badView as SecretScalar,
                spendingSecret: baseKeys.spendingSecret,
              }),
            ),
          ).toBe('INVALID_SCALAR');
        }
      }
    });
  });

  describe('strict runtime type and bounds guards', () => {
    it('rejects non-object / null announcements and oversized or non-string ephemeralPublicKey', () => {
      const badAnns: unknown[] = [null, undefined, 'ann', 42, true];
      for (const badAnn of badAnns) {
        expect(checkAnnouncement(badAnn as PublicAnnouncement, baseKeys.viewingSecret, baseKeys.spendingPublicKey)).toEqual({
          matches: false,
        });
        expect(errorCode(() => deriveStealthSecret(badAnn as PublicAnnouncement, baseKeys))).toBe(
          'INVALID_ANNOUNCEMENT',
        );
      }

      const oversized = `0x${'02'.repeat(5000)}`;
      for (const badEph of [oversized, '0x02', `0x${'02'.repeat(34)}`, null, undefined, 123, new Uint8Array(33)]) {
        const ann = { ...baseAnn, ephemeralPublicKey: badEph as string };
        expect(checkAnnouncement(ann, baseKeys.viewingSecret, baseKeys.spendingPublicKey)).toEqual({ matches: false });
        expect(errorCode(() => deriveStealthSecret(ann, baseKeys))).toBe(typeof badEph === 'string' ? 'INVALID_POINT' : 'INVALID_ANNOUNCEMENT');
      }

      // A 68-char hex string that is invalid as a compressed point still fails with INVALID_POINT in deriveStealthSecret
      const bad68 = `0x${'00'.repeat(33)}`;
      expect(bad68.length).toBe(68);
      expect(errorCode(() => deriveStealthSecret({ ...baseAnn, ephemeralPublicKey: bad68 }, baseKeys))).toBe(
        'INVALID_POINT',
      );
      expect(
        checkAnnouncement({ ...baseAnn, ephemeralPublicKey: bad68 }, baseKeys.viewingSecret, baseKeys.spendingPublicKey),
      ).toEqual({ matches: false });
    });

    it('rejects non-Uint8Array in parseCompressedPoint, isScalarBytes, secretScalarFromBytes, unsafeRevealSecret, tagByte, and parseMetadata', () => {
      const nonBytes: unknown[] = [null, undefined, '0x02', 42, Array.from(baseKeys.spendingPublicKey), { length: 33, 0: 2 }];
      for (const bad of nonBytes) {
        expect(errorCode(() => parseCompressedPoint(bad as Uint8Array))).toBe('INVALID_POINT');
        expect(isScalarBytes(bad as Uint8Array)).toBe(false);
        expect(errorCode(() => secretScalarFromBytes(bad as Uint8Array))).toBe('INVALID_SCALAR');
        expect(errorCode(() => unsafeRevealSecret(bad as SecretScalar))).toBe('INVALID_SCALAR');
      }

      // Zeroized scalar is rejected by unsafeRevealSecret
      const temp = secretScalarFromBytes(numberToBytesBE(9n, 32));
      zeroize(temp);
      expect(errorCode(() => unsafeRevealSecret(temp))).toBe('INVALID_SCALAR');

      // tagByte guards (via buildErc20Metadata and buildNativeMetadata)
      const badTags: unknown[] = [null, undefined, '0x01', [1], { length: 1, 0: 1 }, Number.NaN, Number.POSITIVE_INFINITY];
      for (const badTag of badTags) {
        expect(errorCode(() => buildErc20Metadata(badTag as Uint8Array, USDC, 1n))).toBe('INVALID_VIEW_TAG');
        expect(errorCode(() => buildNativeMetadata(badTag as Uint8Array, 1n))).toBe('INVALID_VIEW_TAG');
      }

      // parseMetadata guards
      for (const badMeta of [null, undefined, 123, new Array(57).fill(0), { length: 57 }]) {
        expect(errorCode(() => parseMetadata(badMeta as Uint8Array))).toBe('INVALID_METADATA');
      }
    });

    it('rejects non-string in decodeMetaAddress (including object with toString)', () => {
      const coercive = { toString: () => baseMeta };
      for (const badMeta of [null, undefined, 123, new Uint8Array(66), coercive]) {
        expect(errorCode(() => decodeMetaAddress(badMeta as string))).toBe('INVALID_META_ADDRESS');
      }
    });

    it('randomScalar converts throwing getRandomValues into RNG_FAILURE and still zeroizes buf', () => {
      let capturedBuf: Uint8Array | undefined;
      const throwingRng: RandomSource = {
        getRandomValues<T extends ArrayBufferView | null>(arr: T): T {
          if (arr !== null) {
            const view = new Uint8Array(arr.buffer, arr.byteOffset, arr.byteLength);
            view.fill(0x5a);
            capturedBuf = view;
          }
          throw new Error('CSPRNG exploded');
        },
      };
      expect(errorCode(() => randomScalar(throwingRng))).toBe('RNG_FAILURE');
      expect(capturedBuf).toBeDefined();
      expect(allZero(capturedBuf!)).toBe(true);
    });
  });

  describe('ephemeral & intermediate zeroization on all paths', () => {
    it('deriveStealthPayment zeroizes r, shared, digest, and rng buf on success', () => {
      resetHooks();
      let rngBuf: Uint8Array | undefined;
      const scalar = numberToBytesBE(11111n, 32);
      const rng: RandomSource = {
        getRandomValues<T extends ArrayBufferView | null>(arr: T): T {
          if (arr !== null) {
            const view = new Uint8Array(arr.buffer, arr.byteOffset, arr.byteLength);
            view.set(scalar);
            rngBuf = view;
          }
          return arr;
        },
      };

      const pay = deriveStealthPayment(baseMeta, rng);
      expect(pay.stealthAddress).toMatch(/^0x[0-9a-fA-F]{40}$/);

      expect(rngBuf).toBeDefined();
      expect(allZero(rngBuf!)).toBe(true);

      expect(hooks.capturedEphemerals).toHaveLength(1);
      const r = hooks.capturedEphemerals[0]!;
      expect(allZero(r)).toBe(true);
      expect(errorCode(() => unsafeRevealSecret(r as SecretScalar))).toBe('INVALID_SCALAR');

      expect(hooks.capturedSharedSecrets).toHaveLength(1);
      expect(allZero(hooks.capturedSharedSecrets[0]!)).toBe(true);

      expect(hooks.capturedSharedDigests).toHaveLength(1);
      expect(allZero(hooks.capturedSharedDigests[0]!)).toBe(true);
    });

    it('deriveStealthPayment zeroizes r, shared, digest, and rng buf on ZERO_HASH, INFINITY_POINT, and throwing RNG', () => {
      // 1) ZERO_HASH
      resetHooks();
      hooks.forcedDigests.push(new Uint8Array(32));
      expect(errorCode(() => deriveStealthPayment(baseMeta, seededRng('c01-zero-hash')))).toBe('ZERO_HASH');
      expect(hooks.capturedEphemerals).toHaveLength(1);
      expect(allZero(hooks.capturedEphemerals[0]!)).toBe(true);
      expect(allZero(hooks.capturedSharedSecrets[0]!)).toBe(true);
      expect(allZero(hooks.capturedSharedDigests[0]!)).toBe(true);

      // 2) INFINITY_POINT
      resetHooks();
      const spendVal = bytesToNumberBE(unsafeRevealSecret(baseKeys.spendingSecret));
      hooks.forcedDigests.push(numberToBytesBE(CURVE_ORDER - spendVal, 32));
      expect(errorCode(() => deriveStealthPayment(baseMeta, seededRng('c01-infinity')))).toBe('INFINITY_POINT');
      expect(hooks.capturedEphemerals).toHaveLength(1);
      expect(allZero(hooks.capturedEphemerals[0]!)).toBe(true);
      expect(allZero(hooks.capturedSharedSecrets[0]!)).toBe(true);
      expect(allZero(hooks.capturedSharedDigests[0]!)).toBe(true);

      // 3) Throwing RNG
      resetHooks();
      let leakedView: Uint8Array | undefined;
      const badRng: RandomSource = {
        getRandomValues<T extends ArrayBufferView | null>(arr: T): T {
          if (arr !== null) {
            const view = new Uint8Array(arr.buffer, arr.byteOffset, arr.byteLength);
            view.fill(0x77);
            leakedView = view;
          }
          throw new Error('rng boom');
        },
      };
      expect(errorCode(() => deriveStealthPayment(baseMeta, badRng))).toBe('RNG_FAILURE');
      expect(leakedView).toBeDefined();
      expect(allZero(leakedView!)).toBe(true);
    });

    it('generateKeySet zeroizes already-allocated secrets on 2nd RNG throw, 2nd RNG_FAILURE, KEY_REUSE, and publicKeyOf throw', () => {
      // 1) 2nd randomScalar throws inside rng.getRandomValues
      resetHooks();
      let calls = 0;
      let secondBuf: Uint8Array | undefined;
      const secondThrowsRng: RandomSource = {
        getRandomValues<T extends ArrayBufferView | null>(arr: T): T {
          if (arr === null) return arr;
          calls += 1;
          const view = new Uint8Array(arr.buffer, arr.byteOffset, arr.byteLength);
          if (calls === 1) {
            view.set(numberToBytesBE(123n, 32));
            return arr;
          }
          view.fill(0x33);
          secondBuf = view;
          throw new Error('2nd draw failed');
        },
      };
      expect(errorCode(() => generateKeySet(secondThrowsRng))).toBe('RNG_FAILURE');
      expect(hooks.capturedRandomScalars).toHaveLength(1);
      expect(allZero(hooks.capturedRandomScalars[0]!)).toBe(true);
      expect(errorCode(() => unsafeRevealSecret(hooks.capturedRandomScalars[0] as SecretScalar))).toBe('INVALID_SCALAR');
      expect(allZero(secondBuf!)).toBe(true);

      // 2) 2nd randomScalar fails RNG_FAILURE (stuck 0xff after 1 valid draw)
      resetHooks();
      expect(errorCode(() => generateKeySet(scriptedRng([numberToBytesBE(456n, 32), new Uint8Array(32).fill(0xff)])))).toBe(
        'RNG_FAILURE',
      );
      expect(hooks.capturedRandomScalars).toHaveLength(1);
      expect(allZero(hooks.capturedRandomScalars[0]!)).toBe(true);

      // 3) KEY_REUSE
      resetHooks();
      expect(errorCode(() => generateKeySet(constantRng(0x11)))).toBe('KEY_REUSE');
      expect(hooks.capturedRandomScalars).toHaveLength(2);
      expect(allZero(hooks.capturedRandomScalars[0]!)).toBe(true);
      expect(allZero(hooks.capturedRandomScalars[1]!)).toBe(true);

      // 4) publicKeyOf throws on 1st call
      resetHooks();
      hooks.throwOnGetPublicKey = true;
      hooks.throwOnGetPublicKeyCallsLeft = 1;
      expect(() => generateKeySet(seededRng('c01-pubkey-throw-1'))).toThrow('forced getPublicKey failure');
      expect(hooks.capturedRandomScalars).toHaveLength(2);
      expect(allZero(hooks.capturedRandomScalars[0]!)).toBe(true);
      expect(allZero(hooks.capturedRandomScalars[1]!)).toBe(true);

      // 5) publicKeyOf throws on 2nd call
      resetHooks();
      hooks.throwOnGetPublicKey = true;
      hooks.throwOnGetPublicKeyCallsLeft = 2;
      expect(() => generateKeySet(seededRng('c01-pubkey-throw-2'))).toThrow('forced getPublicKey failure');
      expect(hooks.capturedRandomScalars).toHaveLength(2);
      expect(allZero(hooks.capturedRandomScalars[0]!)).toBe(true);
      expect(allZero(hooks.capturedRandomScalars[1]!)).toBe(true);
    });

    it('deriveStealthSecret zeroizes intermediate buffers on success and on VIEW_TAG_MISMATCH, ZERO_STEALTH_KEY, ADDRESS_MISMATCH, and bytesToNumberBE throw', () => {
      // 1) Success
      resetHooks();
      const derived = deriveStealthSecret(baseAnn, baseKeys);
      expect(allZero(hooks.capturedSharedSecrets[0]!)).toBe(true);
      expect(allZero(hooks.capturedSharedDigests[0]!)).toBe(true);
      expect(hooks.capturedRevealedSpend).toHaveLength(2);
      expect(hooks.capturedRevealedSpend.every(allZero)).toBe(true);
      expect(allZero(hooks.capturedKeyBytes[0]!)).toBe(true);
      zeroize(derived);

      // 2) VIEW_TAG_MISMATCH
      resetHooks();
      const badTag = ((basePay.viewTag[0] as number) ^ 1).toString(16).padStart(2, '0');
      expect(errorCode(() => deriveStealthSecret({ ...baseAnn, metadata: `0x${badTag}` }, baseKeys))).toBe(
        'VIEW_TAG_MISMATCH',
      );
      expect(hooks.capturedSharedSecrets).toHaveLength(1);
      expect(allZero(hooks.capturedSharedSecrets[0]!)).toBe(true);
      expect(allZero(hooks.capturedSharedDigests[0]!)).toBe(true);

      // 3) ZERO_STEALTH_KEY
      resetHooks();
      const spendVal = bytesToNumberBE(unsafeRevealSecret(baseKeys.spendingSecret));
      hooks.capturedRevealedSpend.length = 0;
      const zeroKeyH = CURVE_ORDER - spendVal;
      const zeroDigest = numberToBytesBE(zeroKeyH, 32);
      hooks.forcedDigests.push(zeroDigest);
      expect(
        errorCode(() =>
          deriveStealthSecret(
            { ...baseAnn, metadata: `0x${(zeroDigest[0] as number).toString(16).padStart(2, '0')}` },
            baseKeys,
          ),
        ),
      ).toBe('ZERO_STEALTH_KEY');
      expect(allZero(hooks.capturedSharedSecrets[0]!)).toBe(true);
      expect(allZero(hooks.capturedSharedDigests[0]!)).toBe(true);
      expect(hooks.capturedRevealedSpend).toHaveLength(2);
      expect(hooks.capturedRevealedSpend.every(allZero)).toBe(true);

      // 4) ADDRESS_MISMATCH
      resetHooks();
      const otherPay = deriveStealthPayment(baseMeta, seededRng('c01-addr-mismatch'));
      expect(errorCode(() => deriveStealthSecret({ ...baseAnn, stealthAddress: otherPay.stealthAddress }, baseKeys))).toBe(
        'ADDRESS_MISMATCH',
      );
      expect(allZero(hooks.capturedSharedSecrets[0]!)).toBe(true);
      expect(allZero(hooks.capturedSharedDigests[0]!)).toBe(true);
      expect(hooks.capturedRevealedSpend).toHaveLength(2);
      expect(hooks.capturedRevealedSpend.every(allZero)).toBe(true);
      expect(allZero(hooks.capturedKeyBytes[0]!)).toBe(true);

      // 5) bytesToNumberBE throws while processing spendBytes
      resetHooks();
      hooks.throwOnBytesToNumberSpend = true;
      expect(() => deriveStealthSecret(baseAnn, baseKeys)).toThrow('forced bytesToNumberBE spend failure');
      expect(allZero(hooks.capturedSharedSecrets[0]!)).toBe(true);
      expect(allZero(hooks.capturedSharedDigests[0]!)).toBe(true);
      expect(hooks.capturedRevealedSpend).toHaveLength(2);
      expect(hooks.capturedRevealedSpend.every(allZero)).toBe(true);
    });

    it('sharedHash zeroizes shared (and digest if allocated) when keccak_256 or bytesToNumberBE throws', () => {
      // 1) keccak_256 throws before digest is allocated (via deriveStealthPayment)
      resetHooks();
      hooks.throwOnKeccak = true;
      expect(() => deriveStealthPayment(baseMeta, seededRng('c01-keccak-throw'))).toThrow('forced keccak_256 failure');
      expect(hooks.capturedEphemerals).toHaveLength(1);
      expect(allZero(hooks.capturedEphemerals[0]!)).toBe(true);
      expect(hooks.capturedSharedSecrets).toHaveLength(1);
      expect(allZero(hooks.capturedSharedSecrets[0]!)).toBe(true);
      expect(hooks.capturedSharedDigests).toHaveLength(0);

      // 2) keccak_256 throws inside checkAnnouncement / deriveStealthSecret
      resetHooks();
      hooks.throwOnKeccak = true;
      expect(() => checkAnnouncement(baseAnn, baseKeys.viewingSecret, baseKeys.spendingPublicKey)).toThrow(
        'forced keccak_256 failure',
      );
      expect(allZero(hooks.capturedSharedSecrets[0]!)).toBe(true);

      resetHooks();
      hooks.throwOnKeccak = true;
      expect(() => deriveStealthSecret(baseAnn, baseKeys)).toThrow('forced keccak_256 failure');
      expect(allZero(hooks.capturedSharedSecrets[0]!)).toBe(true);

      // 3) bytesToNumberBE throws after digest is allocated
      resetHooks();
      hooks.throwOnBytesToNumberDigest = true;
      expect(() => deriveStealthPayment(baseMeta, seededRng('c01-b2n-throw'))).toThrow(
        'forced bytesToNumberBE digest failure',
      );
      expect(allZero(hooks.capturedEphemerals[0]!)).toBe(true);
      expect(allZero(hooks.capturedSharedSecrets[0]!)).toBe(true);
      expect(hooks.capturedSharedDigests).toHaveLength(1);
      expect(allZero(hooks.capturedSharedDigests[0]!)).toBe(true);
    });
  });

  describe('freshness, determinism, cross-implementation agreement & non-aliasing', () => {
    it('32 independent deriveStealthPayment(meta) calls with real CSPRNG yield 32 distinct addresses and ephemeral keys', () => {
      const freshKeys = generateKeySet();
      const freshMeta = encodeMetaAddress(freshKeys);
      const addresses = new Set<string>();
      const ephemerals = new Set<string>();

      for (let i = 0; i < 32; i++) {
        const pay = deriveStealthPayment(freshMeta);
        addresses.add(pay.stealthAddress);
        ephemerals.add(bytesToHex(pay.ephemeralPublicKey));

        const ann: PublicAnnouncement = {
          schemeId: 1n,
          stealthAddress: pay.stealthAddress,
          ephemeralPublicKey: hex0x(pay.ephemeralPublicKey),
          metadata: hex0x(pay.metadataPrefix),
        };
        expect(checkAnnouncement(ann, freshKeys.viewingSecret, freshKeys.spendingPublicKey)).toEqual({
          matches: true,
          stealthAddress: pay.stealthAddress,
        });
        const sk = deriveStealthSecret(ann, freshKeys);
        const derivedAddr = publicKeyToAddress(hex0x(secp256k1.getPublicKey(unsafeRevealSecret(sk), false)));
        expect(derivedAddr).toBe(pay.stealthAddress);
        zeroize(sk);
      }

      expect(addresses.size).toBe(32);
      expect(ephemerals.size).toBe(32);
      zeroize(freshKeys.spendingSecret, freshKeys.viewingSecret);
    });

    it('deterministic scriptedRng agrees with pure-bigint reference and @scopelift/stealth-address-sdk', () => {
      const spendBytes = numberToBytesBE(0x11223344556677889900aabbccddeeff00112233445566778899aabbccddeeffn, 32);
      const viewBytes = numberToBytesBE(0x0102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f20n, 32);
      const ephBytes = numberToBytesBE(0xdeadbeefcafebabe1234567890abcdefdeadbeefcafebabe1234567890abcdefn, 32);

      const keys = generateKeySet(scriptedRng([spendBytes, viewBytes]));
      const meta = encodeMetaAddress(keys);

      const payA = deriveStealthPayment(meta, scriptedRng([ephBytes]));
      const payB = deriveStealthPayment(meta, scriptedRng([ephBytes]));
      expect(payA.stealthAddress).toBe(payB.stealthAddress);
      expect(payA.ephemeralPublicKey).toEqual(payB.ephemeralPublicKey);
      expect(payA.viewTag).toEqual(payB.viewTag);
      expect(payA.metadataPrefix).toEqual(payB.metadataPrefix);

      // Pure-bigint reference check
      const spendBig = bytesToNumberBE(spendBytes);
      const viewBig = bytesToNumberBE(viewBytes);
      const ephBig = bytesToNumberBE(ephBytes);
      const ref = refScheme1(mul(spendBig, G), mul(viewBig, G), ephBig);
      expect(payA.stealthAddress).toBe(eip55(ref.address));
      expect(bytesToHex(payA.ephemeralPublicKey)).toBe(bytesToHex(ref.R));
      expect(payA.viewTag[0]).toBe(ref.tag);
      expect(bytesToHex(compress(mul(spendBig, G)))).toBe(bytesToHex(keys.spendingPublicKey));

      // @scopelift/stealth-address-sdk check
      const sdk = generateStealthAddress({
        stealthMetaAddressURI: meta,
        schemeId: VALID_SCHEME_ID.SCHEME_ID_1,
        ephemeralPrivateKey: ephBytes,
      });
      expect(payA.stealthAddress).toBe(sdk.stealthAddress);
      expect(hex0x(payA.ephemeralPublicKey)).toBe(sdk.ephemeralPublicKey);
      expect(hex0x(payA.viewTag)).toBe(sdk.viewTag);
      expect(
        checkStealthAddress({
          ephemeralPublicKey: sdk.ephemeralPublicKey,
          schemeId: VALID_SCHEME_ID.SCHEME_ID_1,
          spendingPublicKey: hex0x(keys.spendingPublicKey),
          userStealthAddress: sdk.stealthAddress,
          viewingPrivateKey: hex0x(viewBytes),
          viewTag: sdk.viewTag,
        }),
      ).toBe(true);

      const ann: PublicAnnouncement = {
        schemeId: 1n,
        stealthAddress: payA.stealthAddress,
        ephemeralPublicKey: hex0x(payA.ephemeralPublicKey),
        metadata: hex0x(buildErc20Metadata(payA.viewTag, USDC, 1_000_000n)),
      };
      expect(checkAnnouncement(ann, keys.viewingSecret, keys.spendingPublicKey)).toEqual({
        matches: true,
        stealthAddress: payA.stealthAddress,
      });
      const stealthSecret = deriveStealthSecret(ann, keys);
      const sdkStealthKey = computeStealthKey({
        ephemeralPublicKey: sdk.ephemeralPublicKey,
        schemeId: VALID_SCHEME_ID.SCHEME_ID_1,
        spendingPrivateKey: hex0x(spendBytes),
        viewingPrivateKey: hex0x(viewBytes),
      });
      expect(hex0x(unsafeRevealSecret(stealthSecret))).toBe(sdkStealthKey);
      zeroize(stealthSecret, keys.spendingSecret, keys.viewingSecret);
    });

    it('non-aliasing isolation: mutating outputs or input buffers causes no cross-mutation', () => {
      const ephBytes = numberToBytesBE(424242n, 32);
      const pay = deriveStealthPayment(baseMeta, scriptedRng([Uint8Array.from(ephBytes)]));
      const origTag = pay.viewTag[0]!;
      const origEphHex = bytesToHex(pay.ephemeralPublicKey);

      expect(pay.viewTag).not.toBe(pay.metadataPrefix);
      pay.viewTag[0] = origTag ^ 0xff;
      expect(pay.metadataPrefix[0]).toBe(origTag);
      pay.metadataPrefix[0] = origTag ^ 0x55;
      expect(pay.viewTag[0]).toBe(origTag ^ 0xff);

      pay.ephemeralPublicKey.fill(0);
      const pay2 = deriveStealthPayment(baseMeta, scriptedRng([ephBytes]));
      expect(bytesToHex(pay2.ephemeralPublicKey)).toBe(origEphHex);
      expect(pay2.viewTag[0]).toBe(origTag);
      expect(pay2.metadataPrefix[0]).toBe(origTag);

      // Input scalar buffer isolation
      const rawScalar = numberToBytesBE(98765n, 32);
      const scalar = secretScalarFromBytes(rawScalar);
      rawScalar.fill(0);
      const revealed = unsafeRevealSecret(scalar);
      expect(bytesToNumberBE(revealed)).toBe(98765n);
      revealed.fill(0);
      expect(bytesToNumberBE(unsafeRevealSecret(scalar))).toBe(98765n);
      zeroize(scalar);

      // Input point buffer isolation
      const rawPoint = Uint8Array.from(baseKeys.spendingPublicKey);
      const parsedPoint = parseCompressedPoint(rawPoint);
      rawPoint.fill(0);
      expect(bytesToHex(parsedPoint)).toBe(bytesToHex(baseKeys.spendingPublicKey));

      // Metadata viewTag buffer isolation
      const tagBuf = Uint8Array.of(0xab);
      const ercMeta = buildErc20Metadata(tagBuf, USDC, 50n);
      tagBuf[0] = 0xcd;
      expect(ercMeta[0]).toBe(0xab);
      expect(bytesToHex(hexToBytes(bytesToHex(ercMeta)))).toBe(bytesToHex(ercMeta));
    });
  });
});
