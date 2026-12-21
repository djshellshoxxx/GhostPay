import * as fc from 'fast-check';
import { verify as nodeVerify } from 'node:crypto';
import { base58 } from '@scure/base';
import { describe, expect, it, vi } from 'vitest';
import {
  SolanaStealthError,
  checkAnnouncement,
  createSolanaAdapter,
  decodeMetaAddress,
  decodePrimeOrderPoint,
  deriveStealthPayment,
  encodeAnnouncement,
  encodeAnnouncementMemo,
  encodeMetaAddress,
  generateStealthKeys,
  parsePrimeOrderPoint,
  secretScalarFromBytes,
  signWithScalar,
  zeroize,
  type SolanaCluster,
  type SolanaInvoice,
  type SolanaMetaAddress,
} from './index.js';
import { seededRng } from './rng.testutil.js';
import { deriveStealthSpendScalar, deriveWithEphemeral, sharedSecretPoint, tweakOf, viewTagOf } from './stealth.js';
import { taggedSha256, taggedSha512, TAG_SHARED } from './hash.js';
import { signExpanded } from './sign.js';
import { scalarValue } from './secret.js';

const SPKI_PREFIX = Buffer.from('302a300506032b6570032100', 'hex');

function errCode(fn: () => unknown): string {
  try {
    fn();
  } catch (e) {
    if (e instanceof SolanaStealthError) return e.code;
    return `NON_TYPED:${e instanceof Error ? e.constructor.name : typeof e}`;
  }
  return 'NO_THROW';
}

describe('chain-solana hardening regressions', () => {
  it('blocks getter TOCTOU cluster downgrade to mainnet (0x00) and key swapping in encodeMetaAddress', () => {
    const keys = generateStealthKeys(seededRng('cs-keys-1'));
    let clusterReads = 0;
    let spendReads = 0;
    let viewReads = 0;
    const hostileMeta: SolanaMetaAddress = {
      get cluster(): SolanaCluster {
        clusterReads++;
        return clusterReads <= 2 ? 'devnet' : ('bogus' as SolanaCluster);
      },
      get spendPublicKey() {
        spendReads++;
        return spendReads === 1 ? keys.spendPublicKey : keys.viewPublicKey;
      },
      get viewPublicKey() {
        viewReads++;
        return keys.viewPublicKey;
      },
    };
    const encoded = encodeMetaAddress(hostileMeta);
    expect(decodeMetaAddress(encoded, 'devnet').cluster).toBe('devnet');
    expect(clusterReads).toBe(1);
    expect(spendReads).toBe(1);
    expect(viewReads).toBe(1);
  });

  it('snapshots points and tags once in stealth derivation/scanning and validates Uint8Array expectedPublicKey', () => {
    const keys = generateStealthKeys(seededRng('cs-stealth-1'));
    const eph = generateStealthKeys(seededRng('cs-eph-1')).spendSecret;

    let spendReads = 0;
    const baseDerived = deriveWithEphemeral(keys, eph);
    const splitDerived = deriveWithEphemeral(
      {
        get spendPublicKey() {
          spendReads++;
          return spendReads === 1 ? keys.spendPublicKey : keys.viewPublicKey;
        },
        viewPublicKey: keys.viewPublicKey,
      },
      eph,
    );
    expect(splitDerived.stealthAddress).toBe(baseDerived.stealthAddress);
    expect(spendReads).toBe(1);

    let viewTagReads = 0;
    let ephReads = 0;
    const detected = checkAnnouncement(
      {
        get ephemeralPublicKey() {
          ephReads++;
          return ephReads === 1 ? baseDerived.ephemeralPublicKey : keys.viewPublicKey;
        },
        get viewTag() {
          viewTagReads++;
          return viewTagReads === 1 ? baseDerived.viewTag : (baseDerived.viewTag ^ 1) & 0xff;
        },
      },
      keys.viewSecret,
      keys.spendPublicKey,
    );
    expect(detected?.stealthAddress).toBe(baseDerived.stealthAddress);
    expect(ephReads).toBe(1);
    expect(viewTagReads).toBe(1);

    expect(
      errCode(() => deriveStealthSpendScalar(keys.spendSecret, detected!.tweak, 'not-bytes' as unknown as Uint8Array)),
    ).toBe('KEY_MISMATCH');
  });

  it('validates Uint8Array inputs in signWithScalar / signExpanded and rejects bad expectedPublicKey with KEY_MISMATCH', () => {
    const keys = generateStealthKeys(seededRng('cs-sign-1'));
    const msg = Uint8Array.of(10, 20, 30);

    expect(errCode(() => signWithScalar(keys.spendSecret, msg, { length: 32 } as unknown as Uint8Array))).toBe(
      'KEY_MISMATCH',
    );
    expect(
      errCode(() => signExpanded(scalarValue(keys.spendSecret), { length: 32 } as unknown as Uint8Array, msg)),
    ).toBe('INVALID_SCALAR');

    // Positive RFC8032/node verify check
    const sig = signWithScalar(keys.spendSecret, msg, keys.spendPublicKey);
    const spki = Buffer.concat([SPKI_PREFIX, keys.spendPublicKey]);
    expect(nodeVerify(null, msg, { key: spki, format: 'der', type: 'spki' }, sig)).toBe(true);
  });

  it('snapshots viewTag and ephemeralPublicKey once in encodeAnnouncement and encodeAnnouncementMemo', () => {
    const keys = generateStealthKeys(seededRng('cs-ann-1'));
    let vtReads = 0;
    let ephReads = 0;
    const raw = encodeAnnouncement({
      get ephemeralPublicKey() {
        ephReads++;
        return ephReads === 1 ? keys.spendPublicKey : keys.viewPublicKey;
      },
      get viewTag() {
        vtReads++;
        return vtReads === 1 ? 42 : 99;
      },
    });
    expect(vtReads).toBe(1);
    expect(ephReads).toBe(1);
    expect(raw[33]).toBe(42);
    expect(Buffer.from(raw.subarray(1, 33)).equals(Buffer.from(keys.spendPublicKey))).toBe(true);

    let vtReadsMemo = 0;
    let ephReadsMemo = 0;
    const memo = encodeAnnouncementMemo({
      get ephemeralPublicKey() {
        ephReadsMemo++;
        return keys.spendPublicKey;
      },
      get viewTag() {
        vtReadsMemo++;
        return 7;
      },
    });
    expect(memo.startsWith('gpst1:')).toBe(true);
    expect(vtReadsMemo).toBe(1);
    expect(ephReadsMemo).toBe(1);
  });

  it('rejects non-bigint amount and snapshots inv.asset once in chain-solana adapter.buildPaymentRequest', () => {
    const adapter = createSolanaAdapter({ chainId: 'sol-devnet', source: { async *announcements() {} } });
    const keys = generateStealthKeys(seededRng('cs-adp-1'));
    const metaAddress = encodeMetaAddress({ cluster: 'devnet', ...keys });
    const mint = base58.encode(new Uint8Array(32).fill(5));

    for (const bad of [Number.NaN, '100', 100, 1.5, true, -1n, 0n, 1n << 64n]) {
      expect(
        errCode(() =>
          adapter.buildPaymentRequest({
            chainId: 'sol-devnet',
            metaAddress,
            asset: 'native',
            amount: bad as unknown as bigint,
          }),
        ),
      ).toBe('INVALID_INVOICE');
    }

    let assetReads = 0;
    const inv: SolanaInvoice = {
      chainId: 'sol-devnet',
      metaAddress,
      get asset(): string {
        assetReads++;
        return assetReads === 1 ? 'native' : mint;
      },
      amount: 500n,
    };
    const req = adapter.buildPaymentRequest(inv);
    expect(req.asset).toBe('native');
    const built = req.build();
    expect(built.associatedTokenAddress).toBeUndefined();
    expect(assetReads).toBe(1);
  });

  it('1,000 seeded fast-check runs never throw untyped errors or coerce cluster/asset via getters', () => {
    const keys = generateStealthKeys(seededRng('cs-fuzz-1'));
    const adapter = createSolanaAdapter({ chainId: 'sol-devnet', source: { async *announcements() {} } });
    const metaAddress = encodeMetaAddress({ cluster: 'devnet', ...keys });

    fc.assert(
      fc.property(
        fc.integer({ min: 0, max: 3 }),
        fc.bigInt({ min: 1n, max: 100_000n }),
        fc.uint8Array({ minLength: 0, maxLength: 40 }),
        (variant, amt, rawBytes) => {
          if (variant === 0) {
            const c = errCode(() => signWithScalar(keys.spendSecret, Uint8Array.of(1), rawBytes));
            if (rawBytes.length === 32 && Buffer.from(rawBytes).equals(Buffer.from(keys.spendPublicKey))) {
              expect(c).toBe('NO_THROW');
            } else {
              expect(c).toBe('KEY_MISMATCH');
            }
          } else if (variant === 1) {
            const c = errCode(() =>
              adapter.buildPaymentRequest({
                chainId: 'sol-devnet',
                metaAddress,
                asset: 'native',
                amount: amt.toString() as unknown as bigint,
              }),
            );
            expect(c).toBe('INVALID_INVOICE');
          } else if (variant === 2) {
            let calls = 0;
            const encoded = encodeMetaAddress({
              get cluster(): SolanaCluster {
                calls++;
                return calls <= 2 ? 'devnet' : ('bogus' as SolanaCluster);
              },
              spendPublicKey: keys.spendPublicKey,
              viewPublicKey: keys.viewPublicKey,
            });
            expect(decodeMetaAddress(encoded, 'devnet').cluster).toBe('devnet');
          } else {
            const c = errCode(() => signExpanded(1n, rawBytes, Uint8Array.of(1)));
            if (rawBytes.length === 32) expect(c).toBe('NO_THROW');
            else expect(c).toBe('INVALID_SCALAR');
          }
        },
      ),
      { seed: 0x534f4c41, numRuns: 1000 },
    );
  });

  it('rejects non-Uint8Array, zeroized, and TOCTOU-mutated Proxy scalars in chain-solana secret.ts', () => {
    expect(errCode(() => secretScalarFromBytes(new Array(32).fill(1) as unknown as Uint8Array))).toBe('INVALID_SCALAR');
    expect(errCode(() => scalarValue(new Array(32).fill(1) as unknown as ReturnType<typeof secretScalarFromBytes>))).toBe(
      'INVALID_SCALAR',
    );
    const valid = new Uint8Array(32);
    valid[0] = 7;
    const s = secretScalarFromBytes(valid);
    zeroize(s);
    expect(errCode(() => scalarValue(s))).toBe('INVALID_SCALAR');

    // Mutating Proxy returning valid [7, 0...] on first length/read and [0, 0...] on subsequent read
    let lenReads = 0;
    const backing = new Uint8Array(32);
    backing[0] = 7;
    const toctouProxy = new Proxy(backing, {
      get(target, prop) {
        if (prop === 'length') {
          lenReads++;
          if (lenReads > 1) backing.fill(0);
        }
        const v: unknown = Reflect.get(target, prop, target);
        return typeof v === 'function' ? (v as (...a: unknown[]) => unknown).bind(target) : v;
      },
    });
    try {
      const wrapped = secretScalarFromBytes(toctouProxy);
      expect(scalarValue(wrapped)).toBe(7n);
    } catch (e) {
      expect(e).toBeInstanceOf(SolanaStealthError);
      expect((e as SolanaStealthError).code).toBe('INVALID_SCALAR');
    }

    let valReads = 0;
    const valBacking = new Uint8Array(32);
    valBacking[0] = 9;
    const valProxy = new Proxy(valBacking, {
      get(target, prop) {
        if (prop === 'length') {
          valReads++;
          if (valReads > 1) valBacking.fill(0);
        }
        const v: unknown = Reflect.get(target, prop, target);
        return typeof v === 'function' ? (v as (...a: unknown[]) => unknown).bind(target) : v;
      },
    });
    try {
      expect(scalarValue(valProxy as unknown as ReturnType<typeof secretScalarFromBytes>)).toBe(9n);
    } catch (e) {
      expect(e).toBeInstanceOf(SolanaStealthError);
      expect((e as SolanaStealthError).code).toBe('INVALID_SCALAR');
    }
  });

  it('snapshots bytes in parsePrimeOrderPoint / decodePrimeOrderPoint and rejects non-Uint8Array signing messages cleanly', () => {
    const keys = generateStealthKeys(seededRng('cs-point-proxy'));
    let lenReads = 0;
    const buf = new Uint8Array(keys.spendPublicKey);
    const proxy = new Proxy(buf, {
      get(target, prop) {
        if (prop === 'length') {
          lenReads++;
          if (lenReads > 3) buf[0] = (buf[0] ?? 0) ^ 0xff;
        }
        const v: unknown = Reflect.get(target, prop, target);
        return typeof v === 'function' ? (v as (...a: unknown[]) => unknown).bind(target) : v;
      },
    });
    const parsed = parsePrimeOrderPoint(proxy);
    expect(Buffer.from(parsed).equals(Buffer.from(keys.spendPublicKey))).toBe(true);

    expect(errCode(() => signWithScalar(keys.spendSecret, 'not-bytes' as unknown as Uint8Array))).toBe(
      'INVALID_SCALAR',
    );
    expect(
      errCode(() => signExpanded(scalarValue(keys.spendSecret), new Uint8Array(32).fill(1), 'bad' as unknown as Uint8Array)),
    ).toBe('INVALID_SCALAR');
  });

  it('wipes intermediate secret, shared-point, and nonce digest buffers via fill(0)', () => {
    const keys = generateStealthKeys(seededRng('cs-zeroize-audit'));
    const fillSpy = vi.spyOn(Uint8Array.prototype, 'fill');
    try {
      const zeroCount = (): number => fillSpy.mock.calls.filter((c) => c[0] === 0).length;

      const beforeHash512 = zeroCount();
      taggedSha512(TAG_SHARED, keys.spendPublicKey);
      expect(zeroCount()).toBeGreaterThan(beforeHash512);

      const beforeHash256 = zeroCount();
      taggedSha256(TAG_SHARED, keys.spendPublicKey);
      expect(zeroCount()).toBeGreaterThan(beforeHash256);

      const beforeTweak = zeroCount();
      const Z = sharedSecretPoint(decodePrimeOrderPoint(keys.viewPublicKey), scalarValue(keys.spendSecret));
      tweakOf(keys.spendPublicKey, Z, keys.viewPublicKey);
      expect(zeroCount()).toBeGreaterThanOrEqual(beforeTweak + 3);

      const beforeTag = zeroCount();
      viewTagOf(keys.spendPublicKey, Z);
      expect(zeroCount()).toBeGreaterThanOrEqual(beforeTag + 2);

      const beforeSign = zeroCount();
      signWithScalar(keys.spendSecret, Uint8Array.of(1, 2, 3));
      expect(zeroCount()).toBeGreaterThanOrEqual(beforeSign + 4);

      const beforeDerive = zeroCount();
      deriveStealthPayment({ spendPublicKey: keys.spendPublicKey, viewPublicKey: keys.viewPublicKey }, seededRng('z2'));
      expect(zeroCount()).toBeGreaterThan(beforeDerive);
    } finally {
      fillSpy.mockRestore();
    }
  });
});
