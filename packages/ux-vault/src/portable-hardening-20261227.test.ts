import { createCipheriv, scryptSync } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { secretScalarFromBytes, type SecretScalar } from '@ghostpay/core-crypto';
import { hexToBytes } from '@noble/hashes/utils.js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { type AddressBook, MAX_TAGS, normalizeTags } from './contacts.js';
import { mergeBooks } from './merge.js';
import {
  buildInventoryEntry,
  createStealthExportApi,
  createTagArchiveApi,
  type StealthExportAnnouncement,
  verifyBackupInventoryFiles,
} from './portable.js';
import { createInvoicePaymentSummarizer } from './reconciliation-amounts.js';
import { type RegisteredInvoice, type VaultRecord } from './reconciliation-portable.js';
import { validateBook } from './schema.js';

type C = AddressBook['contacts'][number];

const contact = (id: string, over: Partial<C> = {}): C => ({
  id,
  label: `Label ${id.slice(0, 4)}`,
  address: `0x${id.slice(0, 1).repeat(40)}`,
  network: 'eth',
  tags: [],
  note: '',
  createdAt: 100,
  updatedAt: 100,
  ...over,
});

const ID1 = '1'.repeat(32);
const ID2 = '2'.repeat(32);
const PASS = 'violet comet maple lantern';
const N = 1 << 14;

function sealArchiveBody(body: Record<string, unknown>, passphrase = PASS): Uint8Array {
  const salt = Buffer.alloc(16, 7);
  const iv = Buffer.alloc(12, 9);
  const head = Buffer.concat([Buffer.from('GPA1'), Buffer.from([1, 14, 8, 1]), salt]);
  const key = scryptSync(passphrase.normalize('NFKC'), salt, 32, { N, r: 8, p: 1, maxmem: 2 ** 29 });
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  cipher.setAAD(head);
  const ct = Buffer.concat([cipher.update(JSON.stringify(body), 'utf8'), cipher.final(), cipher.getAuthTag()]);
  return new Uint8Array(Buffer.concat([head, iv, ct]));
}

const samplePayload = (over: Record<string, unknown> = {}): Record<string, unknown> => ({
  stealthAddress: `0x${'a'.repeat(40)}`,
  announcementId: `0x${'b'.repeat(64)}:0`,
  logIndex: 0,
  clientLabel: 'Client',
  ...over,
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('contacts.normalizeTags DoS bounds', () => {
  it('rejects oversized duplicate arrays immediately and caps distinct tags at MAX_TAGS', () => {
    const hugeDupes = Array.from({ length: 100_000 }, () => 'dup');
    expect(() => normalizeTags(hugeDupes)).toThrowError(expect.objectContaining({ code: 'INVALID_INPUT' }));
    const withinDupes = Array.from({ length: MAX_TAGS * 4 }, (_, i) => (i % 2 === 0 ? 'Alpha' : 'beta'));
    expect(normalizeTags(withinDupes)).toEqual(['alpha', 'beta']);
    const tooManyDistinct = Array.from({ length: MAX_TAGS + 1 }, (_, i) => `t${String(i)}`);
    expect(() => normalizeTags(tooManyDistinct)).toThrowError(expect.objectContaining({ code: 'INVALID_INPUT' }));
  });
});

describe('mergeBooks hardening', () => {
  it('fails closed with LIMIT instead of truncating tags in all merge branches', () => {
    const localTags = Array.from({ length: 10 }, (_, i) => `l${String(i)}`);
    const incTags = Array.from({ length: 10 }, (_, i) => `i${String(i)}`);

    // Branch 1: takeIncoming
    const local1: AddressBook = { contacts: [contact(ID1, { tags: localTags, updatedAt: 100 })] };
    const inc1: AddressBook = { contacts: [contact(ID1, { tags: incTags, updatedAt: 200 })] };
    expect(() => mergeBooks(local1, inc1, { mode: 'merge', onConflict: 'newer' })).toThrowError(
      expect.objectContaining({ code: 'LIMIT' }),
    );
    expect(local1.contacts[0]?.tags).toEqual(localTags);

    // Branch 2: kept-local
    expect(() => mergeBooks(local1, inc1, { mode: 'merge', onConflict: 'local' })).toThrowError(
      expect.objectContaining({ code: 'LIMIT' }),
    );
    expect(local1.contacts[0]?.tags).toEqual(localTags);

    // Branch 3: duplicate-address
    const incDup: AddressBook = {
      contacts: [contact(ID2, { address: local1.contacts[0]!.address, tags: incTags })],
    };
    expect(() => mergeBooks(local1, incDup, { mode: 'merge' })).toThrowError(
      expect.objectContaining({ code: 'LIMIT' }),
    );
    expect(local1.contacts[0]?.tags).toEqual(localTags);
  });

  it('emits look-alike warnings on incoming updates that change identity fields, not note-only updates', () => {
    const other = contact(ID2, { address: '0xabcd000000000000000000000000000000001234', label: 'Vendor' });
    const target = contact(ID1, { address: '0x1111000000000000000000000000000000001111', label: 'Alice' });
    const local: AddressBook = { contacts: [target, other] };
    const poisoned = contact(ID1, { address: '0xabcd999999999999999999999999999999991234', label: 'Alice' });

    const r1 = mergeBooks(local, { contacts: [poisoned] }, { mode: 'merge', onConflict: 'incoming' });
    expect(r1.report.warnings).toEqual([
      expect.objectContaining({ kind: 'lookalike-address', newContactId: ID1, contactId: ID2 }),
    ]);

    const noteOnly = contact(ID1, { address: target.address, label: target.label, note: 'updated', updatedAt: 200 });
    const r2 = mergeBooks(local, { contacts: [noteOnly] }, { mode: 'merge', onConflict: 'newer' });
    expect(r2.report.warnings).toEqual([]);
  });
});

describe('schema.validateBook sparse array rejection', () => {
  it('rejects sparse contacts arrays as CORRUPT', () => {
    const sparse: unknown[] = [];
    sparse.length = 1;
    expect(() => validateBook({ contacts: sparse })).toThrowError(expect.objectContaining({ code: 'CORRUPT' }));
  });
});

describe('reconciliation-amounts snapshotting and sparse array handling', () => {
  const sellerKeyId = 'a'.repeat(64);
  const invoice: RegisteredInvoice = {
    version: 1,
    invoiceDigest: `0x${'b'.repeat(64)}`,
    nonce: 'c'.repeat(32),
    chainId: 84532,
    asset: 'native',
    expectedNetMinorUnits: '100',
    createdAt: 1_000,
    expiresAt: 2_000,
    registeredAt: 1_000_000,
  };

  it('snapshots scope fields and records.length once and rejects sparse arrays', () => {
    let keyReads = 0;
    let chainReads = 0;
    const scope = {
      get sellerKeyId(): string {
        keyReads++;
        return keyReads === 1 ? sellerKeyId : 'f'.repeat(64);
      },
      get chainId(): number {
        chainReads++;
        return chainReads === 1 ? 84532 : 1;
      },
    };
    const records: VaultRecord[] = [];
    const summarize = createInvoicePaymentSummarizer(records, scope);
    expect(keyReads).toBe(1);
    expect(chainReads).toBe(1);
    expect(summarize(invoice)).toMatchObject({ kind: 'unlinked' });

    const sparse = new Array<VaultRecord>(1);
    expect(createInvoicePaymentSummarizer(sparse, { sellerKeyId, chainId: 84532 })(invoice)).toEqual({
      kind: 'unavailable',
    });
  });
});

describe('stealth-export-portable announcement snapshotting', () => {
  it('reads each announcement field once during buildVerifiedPayment', () => {
    const vectors = JSON.parse(
      readFileSync(new URL('../../../test-vectors/stealth-export.json', import.meta.url), 'utf8'),
    ) as {
      chainId: number;
      exportedAt: string;
      seller: { spendingPrivateKey: string; viewingPrivateKey: string };
      announcements: {
        id: string;
        announcement: {
          schemeId: string;
          stealthAddress: string;
          ephemeralPublicKey: string;
          metadata: string;
          blockHash: string;
          blockNumber: string;
          logIndex: number;
          transactionHash?: string;
        };
      }[];
    };
    const a1 = vectors.announcements.find((x) => x.id === 'a1')!;
    const scalar = (hex: string): SecretScalar => secretScalarFromBytes(hexToBytes(hex.slice(2)));
    const keys = {
      spendingSecret: scalar(vectors.seller.spendingPrivateKey),
      viewingSecret: scalar(vectors.seller.viewingPrivateKey),
    };
    const reads: Record<string, number> = {
      blockNumber: 0,
      metadata: 0,
      stealthAddress: 0,
      ephemeralPublicKey: 0,
      transactionHash: 0,
      blockHash: 0,
      logIndex: 0,
    };
    const ann: StealthExportAnnouncement = {
      schemeId: 1n,
      get blockNumber(): bigint {
        reads['blockNumber'] = (reads['blockNumber'] ?? 0) + 1;
        return reads['blockNumber'] === 1 ? BigInt(a1.announcement.blockNumber) : 999n;
      },
      get metadata(): string {
        reads['metadata'] = (reads['metadata'] ?? 0) + 1;
        return reads['metadata'] === 1 ? a1.announcement.metadata : '0x00';
      },
      get stealthAddress(): string {
        reads['stealthAddress'] = (reads['stealthAddress'] ?? 0) + 1;
        return reads['stealthAddress'] === 1 ? a1.announcement.stealthAddress : `0x${'0'.repeat(40)}`;
      },
      get ephemeralPublicKey(): string {
        reads['ephemeralPublicKey'] = (reads['ephemeralPublicKey'] ?? 0) + 1;
        return reads['ephemeralPublicKey'] === 1 ? a1.announcement.ephemeralPublicKey : '0x02' + '00'.repeat(32);
      },
      get transactionHash(): string {
        reads['transactionHash'] = (reads['transactionHash'] ?? 0) + 1;
        const tx = a1.announcement.transactionHash;
        if (tx === undefined) throw new Error('missing transactionHash in fixture');
        return reads['transactionHash'] === 1 ? tx : `0x${'f'.repeat(64)}`;
      },
      get blockHash(): string {
        reads['blockHash'] = (reads['blockHash'] ?? 0) + 1;
        return reads['blockHash'] === 1 ? a1.announcement.blockHash : `0x${'f'.repeat(64)}`;
      },
      get logIndex(): number {
        reads['logIndex'] = (reads['logIndex'] ?? 0) + 1;
        return reads['logIndex'] === 1 ? a1.announcement.logIndex : 999;
      },
    };
    const api = createStealthExportApi();
    const out = api.buildVerifiedPayment({
      chainId: vectors.chainId,
      announcement: ann,
      keys,
      exportedAt: new Date(vectors.exportedAt),
    });
    expect(out.record.stealthAddress).toBe(a1.announcement.stealthAddress);
    expect(reads).toEqual({
      blockNumber: 1,
      metadata: 1,
      stealthAddress: 1,
      ephemeralPublicKey: 1,
      transactionHash: 1,
      blockHash: 1,
      logIndex: 1,
    });
  });
});

describe('tag-archive-portable hardening', () => {
  const api = createTagArchiveApi();

  it('rejects chainId 0, reversed timestamps, malformed history keys, unsafe logIndex, and invalid versions', async () => {
    const base = {
      version: 1,
      createdAt: 10,
      keyVersion: 1,
      records: [{ chainId: 1, createdAt: 10, updatedAt: 20, payload: samplePayload() }],
      history: {},
    };
    await expect(
      api.decodeArchive(
        sealArchiveBody({ ...base, records: [{ ...base.records[0]!, chainId: 0 }] }),
        PASS,
      ),
    ).rejects.toMatchObject({ code: 'error.tagArchive.invalidFile' });
    await expect(
      api.decodeArchive(
        sealArchiveBody({ ...base, records: [{ ...base.records[0]!, createdAt: 20, updatedAt: 10 }] }),
        PASS,
      ),
    ).rejects.toMatchObject({ code: 'error.tagArchive.invalidFile' });
    await expect(
      api.decodeArchive(sealArchiveBody({ ...base, history: { '01': 'opaque' } }), PASS),
    ).rejects.toMatchObject({ code: 'error.tagArchive.invalidFile' });
    await expect(
      api.decodeArchive(sealArchiveBody({ ...base, history: { '0': 'opaque' } }), PASS),
    ).rejects.toMatchObject({ code: 'error.tagArchive.invalidFile' });
    await expect(
      api.decodeArchive(
        sealArchiveBody({
          ...base,
          records: [{ ...base.records[0]!, payload: samplePayload({ logIndex: Number.MAX_SAFE_INTEGER + 1 }) }],
        }),
        PASS,
      ),
    ).rejects.toMatchObject({ code: 'error.tagArchive.invalidFile' });
    await expect(
      api.decodeArchive(sealArchiveBody({ ...base, version: 0 }), PASS),
    ).rejects.toMatchObject({ code: 'error.tagArchive.invalidFile' });
    await expect(
      api.decodeArchive(sealArchiveBody({ ...base, version: '2' }), PASS),
    ).rejects.toMatchObject({ code: 'error.tagArchive.invalidFile' });
    await expect(
      api.decodeArchive(sealArchiveBody({ ...base, version: 2 }), PASS),
    ).rejects.toMatchObject({ code: 'error.tagArchive.thisArchiveWasMadeByANewerGhostPayAndCannot' });
  });

  it('rejects sparse records arrays and missing crypto.getRandomValues in encodeArchive', async () => {
    const sparse: never[] = [];
    sparse.length = 1;
    await expect(
      api.encodeArchive({ createdAt: 1, keyVersion: 1, records: sparse, history: {} }, PASS, { N }),
    ).rejects.toMatchObject({ code: 'error.tagArchive.invalidFile' });

    vi.stubGlobal('crypto', { subtle: globalThis.crypto.subtle });
    await expect(
      api.encodeArchive({ createdAt: 1, keyVersion: 1, records: [], history: {} }, PASS, { N }),
    ).rejects.toMatchObject({ code: 'error.tagArchive.thisBrowserHasNoWebCryptoSupport' });
  });

  it('snapshots AAD bytes synchronously before awaiting KDF', async () => {
    const encoded = await api.encodeArchive({ createdAt: 1, keyVersion: 1, records: [], history: {} }, PASS, { N });
    const pending = api.decodeArchive(encoded, PASS);
    encoded[0] = 0x58;
    const decoded = await pending;
    expect(decoded.createdAt).toBe(1);
  });
});

describe('backup-inventory byteLength snapshotting', () => {
  it('snapshots bytes.byteLength in buildInventoryEntry and verifyBackupInventoryFiles', () => {
    const payload = new Uint8Array([1, 2, 3]);
    let buildReads = 0;
    Object.defineProperty(payload, 'byteLength', {
      get(): number {
        buildReads++;
        return buildReads === 1 ? 3 : 99_999_999;
      },
    });
    const entry = buildInventoryEntry({
      id: 'k1',
      kind: 'seller-keystore-v1',
      filename: 'ghostpay-seller-keystore.json',
      bytes: payload,
    });
    expect(entry.byteLength).toBe(3);

    const verifyPayload = new Uint8Array([1, 2, 3]);
    let verifyReads = 0;
    Object.defineProperty(verifyPayload, 'byteLength', {
      get(): number {
        verifyReads++;
        return verifyReads === 1 ? 3 : 99_999_999;
      },
    });
    const doc = {
      format: 'ghostpay-backup-inventory-v1' as const,
      version: 1 as const,
      sessionProfile: 'standard' as const,
      createdAt: '2026-12-27T00:00:00Z',
      entries: [entry],
    };
    const result = verifyBackupInventoryFiles(doc, [{ filename: entry.filename, bytes: verifyPayload }]);
    expect(result.ok).toBe(true);
    expect(result.matched[0]?.byteLength).toBe(3);
  });
});
