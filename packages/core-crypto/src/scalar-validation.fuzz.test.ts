import { secp256k1 } from '@noble/curves/secp256k1.js';
import { bytesToNumberBE, numberToBytesBE } from '@noble/curves/utils.js';
import { bytesToHex } from '@noble/hashes/utils.js';
import fc from 'fast-check';
import { getAddress } from 'viem/utils';
import { describe, expect, it } from 'vitest';
import {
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
  isZeroized,
  parseCompressedPoint,
  parseMetadata,
  secretScalarFromBytes,
  unsafeRevealSecret,
  zeroize,
  type CompressedPoint,
  type PublicAnnouncement,
  type SecretScalar,
} from './index.js';
import { seededRng } from './rng.testutil.js';
import { isScalarBytes } from './secret.js';

export const SCALAR_VALIDATION_FUZZ_SEED = 0x47500877;
const MAX_U256 = (1n << 256n) - 1n;
const TOKEN = '0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48';

const keys = generateKeySet(seededRng('fuzz-core-crypto-keys'));
const meta = encodeMetaAddress(keys);
const pay = deriveStealthPayment(meta, seededRng('fuzz-core-crypto-pay'));
const goodMetadata = buildErc20Metadata(pay.viewTag, TOKEN, 123_456n);
const goodAnn: PublicAnnouncement = {
  schemeId: 1n,
  stealthAddress: pay.stealthAddress,
  ephemeralPublicKey: `0x${bytesToHex(pay.ephemeralPublicKey)}`,
  metadata: `0x${bytesToHex(goodMetadata)}`,
};

function fakeU8(props: Record<string, unknown>): unknown {
  const obj: Record<string, unknown> = { ...props };
  Reflect.setPrototypeOf(obj, Uint8Array.prototype);
  return obj;
}

const FAKE_U8_32 = fakeU8({ length: 32 });
const FAKE_U8_1 = fakeU8({ length: 1, 0: 7 });
const FAKE_U8_57 = fakeU8({ length: 57 });

const TYPED_ARRAY_PROTO = Reflect.getPrototypeOf(Uint8Array.prototype) as object;
const TYPED_ARRAY_TAG = (
  Reflect.getOwnPropertyDescriptor(TYPED_ARRAY_PROTO, Symbol.toStringTag) as {
    readonly get: (this: unknown) => string | undefined;
  }
).get;
const TYPED_ARRAY_LENGTH = (
  Reflect.getOwnPropertyDescriptor(TYPED_ARRAY_PROTO, 'length') as {
    readonly get: (this: unknown) => number;
  }
).get;
const TYPED_ARRAY_BUFFER = (
  Reflect.getOwnPropertyDescriptor(TYPED_ARRAY_PROTO, 'buffer') as {
    readonly get: (this: unknown) => ArrayBufferLike;
  }
).get;
const ARRAY_BUFFER_BYTE_LENGTH = (
  Reflect.getOwnPropertyDescriptor(ArrayBuffer.prototype, 'byteLength') as {
    readonly get: (this: unknown) => number;
  }
).get;

function isRealUint8Array(value: unknown): value is Uint8Array {
  if (!ArrayBuffer.isView(value) || TYPED_ARRAY_TAG.call(value) !== 'Uint8Array') return false;
  try {
    ARRAY_BUFFER_BYTE_LENGTH.call(TYPED_ARRAY_BUFFER.call(value));
    return true;
  } catch {
    return false;
  }
}

function isCanonicalScalarOracle(candidate: unknown): candidate is Uint8Array {
  if (!isRealUint8Array(candidate) || TYPED_ARRAY_LENGTH.call(candidate) !== 32) return false;
  const v = bytesToNumberBE(candidate);
  return v >= 1n && v < CURVE_ORDER;
}

function errorCode(fn: () => unknown): string {
  try {
    fn();
    return 'NO_THROW';
  } catch (e) {
    return e instanceof GhostPayCryptoError ? e.code : `NON_CRYPTO:${e instanceof Error ? e.name : typeof e}`;
  }
}

const boundaryScalars = [
  new Uint8Array(32), // 0
  numberToBytesBE(1n, 32), // 1
  numberToBytesBE(2n, 32), // 2
  numberToBytesBE(CURVE_ORDER - 2n, 32), // n - 2
  numberToBytesBE(CURVE_ORDER - 1n, 32), // n - 1
  numberToBytesBE(CURVE_ORDER, 32), // n
  numberToBytesBE(CURVE_ORDER + 1n, 32), // n + 1
  numberToBytesBE(MAX_U256 - 1n, 32), // 2^256 - 2
  numberToBytesBE(MAX_U256, 32), // 2^256 - 1
] as const;

const scalarCandidateArb = fc.oneof(
  { weight: 25, arbitrary: fc.constantFrom<unknown>(...boundaryScalars) },
  {
    weight: 25,
    arbitrary: fc.bigInt({ min: 1n, max: CURVE_ORDER - 1n }).map((n) => numberToBytesBE(n, 32)),
  },
  {
    weight: 15,
    arbitrary: fc.bigInt({ min: CURVE_ORDER, max: MAX_U256 }).map((n) => numberToBytesBE(n, 32)),
  },
  {
    weight: 20,
    arbitrary: fc.uint8Array({ minLength: 0, maxLength: 64 }).filter((b) => b.length !== 32),
  },
  {
    weight: 15,
    arbitrary: fc.constantFrom<unknown>(
      null,
      undefined,
      0,
      1,
      CURVE_ORDER,
      'deadbeef',
      '0x01',
      { length: 32 },
      Array.from({ length: 32 }, () => 1),
      FAKE_U8_32,
      new Uint8ClampedArray(32).fill(1),
      new Int8Array(32).fill(1),
      new Uint16Array(16).fill(1),
      new DataView(new ArrayBuffer(32)),
    ),
  },
);

function bytesEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

function assertOk(cond: boolean, msg: string): void {
  if (!cond) throw new Error(msg);
}

describe('core-crypto reproducible boundary fuzz (13,000 generated cases, fixed seed)', () => {
  it('enforces exact canonical scalar boundaries, non-Uint8Array rejection, and post-zeroization fail-closed semantics (10,000 cases)', () => {
    let cases = 0;
    fc.assert(
      fc.property(scalarCandidateArb, fc.boolean(), (candidate, useFillZero) => {
        const idx = cases++;
        const expectedValid = isCanonicalScalarOracle(candidate);
        assertOk(
          isScalarBytes(candidate as Uint8Array) === expectedValid,
          `isScalarBytes mismatch at case ${idx}`,
        );

        const checkStealthConsumers = idx < 100 || idx % 10 === 0;

        if (expectedValid) {
          const inputCopy = Uint8Array.from(candidate);
          const secret = secretScalarFromBytes(candidate);
          assertOk(!isZeroized(secret), `fresh secret marked zeroized at case ${idx}`);
          assertOk(bytesEqual(unsafeRevealSecret(secret), inputCopy), `reveal mismatch at case ${idx}`);

          // Mutating the caller buffer must not mutate or zeroize the wrapped SecretScalar.
          if (candidate !== inputCopy) {
            const savedFirst = candidate[0]!;
            candidate[0] = savedFirst ^ 0xff;
            assertOk(bytesEqual(unsafeRevealSecret(secret), inputCopy), `caller mutation leaked at case ${idx}`);
            candidate[0] = savedFirst;
          }

          if (useFillZero) secret.fill(0);
          else zeroize(secret);

          assertOk(isZeroized(secret), `zeroized secret not flagged at case ${idx}`);
          assertOk(!isScalarBytes(secret), `zeroized secret still isScalarBytes at case ${idx}`);
          assertOk(
            errorCode(() => unsafeRevealSecret(secret)) === 'INVALID_SCALAR',
            `unsafeRevealSecret did not reject zeroized secret at case ${idx}`,
          );
          if (checkStealthConsumers) {
            assertOk(
              errorCode(() => checkAnnouncement(goodAnn, secret, keys.spendingPublicKey)) === 'INVALID_SCALAR',
              `checkAnnouncement accepted zeroized secret at case ${idx}`,
            );
            assertOk(
              errorCode(() =>
                deriveStealthSecret(goodAnn, { viewingSecret: secret, spendingSecret: keys.spendingSecret }),
              ) === 'INVALID_SCALAR',
              `deriveStealthSecret accepted zeroized viewingSecret at case ${idx}`,
            );
            assertOk(
              errorCode(() =>
                deriveStealthSecret(goodAnn, { viewingSecret: keys.viewingSecret, spendingSecret: secret }),
              ) === 'INVALID_SCALAR',
              `deriveStealthSecret accepted zeroized spendingSecret at case ${idx}`,
            );
          }
        } else {
          assertOk(
            errorCode(() => secretScalarFromBytes(candidate as never)) === 'INVALID_SCALAR',
            `secretScalarFromBytes accepted invalid scalar at case ${idx}`,
          );
          assertOk(
            errorCode(() => unsafeRevealSecret(candidate as never)) === 'INVALID_SCALAR',
            `unsafeRevealSecret accepted invalid scalar at case ${idx}`,
          );
          if (checkStealthConsumers) {
            assertOk(
              errorCode(() => checkAnnouncement(goodAnn, candidate as never, keys.spendingPublicKey)) ===
                'INVALID_SCALAR',
              `checkAnnouncement accepted invalid scalar at case ${idx}`,
            );
            assertOk(
              errorCode(() =>
                deriveStealthSecret(goodAnn, {
                  viewingSecret: candidate as never,
                  spendingSecret: keys.spendingSecret,
                }),
              ) === 'INVALID_SCALAR',
              `deriveStealthSecret accepted invalid viewingSecret at case ${idx}`,
            );
            assertOk(
              errorCode(() =>
                deriveStealthSecret(goodAnn, {
                  viewingSecret: keys.viewingSecret,
                  spendingSecret: candidate as never,
                }),
              ) === 'INVALID_SCALAR',
              `deriveStealthSecret accepted invalid spendingSecret at case ${idx}`,
            );
          }
        }
      }),
      { seed: SCALAR_VALIDATION_FUZZ_SEED, numRuns: 10_000 },
    );
    expect(cases).toBe(10_000);
  });

  it('stealth and metadata boundaries always fail closed with GhostPayCryptoError or structured non-match (2,500 cases)', () => {
    const rawViewTagArb = fc.oneof(
      fc.integer({ min: -5, max: 260 }),
      fc.uint8Array({ minLength: 0, maxLength: 4 }),
      fc.constantFrom<unknown>(null, undefined, Number.NaN, 1.5, '0x01', { length: 1, 0: 7 }, FAKE_U8_1),
    );
    const rawAmountArb = fc.oneof(
      fc.constantFrom<unknown>(0n, 1n, MAX_U256, MAX_U256 + 1n, -1n, null, undefined, '100', 1.5, 100),
      fc.bigInt({ min: 1n, max: MAX_U256 }),
    );
    const rawMetaArb = fc.oneof(
      fc.uint8Array({ minLength: 0, maxLength: 80 }),
      fc.string({ maxLength: 130 }),
      fc.constantFrom<unknown>(null, undefined, 42, { length: 57 }, FAKE_U8_57),
    );
    const rawAnnArb = fc.oneof(
      fc.constantFrom<unknown>(null, undefined, 'bad', 123, [], { ...goodAnn, schemeId: 2n }),
      fc.record({
        schemeId: fc.constantFrom<unknown>(undefined, 1n, 0n, 2n, '1'),
        stealthAddress: fc.constantFrom<unknown>(
          goodAnn.stealthAddress,
          goodAnn.stealthAddress.toUpperCase(),
          '0x0000000000000000000000000000000000000001',
          'bad-address',
          null,
        ),
        ephemeralPublicKey: fc.constantFrom<unknown>(
          goodAnn.ephemeralPublicKey,
          '0x04',
          `0x${'00'.repeat(33)}`,
          'not-hex',
          null,
        ),
        metadata: fc.constantFrom<unknown>(goodAnn.metadata, '0x', '0xzz', 'ab', null),
      }),
    );

    let cases = 0;
    fc.assert(
      fc.property(
        rawViewTagArb,
        rawAmountArb,
        rawMetaArb,
        rawAnnArb,
        fc.constantFrom<unknown>(undefined, null, {}, { ignoreViewTag: false }),
        (tag, amount, metadataInput, annInput, opts) => {
          cases++;
          const tagValid =
            (typeof tag === 'number' && Number.isInteger(tag) && tag >= 0 && tag <= 255) ||
            (isRealUint8Array(tag) && tag.length === 1);
          const amountValid = typeof amount === 'bigint' && amount >= 1n && amount <= MAX_U256;

          const nativeCode = errorCode(() => buildNativeMetadata(tag as never, amount as never));
          if (tagValid && amountValid) {
            expect(nativeCode).toBe('NO_THROW');
            const built = buildNativeMetadata(tag, amount);
            const parsed = parseMetadata(built);
            expect(parsed.kind).toBe('native');
            expect(parsed.netAmount).toBe(amount);
          } else {
            expect(nativeCode).toBe(!tagValid ? 'INVALID_VIEW_TAG' : 'INVALID_AMOUNT');
          }

          const erc20Code = errorCode(() => buildErc20Metadata(tag as never, TOKEN, amount as never));
          if (tagValid && amountValid) expect(erc20Code).toBe('NO_THROW');
          else expect(erc20Code).toBe(!tagValid ? 'INVALID_VIEW_TAG' : 'INVALID_AMOUNT');

          const parseCode = errorCode(() => parseMetadata(metadataInput as never));
          expect(parseCode === 'NO_THROW' || parseCode === 'INVALID_METADATA').toBe(true);

          const checkRes = checkAnnouncement(
            annInput as PublicAnnouncement,
            keys.viewingSecret,
            keys.spendingPublicKey,
            opts as never,
          );
          expect(typeof checkRes.matches).toBe('boolean');

          if (!checkRes.matches) {
            const secretCode = errorCode(() =>
              deriveStealthSecret(annInput as PublicAnnouncement, keys, opts as never),
            );
            expect(secretCode).not.toBe('NO_THROW');
            expect(secretCode.startsWith('NON_CRYPTO:')).toBe(false);
          }
        },
      ),
      { seed: SCALAR_VALIDATION_FUZZ_SEED + 1, numRuns: 2_500 },
    );
    expect(cases).toBe(2_500);
  });

  it('point and meta-address decoding rejects malformed encodings without non-crypto exceptions (500 cases)', () => {
    const pointInputArb = fc.oneof(
      fc.uint8Array({ minLength: 0, maxLength: 66 }),
      fc.constantFrom<unknown>(
        null,
        undefined,
        '0x02',
        { length: 33, 0: 2 },
        fakeU8({ length: 33, 0: 2 }),
        new Uint8ClampedArray(33).fill(2),
      ),
    );
    const metaInputArb = fc.oneof(
      fc.string({ maxLength: 160 }),
      fc.constantFrom<unknown>(null, undefined, 123, Symbol('bad'), {}),
    );

    let cases = 0;
    fc.assert(
      fc.property(pointInputArb, metaInputArb, (pointInput, metaInput) => {
        cases++;
        const ptCode = errorCode(() => parseCompressedPoint(pointInput as CompressedPoint));
        if (ptCode === 'NO_THROW') {
          const parsed = parseCompressedPoint(pointInput as Uint8Array);
          expect(parsed).toHaveLength(33);
          expect(secp256k1.Point.fromBytes(parsed).toBytes(true)).toEqual(parsed);
        } else {
          expect(ptCode).toBe('INVALID_POINT');
        }

        const metaCode = errorCode(() => decodeMetaAddress(metaInput as string));
        expect(['NO_THROW', 'INVALID_META_ADDRESS', 'INVALID_POINT', 'KEY_REUSE']).toContain(metaCode);

        const validMeta = encodeMetaAddress({
          spendingPublicKey: keys.spendingPublicKey,
          viewingPublicKey: keys.viewingPublicKey,
        });
        expect(validMeta.startsWith('st:eth:0x')).toBe(true);
        const tokenAddress = getAddress(TOKEN);
        expect(tokenAddress).toBe(TOKEN);
      }),
      { seed: SCALAR_VALIDATION_FUZZ_SEED + 2, numRuns: 500 },
    );
    expect(cases).toBe(500);
  });

  it('snapshots getter-mutating key containers once in deriveStealthSecret (TOCTOU guard)', () => {
    let reads = 0;
    const zero = new Uint8Array(32) as SecretScalar;
    const trickKeys = {
      get viewingSecret(): SecretScalar {
        reads++;
        return reads === 1 ? keys.viewingSecret : zero;
      },
      spendingSecret: keys.spendingSecret,
    };
    const derivedViewCode = errorCode(() => {
      const s = deriveStealthSecret(goodAnn, trickKeys);
      zeroize(s);
    });
    expect(derivedViewCode).toBe('NO_THROW');
    expect(reads).toBe(1);

    let spendReads = 0;
    const trickSpend = {
      viewingSecret: keys.viewingSecret,
      get spendingSecret(): SecretScalar {
        spendReads++;
        return spendReads === 1 ? keys.spendingSecret : zero;
      },
    };
    const out = deriveStealthSecret(goodAnn, trickSpend);
    const refOut = deriveStealthSecret(goodAnn, keys);
    try {
      expect(spendReads).toBe(1);
      expect(unsafeRevealSecret(out)).toEqual(unsafeRevealSecret(refOut));
    } finally {
      zeroize(out, refOut);
    }
  });
});
