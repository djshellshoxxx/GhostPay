import fc from 'fast-check';
import { secp256k1 } from '@noble/curves/secp256k1.js';
import { numberToBytesBE } from '@noble/curves/utils.js';
import { bytesToHex } from '@noble/hashes/utils.js';
import { describe, expect, it } from 'vitest';
import { getAddress, publicKeyToAddress } from 'viem/utils';
import {
  CURVE_ORDER,
  GhostPayCryptoError,
  checkAnnouncement,
  decodeMetaAddress,
  deriveStealthPayment,
  deriveStealthSecret,
  encodeMetaAddress,
  generateKeySet,
  parseCompressedPoint,
  secretScalarFromBytes,
  unsafeRevealSecret,
  zeroize,
  type PublicAnnouncement,
  type SecretScalar,
  type StealthKeySet,
} from './index.js';
import { scriptedRng, seededRng } from './rng.testutil.js';

const RUNS = Math.max(100, Number(process.env['GHOSTPAY_C01_FUZZ_RUNS'] ?? 200) || 200);
const TEST_TIMEOUT_MS = RUNS > 500 ? 600_000 : 60_000;
const hex0x = (bytes: Uint8Array): `0x${string}` => `0x${bytesToHex(bytes)}`;
const arbScalar = fc.bigInt({ min: 1n, max: CURVE_ORDER - 1n });
const arbOffset = fc.bigInt({ min: 1n, max: CURVE_ORDER - 2n });

function distinctScalar(base: bigint, offset: bigint): bigint {
  return ((base - 1n + offset) % (CURVE_ORDER - 1n)) + 1n;
}

function addressFromSecret(secret: SecretScalar): `0x${string}` {
  const raw = unsafeRevealSecret(secret);
  try {
    return publicKeyToAddress(hex0x(secp256k1.getPublicKey(raw, false)));
  } finally {
    zeroize(raw);
  }
}

function catchCryptoError(fn: () => unknown): GhostPayCryptoError | undefined {
  try {
    fn();
    return undefined;
  } catch (err) {
    expect(err).toBeInstanceOf(GhostPayCryptoError);
    return err as GhostPayCryptoError;
  }
}

function flipOneHexAlphaCase(addr: string): string | undefined {
  for (let i = 2; i < addr.length; i += 1) {
    const ch = addr[i];
    if (ch !== undefined && /[a-fA-F]/.test(ch)) {
      const toggled = ch === ch.toLowerCase() ? ch.toUpperCase() : ch.toLowerCase();
      return `${addr.slice(0, i)}${toggled}${addr.slice(i + 1)}`;
    }
  }
  return undefined;
}

const KEY_POOL: readonly { readonly keys: StealthKeySet; readonly meta: string }[] = Array.from(
  { length: 24 },
  (_, idx) => {
    const keys = generateKeySet(seededRng(`c01-fuzz-pool-${String(idx)}`));
    return { keys, meta: encodeMetaAddress(keys) };
  },
);

describe('stealth.c01 property fuzz tests', () => {
  it(
    '(P1) scheme-1 round-trip derives distinct addresses and recovers spending secrets matching EIP-55 stealthAddress',
    () => {
      fc.assert(
        fc.property(
          fc.integer({ min: 0, max: KEY_POOL.length - 1 }),
          arbScalar,
          arbOffset,
          fc.uint8Array({ minLength: 0, maxLength: 56 }),
          fc.boolean(),
          (poolIdx, eph1Int, eph2Off, extraMeta, checkSecond) => {
            const entry = KEY_POOL[poolIdx]!;
            const { keys, meta } = entry;
            const eph2Int = distinctScalar(eph1Int, eph2Off);

            const decoded = decodeMetaAddress(meta);
            expect(encodeMetaAddress(decoded)).toBe(meta);

            const pay1 = deriveStealthPayment(meta, scriptedRng([numberToBytesBE(eph1Int, 32)]));
            const pay2 = deriveStealthPayment(meta, scriptedRng([numberToBytesBE(eph2Int, 32)]));

            expect(pay1.stealthAddress).not.toBe(pay2.stealthAddress);
            expect(bytesToHex(pay1.ephemeralPublicKey)).not.toBe(bytesToHex(pay2.ephemeralPublicKey));
            expect(getAddress(pay1.stealthAddress)).toBe(pay1.stealthAddress);
            expect(getAddress(pay2.stealthAddress)).toBe(pay2.stealthAddress);

            const targetPay = checkSecond ? pay2 : pay1;
            const md = new Uint8Array(1 + extraMeta.length);
            md[0] = targetPay.viewTag[0] ?? 0;
            md.set(extraMeta, 1);
            const ann: PublicAnnouncement = {
              schemeId: 1n,
              stealthAddress: targetPay.stealthAddress,
              ephemeralPublicKey: hex0x(targetPay.ephemeralPublicKey),
              metadata: hex0x(md),
            };
            expect(checkAnnouncement(ann, keys.viewingSecret, keys.spendingPublicKey)).toEqual({
              matches: true,
              stealthAddress: targetPay.stealthAddress,
            });
            const secret = deriveStealthSecret(ann, keys);
            try {
              expect(addressFromSecret(secret)).toBe(targetPay.stealthAddress);
            } finally {
              zeroize(secret);
            }
          },
        ),
        { numRuns: RUNS, seed: 0xc010001 },
      );
    },
    TEST_TIMEOUT_MS,
  );

  it(
    '(P2) malformed, uncompressed, infinity, truncated, and out-of-range ephemeral keys & scalars fail closed cleanly',
    () => {
      const { keys: baseKeys, meta: baseMeta } = KEY_POOL[0]!;
      const basePay = deriveStealthPayment(baseMeta, scriptedRng([numberToBytesBE(0xdeadbeefn, 32)]));
      const baseAnn: PublicAnnouncement = {
        schemeId: 1n,
        stealthAddress: basePay.stealthAddress,
        ephemeralPublicKey: hex0x(basePay.ephemeralPublicKey),
        metadata: hex0x(basePay.metadataPrefix),
      };

      const arbPointShape = fc.oneof(
        // Uncompressed 65-byte SEC1 key (0x04...)
        arbScalar.map((s) => secp256k1.getPublicKey(numberToBytesBE(s, 32), false)),
        // Point at infinity / all-zero 33 bytes
        fc.constant(new Uint8Array(33)),
        // Truncated (<33 bytes)
        fc.uint8Array({ minLength: 0, maxLength: 32 }),
        // Oversized (>33 bytes)
        fc.uint8Array({ minLength: 34, maxLength: 68 }),
        // Invalid prefix on 33-byte array (not 0x02 or 0x03)
        fc.tuple(
          fc.integer({ min: 0, max: 255 }).filter((b) => b !== 0x02 && b !== 0x03),
          fc.uint8Array({ minLength: 32, maxLength: 32 }),
        ).map(([prefix, body]) => {
          const out = new Uint8Array(33);
          out[0] = prefix;
          out.set(body, 1);
          return out;
        }),
        // Off-curve x with 0x02/0x03 prefix
        fc.tuple(fc.constantFrom(0x02, 0x03), fc.uint8Array({ minLength: 32, maxLength: 32 }))
          .map(([prefix, body]) => {
            const out = new Uint8Array(33);
            out[0] = prefix;
            out.set(body, 1);
            return out;
          })
          .filter((bytes) => {
            try {
              secp256k1.Point.fromBytes(bytes);
              return false;
            } catch {
              return true;
            }
          }),
      );

      const maxU256 = (1n << 256n) - 1n;
      const arbBadScalar = fc.oneof(
        fc.constant(new Uint8Array(32)),
        fc.constant(numberToBytesBE(CURVE_ORDER, 32)),
        fc.bigInt({ min: CURVE_ORDER, max: maxU256 }).map((v) => numberToBytesBE(v, 32)),
        fc.uint8Array({ minLength: 0, maxLength: 31 }),
        fc.uint8Array({ minLength: 33, maxLength: 40 }),
      );

      fc.assert(
        fc.property(
          arbPointShape,
          arbBadScalar,
          fc.constantFrom(0n, 2n, 99n),
          (badPoint, badScalar, badScheme) => {
            const pointErr = catchCryptoError(() => parseCompressedPoint(badPoint));
            expect(pointErr?.code).toBe('INVALID_POINT');

            const badEphHex = hex0x(badPoint);
            const badAnn: PublicAnnouncement = { ...baseAnn, ephemeralPublicKey: badEphHex };
            expect(checkAnnouncement(badAnn, baseKeys.viewingSecret, baseKeys.spendingPublicKey)).toEqual({
              matches: false,
            });
            const secErr = catchCryptoError(() => deriveStealthSecret(badAnn, baseKeys));
            expect(secErr).toBeDefined();
            expect(['INVALID_ANNOUNCEMENT', 'INVALID_POINT']).toContain(secErr?.code);
            const badHex = bytesToHex(badPoint);
            if (badHex.length >= 16) expect(secErr?.message).not.toContain(badHex.slice(0, 16));

            const badSchemeAnn: PublicAnnouncement = { ...baseAnn, schemeId: badScheme };
            expect(checkAnnouncement(badSchemeAnn, baseKeys.viewingSecret, baseKeys.spendingPublicKey)).toEqual({
              matches: false,
            });
            expect(catchCryptoError(() => deriveStealthSecret(badSchemeAnn, baseKeys))?.code).toBe(
              'INVALID_ANNOUNCEMENT',
            );

            const emptyMetaAnn: PublicAnnouncement = { ...baseAnn, metadata: '0x' };
            expect(checkAnnouncement(emptyMetaAnn, baseKeys.viewingSecret, baseKeys.spendingPublicKey)).toEqual({
              matches: false,
            });
            expect(catchCryptoError(() => deriveStealthSecret(emptyMetaAnn, baseKeys))?.code).toBe(
              'INVALID_ANNOUNCEMENT',
            );

            const badCasedAddr = flipOneHexAlphaCase(baseAnn.stealthAddress);
            if (badCasedAddr !== undefined) {
              const badAddrAnn: PublicAnnouncement = { ...baseAnn, stealthAddress: badCasedAddr };
              expect(checkAnnouncement(badAddrAnn, baseKeys.viewingSecret, baseKeys.spendingPublicKey)).toEqual({
                matches: false,
              });
              expect(catchCryptoError(() => deriveStealthSecret(badAddrAnn, baseKeys))?.code).toBe(
                'INVALID_ANNOUNCEMENT',
              );
            }

            const scalarErr = catchCryptoError(() => secretScalarFromBytes(badScalar));
            expect(scalarErr?.code).toBe('INVALID_SCALAR');
            expect(
              catchCryptoError(() =>
                checkAnnouncement(baseAnn, badScalar as unknown as SecretScalar, baseKeys.spendingPublicKey),
              )?.code,
            ).toBe('INVALID_SCALAR');
            expect(
              catchCryptoError(() =>
                deriveStealthSecret(baseAnn, {
                  viewingSecret: baseKeys.viewingSecret,
                  spendingSecret: badScalar as unknown as SecretScalar,
                }),
              )?.code,
            ).toBe('INVALID_SCALAR');

            const badMeta = `st:eth:0x${bytesToHex(baseKeys.spendingPublicKey)}${bytesToHex(badPoint)}`;
            const metaErr = catchCryptoError(() => decodeMetaAddress(badMeta));
            expect(metaErr).toBeDefined();
            expect(['INVALID_META_ADDRESS', 'INVALID_POINT']).toContain(metaErr?.code);
            expect(metaErr?.message).not.toContain(badMeta);
          },
        ),
        { numRuns: RUNS, seed: 0xc010002 },
      );
    },
    TEST_TIMEOUT_MS,
  );

  it(
    '(P3) mutated view tag fails normal scan while wrong recipient keypair never matches even with ignoreViewTag: true',
    () => {
      fc.assert(
        fc.property(
          fc.integer({ min: 0, max: KEY_POOL.length - 1 }),
          fc.integer({ min: 1, max: KEY_POOL.length - 1 }),
          arbScalar,
          fc.integer({ min: 1, max: 255 }),
          fc.uint8Array({ minLength: 0, maxLength: 32 }),
          fc.boolean(),
          fc.boolean(),
          (idxA, offsetB, ephInt, delta, trailing, explicitFalse, checkMutatedOnWrong) => {
            const idxB = (idxA + offsetB) % KEY_POOL.length;
            const { keys: keysA, meta: metaA } = KEY_POOL[idxA]!;
            const { keys: keysB } = KEY_POOL[idxB]!;

            const pay = deriveStealthPayment(metaA, scriptedRng([numberToBytesBE(ephInt, 32)]));
            const goodTag = pay.viewTag[0] ?? 0;
            const badTag = (goodTag + delta) & 0xff;

            const goodMd = new Uint8Array(1 + trailing.length);
            goodMd[0] = goodTag;
            goodMd.set(trailing, 1);

            const mutatedMd = new Uint8Array(1 + trailing.length);
            mutatedMd[0] = badTag;
            mutatedMd.set(trailing, 1);

            const goodAnn: PublicAnnouncement = {
              schemeId: 1n,
              stealthAddress: pay.stealthAddress,
              ephemeralPublicKey: hex0x(pay.ephemeralPublicKey),
              metadata: hex0x(goodMd),
            };
            const mutatedAnn: PublicAnnouncement = {
              ...goodAnn,
              metadata: hex0x(mutatedMd),
            };

            const normalOpts = explicitFalse ? { ignoreViewTag: false } : undefined;
            expect(checkAnnouncement(mutatedAnn, keysA.viewingSecret, keysA.spendingPublicKey, normalOpts)).toEqual({
              matches: false,
            });
            expect(catchCryptoError(() => deriveStealthSecret(mutatedAnn, keysA, normalOpts))?.code).toBe(
              'VIEW_TAG_MISMATCH',
            );

            // Deep scan recovers the matching payment when the view tag differs.
            expect(
              checkAnnouncement(mutatedAnn, keysA.viewingSecret, keysA.spendingPublicKey, { ignoreViewTag: true }),
            ).toEqual({
              matches: true,
              stealthAddress: pay.stealthAddress,
              tagMatches: false,
            });

            // Wrong recipient keypair never matches even on ignoreViewTag: true.
            const wrongProbeAnn = checkMutatedOnWrong ? mutatedAnn : goodAnn;
            expect(
              checkAnnouncement(wrongProbeAnn, keysB.viewingSecret, keysB.spendingPublicKey, { ignoreViewTag: true }),
            ).toEqual({ matches: false });

            if (explicitFalse) {
              const deepSecret = deriveStealthSecret(mutatedAnn, keysA, { ignoreViewTag: true });
              try {
                expect(addressFromSecret(deepSecret)).toBe(pay.stealthAddress);
              } finally {
                zeroize(deepSecret);
              }
            } else {
              const wrongErr = catchCryptoError(() =>
                deriveStealthSecret(wrongProbeAnn, keysB, { ignoreViewTag: true }),
              );
              expect(wrongErr).toBeDefined();
              expect(['ADDRESS_MISMATCH', 'ZERO_STEALTH_KEY']).toContain(wrongErr?.code);
            }
          },
        ),
        { numRuns: RUNS, seed: 0xc010003 },
      );
    },
    TEST_TIMEOUT_MS,
  );
});
