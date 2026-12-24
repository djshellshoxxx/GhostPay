import { readFileSync } from 'node:fs';
import { secretScalarFromBytes, type SecretScalar } from '@ghostpay/core-crypto';
import { hexToBytes } from '@noble/hashes/utils.js';
import { describe, expect, it } from 'vitest';
import {
  createStealthExportApi,
  PortableVaultError,
  type StealthExportAnnouncement,
  type VerifiedStealthPayment,
} from './portable.js';

// Recovered from PR #886 (c01 stealth receiving): spec 18 CR-1 pre-deduplication key checks and CR-3 future format IDs.

interface VectorAnnouncement {
  readonly id: string;
  readonly announcement: {
    readonly schemeId: string;
    readonly stealthAddress: string;
    readonly ephemeralPublicKey: string;
    readonly metadata: string;
    readonly blockHash: string;
    readonly blockNumber: string;
    readonly logIndex: number;
    readonly transactionHash?: string;
  };
}

interface Vectors {
  readonly chainId: number;
  readonly exportedAt: string;
  readonly passphrase: string;
  readonly kdf: { readonly N: number };
  readonly seller: { readonly spendingPrivateKey: string; readonly viewingPrivateKey: string };
  readonly announcements: readonly VectorAnnouncement[];
  readonly files: {
    readonly public: { readonly text: string };
    readonly single: { readonly text: string };
    readonly archive: { readonly text: string };
    readonly master: { readonly text: string };
  };
}

const V = JSON.parse(
  readFileSync(new URL('../../../test-vectors/stealth-export.json', import.meta.url), 'utf8'),
) as Vectors;

const api = createStealthExportApi();
const N = V.kdf.N;
const PASS = V.passphrase;
const SELLER = {
  spendingSecret: secretScalarFromBytes(hexToBytes(V.seller.spendingPrivateKey.slice(2))),
  viewingSecret: secretScalarFromBytes(hexToBytes(V.seller.viewingPrivateKey.slice(2))),
};

function announcementOf(id: string, over: Partial<StealthExportAnnouncement> = {}): StealthExportAnnouncement {
  const v = V.announcements.find((x) => x.id === id);
  if (v === undefined) throw new Error(`missing vector ${id}`);
  const { schemeId, blockNumber, transactionHash, ...rest } = v.announcement;
  return {
    ...rest,
    schemeId: BigInt(schemeId),
    blockNumber: BigInt(blockNumber),
    ...(transactionHash === undefined ? {} : { transactionHash }),
    ...over,
  };
}

function verified(id: string, over: Partial<StealthExportAnnouncement> = {}): VerifiedStealthPayment {
  return api.buildVerifiedPayment({
    chainId: V.chainId,
    announcement: announcementOf(id, over),
    keys: SELLER,
    exportedAt: new Date(V.exportedAt),
  });
}

function errorCode(fn: () => unknown): string {
  try {
    fn();
  } catch (error) {
    expect(error).toBeInstanceOf(PortableVaultError);
    return (error as PortableVaultError).code;
  }
  throw new Error('expected PortableVaultError');
}

async function asyncErrorCode(fn: () => Promise<unknown>): Promise<string> {
  try {
    await fn();
  } catch (error) {
    expect(error).toBeInstanceOf(PortableVaultError);
    return (error as PortableVaultError).code;
  }
  throw new Error('expected PortableVaultError');
}

describe('spec 18 CR-1: pre-deduplication entry validation in encryptPaymentKeys', () => {
  it('refuses any mismatched (record, secret) pair regardless of input ordering or deduplication tie-breaking', async () => {
    const good = verified('a1');
    const other = verified('a2');
    const later = verified('a1', { blockNumber: 6_000_005n, logIndex: 0, blockHash: `0x${'e5'.repeat(32)}` });
    const earlier = verified('a1', { blockNumber: 100n, logIndex: 0, blockHash: `0x${'01'.repeat(32)}` });

    const mismatchedEntries: VerifiedStealthPayment[] = [
      // Identical record as `good`, wrong key (would be dropped by dedupe if placed second).
      { record: good.record, secret: other.secret },
      // Later replay of `good`, wrong key (would be dropped by `earlier()` when paired with `good`).
      { record: later.record, secret: other.secret },
      // Earlier replay of `good`, wrong key.
      { record: earlier.record, secret: other.secret },
      // Invalid secret shapes attached to a valid record.
      { record: good.record, secret: '0x1234' as unknown as SecretScalar },
      { record: good.record, secret: new Uint8Array(32) as SecretScalar },
      { record: good.record, secret: new Uint8Array(31) as SecretScalar },
    ];

    for (const bad of mismatchedEntries) {
      const orderings: readonly VerifiedStealthPayment[][] = [
        [good, bad],
        [bad, good],
        [good, other, bad],
        [good, bad, other],
        [bad, other, good],
      ];
      for (const items of orderings) {
        const scope = items.length === 2 ? 'single' : 'selected';
        expect(
          await asyncErrorCode(() => api.encryptPaymentKeys(items, { scope, passphrase: PASS, N })),
        ).toBe('error.stealthExport.keyDoesNotMatch');
      }
    }
  });

  it('refuses malformed item entries or records regardless of position before deduplication', async () => {
    const good = verified('a1');
    const badEntries = [
      null as unknown as VerifiedStealthPayment,
      undefined as unknown as VerifiedStealthPayment,
      'bad' as unknown as VerifiedStealthPayment,
      { record: { ...good.record, viewTag: '0xZZ' }, secret: good.secret } as unknown as VerifiedStealthPayment,
      { record: null, secret: good.secret } as unknown as VerifiedStealthPayment,
    ];
    for (const bad of badEntries) {
      for (const items of [
        [good, bad],
        [bad, good],
      ]) {
        expect(
          await asyncErrorCode(() => api.encryptPaymentKeys(items, { scope: 'selected', passphrase: PASS, N })),
        ).toBe('error.stealthExport.invalidRecord');
      }
    }
  });

  it('still deduplicates valid duplicates deterministically and refuses conflicting ephemeral keys', async () => {
    const good = verified('a1');
    const duplicate = verified('a1');
    const later = verified('a1', { blockNumber: 6_000_005n, logIndex: 0, blockHash: `0x${'e5'.repeat(32)}` });

    const fwd = await api.encryptPaymentKeys([good, duplicate, later], { scope: 'single', passphrase: PASS, N });
    const rev = await api.encryptPaymentKeys([later, duplicate, good], { scope: 'single', passphrase: PASS, N });
    expect(api.inspectPaymentKeys(fwd).payments).toEqual([good.record]);
    expect(api.inspectPaymentKeys(rev).payments).toEqual([good.record]);

    const dec = await api.decryptPaymentKeys(fwd, PASS);
    try {
      expect(dec.payments).toHaveLength(1);
      expect(dec.payments[0]?.record).toEqual(good.record);
    } finally {
      for (const p of dec.payments) p.secret.fill(0);
    }

    const conflicting: VerifiedStealthPayment = {
      record: { ...good.record, ephemeralPublicKey: verified('a2').record.ephemeralPublicKey },
      secret: good.secret,
    };
    for (const items of [
      [good, conflicting],
      [conflicting, good],
    ]) {
      expect(
        await asyncErrorCode(() => api.encryptPaymentKeys(items, { scope: 'all-discovered', passphrase: PASS, N })),
      ).toBe('error.stealthExport.conflict');
    }
  });
});

describe('spec 18 CR-3: documented future format IDs (v2 / v9)', () => {
  it('recognizes future ghostpay-stealth-{public,keypair,master}-v<N> formats cleanly without altering detectStealthExportFormat', async () => {
    for (const family of ['public', 'keypair', 'master'] as const) {
      for (const ver of [2, 9, 10]) {
        const format = `ghostpay-stealth-${family}-v${ver}`;
        const minimal = JSON.stringify({ format });
        const withVersion = JSON.stringify({ format, version: ver, extraFutureField: true });

        for (const text of [minimal, withVersion]) {
          expect(api.isUnsupportedStealthExportVersion(text), text).toBe(true);
          // Existing detectStealthExportFormat contract stays undefined for non-v1 formats.
          expect(api.detectStealthExportFormat(text)).toBeUndefined();
        }
      }
    }

    // Matching parser entrypoints report unsupportedVersion directly for v2/v9 of their family.
    for (const ver of [2, 9]) {
      expect(errorCode(() => api.parsePublicRecord(JSON.stringify({ format: `ghostpay-stealth-public-v${ver}`, version: ver })))).toBe(
        'error.stealthExport.unsupportedVersion',
      );
      expect(errorCode(() => api.inspectPaymentKeys(JSON.stringify({ format: `ghostpay-stealth-keypair-v${ver}`, version: ver })))).toBe(
        'error.stealthExport.unsupportedVersion',
      );
      expect(
        await asyncErrorCode(() =>
          api.decryptPaymentKeys(JSON.stringify({ format: `ghostpay-stealth-keypair-v${ver}`, version: ver }), PASS),
        ),
      ).toBe('error.stealthExport.unsupportedVersion');
      expect(errorCode(() => api.inspectMasterBackup(JSON.stringify({ format: `ghostpay-stealth-master-v${ver}`, version: ver })))).toBe(
        'error.stealthExport.unsupportedVersion',
      );
      expect(
        await asyncErrorCode(() =>
          api.decryptMasterBackup(JSON.stringify({ format: `ghostpay-stealth-master-v${ver}`, version: ver }), PASS),
        ),
      ).toBe('error.stealthExport.unsupportedVersion');
    }
  });

  it('keeps v1 formats, cross-family formats, and malformed inputs distinct from future versions', () => {
    expect(api.detectStealthExportFormat(V.files.public.text)).toBe('public');
    expect(api.detectStealthExportFormat(V.files.single.text)).toBe('keypair');
    expect(api.detectStealthExportFormat(V.files.archive.text)).toBe('keypair');
    expect(api.detectStealthExportFormat(V.files.master.text)).toBe('master');

    for (const text of [V.files.public.text, V.files.single.text, V.files.archive.text, V.files.master.text]) {
      expect(api.isUnsupportedStealthExportVersion(text)).toBe(false);
    }

    // v1 identifier with bumped numeric version field routes via detectStealthExportFormat and fails in parser.
    const parsedV1 = JSON.parse(V.files.public.text) as Record<string, unknown>;
    const bumpedV1 = JSON.stringify({ ...parsedV1, version: 9 });
    expect(api.detectStealthExportFormat(bumpedV1)).toBe('public');
    expect(api.isUnsupportedStealthExportVersion(bumpedV1)).toBe(false);
    expect(errorCode(() => api.parsePublicRecord(bumpedV1))).toBe('error.stealthExport.unsupportedVersion');

    // Near misses and malformed inputs never trigger unsupportedVersion and never throw in detection helpers.
    const nonMatching = [
      '',
      '{',
      'null',
      '[]',
      '{"v":2}',
      '{"format":"ghostpay-stealth-other-v2"}',
      '{"format":"ghostpay-stealth-keypair-v2x"}',
      '{"format":"ghostpay-stealth-keypair-v-2"}',
      '{"format":"ghostpay-stealth-keypair-v"}',
      '{"format":"GHOSTPAY-STEALTH-KEYPAIR-V2"}',
      '{"format":"ghostpay-stealth-keypair-v2","format":"ghostpay-stealth-keypair-v2"}',
      '\u00e9{"format":"ghostpay-stealth-keypair-v2"}',
      '{"format":"ghostpay-stealth-keypair-v2","note":"\u00e9"}',
      'x'.repeat(api.STEALTH_EXPORT_LIMITS.keypairFileBytes + 1),
    ];
    for (const sample of nonMatching) {
      expect(() => api.isUnsupportedStealthExportVersion(sample)).not.toThrow();
      expect(() => api.detectStealthExportFormat(sample)).not.toThrow();
      expect(api.isUnsupportedStealthExportVersion(sample), sample.slice(0, 64)).toBe(false);
    }
    expect(api.isUnsupportedStealthExportVersion(null)).toBe(false);
    expect(api.isUnsupportedStealthExportVersion(undefined)).toBe(false);
    expect(api.isUnsupportedStealthExportVersion(42)).toBe(false);
  });
});
