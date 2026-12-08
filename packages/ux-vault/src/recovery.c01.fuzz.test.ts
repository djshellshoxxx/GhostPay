import { readFileSync } from 'node:fs';
import { addressOfSecret } from '@ghostpay/chain-adapters';
import {
  CURVE_ORDER,
  secretScalarFromBytes,
  unsafeRevealSecret,
  zeroize,
} from '@ghostpay/core-crypto';
import {
  JsonParseError,
  canonicalize,
  parseStrictJson,
  signerPublicKeyHex,
} from '@ghostpay/invoice-schema';
import { bytesToHex, hexToBytes } from '@noble/hashes/utils.js';
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { fromBase64Url, toBase64Url } from './bytes.js';
import { VaultError } from './errors.js';
import {
  PortableVaultError,
  createKeystoreApi,
  createReconciliationApi,
  createStealthExportApi,
  type ReconciliationRecord,
  type RegisteredInvoice,
  type StealthPublicRecord,
  type VaultRecord,
} from './portable.js';
import { summarizeInvoicePayments } from './reconciliation-amounts.js';

const RUNS = Math.max(100, Number(process.env['GHOSTPAY_C01_FUZZ_RUNS'] ?? 200) || 200);

interface ExportVectors {
  readonly chainId: number;
  readonly passphrase: string;
  readonly seller: {
    readonly spendingPrivateKey: string;
    readonly viewingPrivateKey: string;
    readonly metaAddress: string;
  };
  readonly announcements: readonly {
    readonly expected: { readonly stealthAddress: string };
  }[];
  readonly files: {
    readonly public: { readonly text: string };
    readonly single: { readonly text: string };
    readonly archive: { readonly text: string };
    readonly master: { readonly text: string };
  };
}

const V = JSON.parse(
  readFileSync(new URL('../../../test-vectors/stealth-export.json', import.meta.url), 'utf8'),
) as ExportVectors;

const exportApi = createStealthExportApi();
const keystoreApi = createKeystoreApi();
const reconApi = createReconciliationApi();

const TEST_TIMEOUT_MS = RUNS > 500 ? 600_000 : 60_000;

const hex0x = (bytes: Uint8Array): string => `0x${bytesToHex(bytes)}`;
const scalarBytes = (k: bigint): Uint8Array => hexToBytes(k.toString(16).padStart(64, '0'));
const arbBytesHex = (n: number): fc.Arbitrary<string> =>
  fc.uint8Array({ minLength: n, maxLength: n }).map(hex0x);
const arbTime = fc
  .integer({ min: 0, max: 4_102_444_800 })
  .map((s) => `${new Date(s * 1000).toISOString().slice(0, 19)}Z`);

function catchPortableCode(fn: () => unknown): string {
  try {
    fn();
    return 'NO_THROW';
  } catch (err) {
    expect(err).toBeInstanceOf(PortableVaultError);
    return (err as PortableVaultError).code;
  }
}

interface PoolEntry {
  readonly secret: ReturnType<typeof secretScalarFromBytes>;
  readonly stealthAddress: string;
  readonly pointHex: string;
}

const PUB_KEY_POOL: readonly PoolEntry[] = Array.from({ length: 24 }, (_, idx) => {
  const k = BigInt(idx + 1) * 0x9e3779b97f4a7c15n + 17n;
  const raw = scalarBytes(((k - 1n) % (CURVE_ORDER - 1n)) + 1n);
  const secret = secretScalarFromBytes(raw);
  try {
    return {
      secret,
      stealthAddress: addressOfSecret(secret),
      pointHex: `0x${signerPublicKeyHex(raw)}`,
    };
  } finally {
    zeroize(raw);
  }
});

const arbPublicRecord = fc
  .record({
    keyIdx: fc.integer({ min: 0, max: PUB_KEY_POOL.length - 1 }),
    otherOffset: fc.integer({ min: 1, max: PUB_KEY_POOL.length - 1 }),
    ephIdx: fc.integer({ min: 0, max: PUB_KEY_POOL.length - 1 }),
    chainId: fc.integer({ min: 1, max: 1_000_000 }),
    tag: arbBytesHex(1),
    blockHash: arbBytesHex(32),
    blockNumber: fc.bigInt({ min: 0n, max: (1n << 64n) - 1n }),
    logIndex: fc.integer({ min: 0, max: Number.MAX_SAFE_INTEGER }),
    tx: fc.option(arbBytesHex(32), { nil: undefined }),
    exportedAt: arbTime,
  })
  .map(({ keyIdx, otherOffset, ephIdx, chainId, tag, blockHash, blockNumber, logIndex, tx, exportedAt }) => {
    const primary = PUB_KEY_POOL[keyIdx]!;
    const other = PUB_KEY_POOL[(keyIdx + otherOffset) % PUB_KEY_POOL.length]!;
    const eph = PUB_KEY_POOL[ephIdx]!;
    const record: StealthPublicRecord = {
      format: 'ghostpay-stealth-public-v1',
      version: 1,
      schemeId: 1,
      chainId,
      stealthAddress: primary.stealthAddress,
      publicKey: { encoding: 'secp256k1-compressed', value: primary.pointHex },
      ephemeralPublicKey: eph.pointHex,
      viewTag: tag,
      announcement: {
        blockHash,
        blockNumber: blockNumber.toString(),
        logIndex,
        ...(tx === undefined ? {} : { transactionHash: tx }),
      },
      exportedAt,
    };
    return {
      record,
      secret: primary.secret,
      otherSecret: other.secret,
      otherPointHex: other.pointHex,
    };
  });

const arbSafeJson: fc.Arbitrary<unknown> = fc.letrec((tie) => ({
  value: fc.oneof(
    { depthSize: 'small' },
    fc.constant(null),
    fc.boolean(),
    fc.integer({ min: 0, max: Number.MAX_SAFE_INTEGER }),
    fc.string({ maxLength: 32 }),
    fc.array(tie('value'), { maxLength: 4 }),
    fc.dictionary(
      fc.string({ minLength: 1, maxLength: 10 }).filter(
        (k) => k !== '__proto__' && k !== 'constructor' && k !== 'prototype',
      ),
      tie('value'),
      { maxKeys: 5 },
    ),
  ),
})).value;

const MAX_UINT256 = (1n << 256n) - 1n;

describe('recovery.c01 property fuzz tests (zero-Scrypt loops)', () => {
  it('fixed setup fixture check (<= 2 scrypt decrypt vectors outside RUNS)', async () => {
    const singleDec = await exportApi.decryptPaymentKeys(V.files.single.text, V.passphrase);
    try {
      expect(singleDec.header.chainId).toBe(V.chainId);
      expect(singleDec.payments).toHaveLength(1);
      expect(singleDec.payments[0]?.record.stealthAddress).toBe(V.announcements[0]?.expected.stealthAddress);
    } finally {
      for (const p of singleDec.payments) zeroize(p.secret);
    }

    const masterDec = await exportApi.decryptMasterBackup(V.files.master.text, V.passphrase);
    try {
      expect(masterDec.header.metaAddress).toBe(V.seller.metaAddress);
      const spendHex = `0x${bytesToHex(unsafeRevealSecret(masterDec.spendingSecret))}`;
      const viewHex = `0x${bytesToHex(unsafeRevealSecret(masterDec.viewingSecret))}`;
      expect(spendHex).toBe(V.seller.spendingPrivateKey);
      expect(viewHex).toBe(V.seller.viewingPrivateKey);
    } finally {
      zeroize(masterDec.spendingSecret, masterDec.viewingSecret);
    }
  });

  it('(P8) parsePublicRecord + serializePublicRecord, formatRawPrivateKey, canonicalize/strict-JSON, and tamper rejection', () => {
    fc.assert(
      fc.property(arbPublicRecord, arbSafeJson, fc.uint8Array({ minLength: 0, maxLength: 64 }), ({ record, secret, otherSecret, otherPointHex }, jsonVal, rawBytes) => {
        const revealed = unsafeRevealSecret(secret);
        try {
          const jsonText = exportApi.serializePublicRecord(record);
          expect(jsonText.length).toBeLessThanOrEqual(exportApi.STEALTH_EXPORT_LIMITS.publicRecordBytes);
          expect(jsonText).not.toContain(bytesToHex(revealed));
          expect(exportApi.parsePublicRecord(jsonText)).toEqual(record);
          expect(exportApi.detectStealthExportFormat(jsonText)).toBe('public');

          // formatRawPrivateKey succeeds only for the matching secret and refuses any distinct scalar.
          const rawKeyTxt = exportApi.formatRawPrivateKey(record, secret);
          expect(rawKeyTxt).toContain(`Chain ID: ${String(record.chainId)}`);
          expect(rawKeyTxt).toContain(`Address: ${record.stealthAddress}`);
          expect(rawKeyTxt).toContain(`Private key: 0x${bytesToHex(revealed)}`);
          expect(catchPortableCode(() => exportApi.formatRawPrivateKey(record, otherSecret))).toBe(
            'error.stealthExport.keyDoesNotMatch',
          );

          // Tamper & malformed checks fail closed with PortableVaultError (zero Scrypt).
          const wrongPub = JSON.stringify({
            ...record,
            publicKey: { encoding: 'secp256k1-compressed', value: otherPointHex },
          });
          expect(catchPortableCode(() => exportApi.parsePublicRecord(wrongPub))).toBe(
            'error.stealthExport.keyDoesNotMatch',
          );

          const lowerAddr = JSON.stringify({ ...record, stealthAddress: record.stealthAddress.toLowerCase() });
          if (record.stealthAddress !== record.stealthAddress.toLowerCase()) {
            expect(catchPortableCode(() => exportApi.parsePublicRecord(lowerAddr))).toBe(
              'error.stealthExport.invalidFile',
            );
          }

          expect(catchPortableCode(() => exportApi.parsePublicRecord(JSON.stringify({ ...record, extra: 1 })))).toBe(
            'error.stealthExport.invalidFile',
          );
          expect(catchPortableCode(() => exportApi.parsePublicRecord(`{"__proto__":{},${jsonText.slice(1)}`))).toBe(
            'error.stealthExport.invalidFile',
          );
          expect(catchPortableCode(() => exportApi.parsePublicRecord(`{"version":1,${jsonText.slice(1)}`))).toBe(
            'error.stealthExport.invalidFile',
          );
          expect(catchPortableCode(() => exportApi.parsePublicRecord(`${jsonText}\u00e9`))).toBe(
            'error.stealthExport.invalidFile',
          );
          expect(
            catchPortableCode(() =>
              exportApi.parsePublicRecord(
                `${jsonText}${' '.repeat(exportApi.STEALTH_EXPORT_LIMITS.publicRecordBytes + 1)}`,
              ),
            ),
          ).toBe('error.stealthExport.tooLarge');

          // Canonical JSON + strict JSON + base64url round-trip & strict rejection.
          const canon = canonicalize(jsonVal);
          const reparsed = parseStrictJson(canon);
          expect(canonicalize(reparsed)).toBe(canon);
          expect(() => parseStrictJson('{"a":1,"a":2}')).toThrow(JsonParseError);
          expect(() => parseStrictJson('{"__proto__":1}')).toThrow(JsonParseError);
          expect(() => parseStrictJson('{"x":-1}')).toThrow(JsonParseError);
          expect(() => parseStrictJson('{"x":1.5}')).toThrow(JsonParseError);

          const b64 = toBase64Url(rawBytes);
          expect(fromBase64Url(b64)).toEqual(rawBytes);
          expect(() => fromBase64Url(`${b64}=`)).toThrow(VaultError);
        } finally {
          zeroize(revealed);
        }
      }),
      { numRuns: RUNS, seed: 0xc01000a },
    );
  }, TEST_TIMEOUT_MS);

  it('(P9) detectStealthExportFormat, isUnsupportedStealthExportVersion (v2..v99), and hostile header bounds reject synchronously without Scrypt', () => {
    const baseArchive = JSON.parse(V.files.archive.text) as Record<string, unknown>;
    const baseMaster = JSON.parse(V.files.master.text) as Record<string, unknown>;
    const basePub = JSON.parse(V.files.public.text) as Record<string, unknown>;

    const baseKeystore = {
      v: 1,
      kdf: 'scrypt',
      kdfParams: { N: 1 << 17, r: 8, p: 1, salt: 'ab'.repeat(16) },
      cipher: 'AES-256-GCM',
      iv: 'cd'.repeat(12),
      meta: {
        metaAddress: V.seller.metaAddress,
        signer: `02${'11'.repeat(32)}`,
      },
      ciphertext: 'ef'.repeat(64),
    };

    const arbBadN = fc.constantFrom(0, 1, 1 << 13, (1 << 14) + 1, (1 << 17) + 2, 1 << 19, -1, 1.5);
    const arbHostileHeaderCase = fc.constantFrom(
      'badN',
      'badR',
      'badP',
      'badSalt',
      'badIv',
      'badCtLen',
      'singleCountMismatch',
      'chainMismatch',
      'unsortedPayments',
      'nonAscii',
      'duplicateKey',
      'protoKey',
      'oversized',
    );

    fc.assert(
      fc.property(
        fc.constantFrom('public', 'keypair', 'master'),
        fc.integer({ min: 2, max: 99 }),
        arbBadN,
        arbHostileHeaderCase,
        fc.string({ maxLength: 64 }),
        (family, ver, badN, hostileCase, junkStr) => {
          // 1. Future format versions v2..v99 route cleanly as unsupported without Scrypt.
          const futureFmt = `ghostpay-stealth-${family}-v${String(ver)}`;
          const futureText = JSON.stringify({ format: futureFmt, version: ver, extra: true });
          expect(exportApi.isUnsupportedStealthExportVersion(futureText)).toBe(true);
          expect(exportApi.detectStealthExportFormat(futureText)).toBeUndefined();
          if (family === 'public') {
            expect(catchPortableCode(() => exportApi.parsePublicRecord(futureText))).toBe(
              'error.stealthExport.unsupportedVersion',
            );
          } else if (family === 'keypair') {
            expect(catchPortableCode(() => exportApi.inspectPaymentKeys(futureText))).toBe(
              'error.stealthExport.unsupportedVersion',
            );
          } else {
            expect(catchPortableCode(() => exportApi.inspectMasterBackup(futureText))).toBe(
              'error.stealthExport.unsupportedVersion',
            );
          }

          // Arbitrary text never throws in detection helpers.
          expect(() => exportApi.detectStealthExportFormat(junkStr)).not.toThrow();
          expect(() => exportApi.isUnsupportedStealthExportVersion(junkStr)).not.toThrow();

          // 2. Hostile v1 headers fail synchronously in inspectPaymentKeys / inspectMasterBackup / validateKeystoreEnvelope.
          const archiveClone = structuredClone(baseArchive);
          const masterClone = structuredClone(baseMaster);
          const keystoreClone = structuredClone(baseKeystore);
          const archKdf = archiveClone['kdf'] as Record<string, unknown>;
          const mastKdf = masterClone['kdf'] as Record<string, unknown>;
          const ksKdf = keystoreClone.kdfParams as Record<string, unknown>;

          let archiveText: string;
          let masterText: string;
          let keystoreText: string;

          switch (hostileCase) {
            case 'badN':
              archKdf['N'] = badN;
              mastKdf['N'] = badN;
              ksKdf['N'] = badN;
              archiveText = JSON.stringify(archiveClone);
              masterText = JSON.stringify(masterClone);
              keystoreText = JSON.stringify(keystoreClone);
              break;
            case 'badR':
              archKdf['r'] = 9;
              mastKdf['r'] = 0;
              ksKdf['r'] = 9;
              archiveText = JSON.stringify(archiveClone);
              masterText = JSON.stringify(masterClone);
              keystoreText = JSON.stringify(keystoreClone);
              break;
            case 'badP':
              archKdf['p'] = 3;
              mastKdf['p'] = 0;
              ksKdf['p'] = 3;
              archiveText = JSON.stringify(archiveClone);
              masterText = JSON.stringify(masterClone);
              keystoreText = JSON.stringify(keystoreClone);
              break;
            case 'badSalt':
              archKdf['salt'] = '0x1234';
              mastKdf['salt'] = `0x${'AB'.repeat(16)}`;
              ksKdf['salt'] = '1234';
              archiveText = JSON.stringify(archiveClone);
              masterText = JSON.stringify(masterClone);
              keystoreText = JSON.stringify(keystoreClone);
              break;
            case 'badIv':
              (archiveClone['cipher'] as Record<string, unknown>)['iv'] = '0x1122';
              (masterClone['cipher'] as Record<string, unknown>)['iv'] = '0x1122';
              keystoreClone.iv = '1122';
              archiveText = JSON.stringify(archiveClone);
              masterText = JSON.stringify(masterClone);
              keystoreText = JSON.stringify(keystoreClone);
              break;
            case 'badCtLen':
              archiveClone['ciphertext'] = `${String(archiveClone['ciphertext'])}00`;
              masterClone['ciphertext'] = String(masterClone['ciphertext']).slice(0, -2);
              keystoreClone.ciphertext = 'ef'.repeat(10);
              archiveText = JSON.stringify(archiveClone);
              masterText = JSON.stringify(masterClone);
              keystoreText = JSON.stringify(keystoreClone);
              break;
            case 'singleCountMismatch':
              archiveClone['scope'] = 'single';
              masterClone['derivation'] = 'wrong-derivation';
              keystoreClone.v = 2;
              archiveText = JSON.stringify(archiveClone);
              masterText = JSON.stringify(masterClone);
              keystoreText = JSON.stringify(keystoreClone);
              break;
            case 'chainMismatch': {
              const payments = archiveClone['payments'] as Record<string, unknown>[];
              payments[0]!['chainId'] = 1;
              masterClone['metaAddress'] = String(masterClone['metaAddress']).slice(0, -2) + '00';
              keystoreClone.cipher = 'AES-128-GCM';
              archiveText = JSON.stringify(archiveClone);
              masterText = JSON.stringify(masterClone);
              keystoreText = JSON.stringify(keystoreClone);
              break;
            }
            case 'unsortedPayments': {
              const payments = archiveClone['payments'] as Record<string, unknown>[];
              archiveClone['payments'] = [...payments].reverse();
              masterClone['schemeId'] = 2;
              keystoreClone.kdf = 'pbkdf2';
              archiveText = JSON.stringify(archiveClone);
              masterText = JSON.stringify(masterClone);
              keystoreText = JSON.stringify(keystoreClone);
              break;
            }
            case 'nonAscii':
              archiveText = `${JSON.stringify(archiveClone)}\u00e9`;
              masterText = `${JSON.stringify(masterClone)}\u00e9`;
              keystoreText = `${JSON.stringify(keystoreClone)}\u00e9`;
              break;
            case 'duplicateKey':
              archiveText = `{"version":1,${JSON.stringify(archiveClone).slice(1)}`;
              masterText = `{"version":1,${JSON.stringify(masterClone).slice(1)}`;
              keystoreText = `{"v":1,${JSON.stringify(keystoreClone).slice(1)}`;
              break;
            case 'protoKey':
              archiveText = `{"__proto__":{},${JSON.stringify(archiveClone).slice(1)}`;
              masterText = `{"__proto__":{},${JSON.stringify(masterClone).slice(1)}`;
              keystoreText = `{"__proto__":{},${JSON.stringify(keystoreClone).slice(1)}`;
              break;
            case 'oversized':
              archiveText = `${JSON.stringify(archiveClone)}${' '.repeat(exportApi.STEALTH_EXPORT_LIMITS.keypairFileBytes + 1)}`;
              masterText = `${JSON.stringify(masterClone)}${' '.repeat(exportApi.STEALTH_EXPORT_LIMITS.masterFileBytes + 1)}`;
              keystoreText = `${JSON.stringify(keystoreClone)}${' '.repeat(keystoreApi.MAX_KEYSTORE_BYTES + 1)}`;
              break;
          }

          expect(catchPortableCode(() => exportApi.inspectPaymentKeys(archiveText))).not.toBe('NO_THROW');
          expect(catchPortableCode(() => exportApi.inspectMasterBackup(masterText))).not.toBe('NO_THROW');
          expect(catchPortableCode(() => keystoreApi.validateKeystoreEnvelope(keystoreText))).not.toBe('NO_THROW');
          expect(catchPortableCode(() => exportApi.parsePublicRecord(JSON.stringify({ ...basePub, version: ver })))).toBe(
            'error.stealthExport.unsupportedVersion',
          );
        },
      ),
      { numRuns: RUNS, seed: 0xc01000b },
    );
  }, TEST_TIMEOUT_MS);

  it('(P10) validateReconciliationRecord and reconciliation-amounts reject unsupported fields, out-of-range amounts, invalid hashes, and scope tampering', () => {
    const arbHexLower = (byteLen: number): fc.Arbitrary<string> =>
      fc.uint8Array({ minLength: byteLen, maxLength: byteLen }).map((b) => `0x${bytesToHex(b)}`);
    const arbSellerId = fc.uint8Array({ minLength: 32, maxLength: 32 }).map((b) => bytesToHex(b));

    const arbValidRecord = fc
      .record({
        sellerKeyId: arbSellerId,
        chainId: fc.integer({ min: 1, max: 1_000_000 }),
        txHash: arbHexLower(32),
        blockNumber: fc.bigInt({ min: 0n, max: 9_999_999_999n }),
        blockHash: arbHexLower(32),
        logIndex: fc.integer({ min: 0, max: 10_000 }),
        stealthAddress: arbHexLower(20),
        isNative: fc.boolean(),
        tokenAddr: arbHexLower(20),
        amount: fc.bigInt({ min: 1n, max: MAX_UINT256 }),
        viewTagMatched: fc.boolean(),
        invoiceDigest: fc.option(arbHexLower(32), { nil: undefined }),
        blockTimestamp: fc.option(fc.integer({ min: 0, max: 4_000_000_000 }), { nil: undefined }),
        recordedAt: fc.integer({ min: 1, max: 8_640_000_000_000_000 }),
        status: fc.constantFrom<ReconciliationRecord['evidenceStatus']>(
          'verified-at-scan',
          'pending-at-scan',
          'unverified-at-scan',
          'invalidated-after-reorg',
        ),
        lateAccepted: fc.boolean(),
      })
      .map((r): ReconciliationRecord => {
        const asset = r.isNative ? 'native' : r.tokenAddr;
        const evidenceSource: ReconciliationRecord['evidenceSource'] =
          r.status === 'verified-at-scan'
            ? 'verified-router-scan'
            : r.status === 'pending-at-scan'
              ? 'router-scan-candidate'
              : 'verified-router-scan';
        const includeLate =
          r.lateAccepted &&
          r.invoiceDigest !== undefined &&
          r.blockTimestamp !== undefined &&
          evidenceSource === 'verified-router-scan';
        return {
          version: 1,
          id: `${r.sellerKeyId}:${String(r.chainId)}:${r.txHash}:${r.stealthAddress}:${r.blockHash}:${String(r.logIndex)}`,
          sellerKeyId: r.sellerKeyId,
          chainId: r.chainId,
          transactionHash: r.txHash,
          blockNumber: r.blockNumber.toString(),
          blockHash: r.blockHash,
          ...(r.blockTimestamp === undefined ? {} : { blockTimestamp: String(r.blockTimestamp) }),
          logIndex: r.logIndex,
          stealthAddress: r.stealthAddress,
          asset,
          amountMinorUnits: r.amount.toString(),
          viewTagMatched: r.viewTagMatched,
          ...(r.invoiceDigest === undefined ? {} : { invoiceDigest: r.invoiceDigest }),
          recordedAt: r.recordedAt,
          evidenceStatus: r.status,
          ...(includeLate ? { lateAcceptedAt: r.recordedAt } : {}),
          evidenceSource,
        };
      });

    const arbBadAmount = fc.constantFrom('0', '01', '-1', '1e3', '1.5', (MAX_UINT256 + 1n).toString(), '');
    const arbMutationKind = fc.constantFrom(
      'unsupportedField',
      'badAmount',
      'upperTxHash',
      'shortBlockHash',
      'badSellerKeyId',
      'badStealthUpper',
      'badAsset',
      'badInvoiceDigest',
      'scopeChainTamper',
      'scopeIdTamper',
      'zeroChainId',
      'sourceStatusMismatch',
      'lateWithoutDigest',
    );

    fc.assert(
      fc.property(arbValidRecord, arbBadAmount, arbMutationKind, (rec, badAmount, mutation) => {
        const validated = reconApi.validateReconciliationRecord(rec);
        expect(validated).toEqual(rec);

        const exported = reconApi.exportReconciliationLedger([rec]);
        const strictReparsed = parseStrictJson(exported) as { version: number; records: unknown[] };
        expect(strictReparsed.version).toBe(1);
        expect(catchPortableCode(() => reconApi.validateReconciliationRecord(strictReparsed.records[0]))).toBe(
          'error.reconciliationLedger.aLocalLedgerEntryIsNotAnObject',
        );
        const reparsed = JSON.parse(exported) as { version: number; records: unknown[] };
        expect(reconApi.validateReconciliationRecord(reparsed.records[0])).toEqual(rec);

        // Apply adversarial mutation and verify validateReconciliationRecord fails closed.
        const mutated: Record<string, unknown> = { ...rec };
        switch (mutation) {
          case 'unsupportedField':
            mutated['provenance'] = 'live-scan';
            break;
          case 'badAmount':
            mutated['amountMinorUnits'] = badAmount;
            break;
          case 'upperTxHash':
            mutated['transactionHash'] = `0x${rec.transactionHash.slice(2).toUpperCase()}`;
            break;
          case 'shortBlockHash':
            mutated['blockHash'] = rec.blockHash.slice(0, -2);
            break;
          case 'badSellerKeyId':
            mutated['sellerKeyId'] = 'z'.repeat(64);
            break;
          case 'badStealthUpper':
            mutated['stealthAddress'] = `0x${rec.stealthAddress.slice(2).toUpperCase()}`;
            break;
          case 'badAsset':
            mutated['asset'] = 'USDC';
            break;
          case 'badInvoiceDigest':
            mutated['invoiceDigest'] = '0x1234';
            break;
          case 'scopeChainTamper':
            mutated['chainId'] = rec.chainId + 1;
            break;
          case 'scopeIdTamper':
            mutated['id'] = `tampered:${rec.id}`;
            break;
          case 'zeroChainId':
            mutated['chainId'] = 0;
            break;
          case 'sourceStatusMismatch':
            mutated['evidenceStatus'] = 'verified-at-scan';
            mutated['evidenceSource'] = 'router-scan-candidate';
            break;
          case 'lateWithoutDigest':
            delete mutated['invoiceDigest'];
            mutated['lateAcceptedAt'] = 12345;
            break;
        }
        expect(catchPortableCode(() => reconApi.validateReconciliationRecord(mutated))).not.toBe('NO_THROW');

        // Scope tampering & conflicting transaction checks in reconciliation-amounts.
        const scope = { sellerKeyId: rec.sellerKeyId, chainId: rec.chainId };
        const invoiceDigest = rec.invoiceDigest ?? `0x${'ab'.repeat(32)}`;
        const invoice: RegisteredInvoice = {
          version: 1,
          invoiceDigest,
          nonce: '12'.repeat(16),
          chainId: rec.chainId,
          asset: rec.asset,
          expectedNetMinorUnits: rec.amountMinorUnits,
          createdAt: 1,
          expiresAt: 4_102_444_800,
          registeredAt: rec.recordedAt,
        };
        const liveRec: VaultRecord = {
          ...rec,
          invoiceDigest,
          evidenceStatus: 'verified-at-scan',
          evidenceSource: 'verified-router-scan',
          provenance: 'live-scan',
          ...(rec.blockTimestamp === undefined ? {} : { blockTimestamp: rec.blockTimestamp }),
        };
        // Foreign scope (different chainId from invoice) fails closed to unavailable; foreign-seller scope excludes records.
        const foreignChainScope = { sellerKeyId: rec.sellerKeyId, chainId: rec.chainId + 1 };
        expect(summarizeInvoicePayments(invoice, [liveRec], foreignChainScope)).toEqual({ kind: 'unavailable' });
        const otherSeller = rec.sellerKeyId === 'f'.repeat(64) ? 'e'.repeat(64) : 'f'.repeat(64);
        expect(summarizeInvoicePayments(invoice, [liveRec], { sellerKeyId: otherSeller, chainId: rec.chainId })).toEqual({
          kind: 'unlinked',
          observedMinorUnits: '0',
          expectedMinorUnits: rec.amountMinorUnits,
          observationCount: 0,
        });
        // Conflicting duplicate of the same transactionHash fails closed to 'unavailable'.
        const conflictingCopy: VaultRecord = {
          ...liveRec,
          stealthAddress: `0x${rec.stealthAddress === `0x${'11'.repeat(20)}` ? '22'.repeat(20) : '11'.repeat(20)}`,
          amountMinorUnits: badAmount === '0' ? (BigInt(rec.amountMinorUnits) + 1n).toString() : '1',
          id: '',
        };
        const fixedConflict: VaultRecord = {
          ...conflictingCopy,
          id: `${conflictingCopy.sellerKeyId}:${String(conflictingCopy.chainId)}:${conflictingCopy.transactionHash}:${conflictingCopy.stealthAddress}:${conflictingCopy.blockHash}:${String(conflictingCopy.logIndex)}`,
        };
        expect(summarizeInvoicePayments(invoice, [liveRec, fixedConflict], scope)).toEqual({
          kind: 'unavailable',
        });
        // Invalid record inside scope fails closed to 'unavailable'.
        expect(
          summarizeInvoicePayments(invoice, [{ ...liveRec, amountMinorUnits: badAmount }], scope),
        ).toEqual({ kind: 'unavailable' });
      }),
      { numRuns: RUNS, seed: 0xc01000c },
    );
  });
});
