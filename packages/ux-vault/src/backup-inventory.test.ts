import { encodeMetaAddress, generateKeySet } from '@ghostpay/core-crypto';
import { canonicalize } from '@ghostpay/invoice-schema';
import { scryptAsync } from '@noble/hashes/scrypt.js';
import { bytesToHex, hexToBytes, utf8ToBytes } from '@noble/hashes/utils.js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  BACKUP_INVENTORY_DOMAIN,
  BACKUP_INVENTORY_FILENAME,
  BACKUP_INVENTORY_FORMAT,
  BACKUP_INVENTORY_KINDS,
  BACKUP_INVENTORY_LIMITS,
  BACKUP_INVENTORY_SCRYPT,
  BACKUP_INVENTORY_SESSION_PROFILES,
  buildInventoryEntry,
  createBackupInventory,
  createBackupInventoryApi,
  inspectBackupInventoryHeader,
  openBackupInventory,
  sealBackupInventory,
  sha256Hex,
  verifyBackupInventoryDigests,
  verifyBackupInventoryFiles,
  type BackupArtifactKind,
  type BackupInventoryDocument,
  type BackupInventoryHeader,
} from './backup-inventory.js';
import * as portable from './portable.js';
import { PortableVaultError } from './portable-errors.js';

vi.mock('@noble/hashes/scrypt.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@noble/hashes/scrypt.js')>();
  return { ...actual, scryptAsync: vi.fn(actual.scryptAsync) };
});

const kdfSpy = vi.mocked(scryptAsync);
const PASS = 'cobalt lantern cedar harbor';
const FAST_N = 1 << 14;
const CREATED_AT = '2026-12-17T07:00:00Z';

function makeMetaAddress(seedByte: number): string {
  let ctr = seedByte;
  const rng = {
    getRandomValues: <T extends ArrayBufferView | null>(out: T): T => {
      if (out !== null) {
        const view = new Uint8Array(out.buffer, out.byteOffset, out.byteLength);
        for (let i = 0; i < view.length; i++) view[i] = (ctr++ * 37 + 11) & 0xff;
      }
      return out;
    },
  };
  const ks = generateKeySet(rng);
  return encodeMetaAddress({ spendingPublicKey: ks.spendingPublicKey, viewingPublicKey: ks.viewingPublicKey });
}

const META_A = makeMetaAddress(1);
const META_B = makeMetaAddress(99);

function codeOfSync(fn: () => unknown): string {
  try {
    fn();
    return 'NO_ERROR';
  } catch (error) {
    if (error instanceof PortableVaultError) return error.code;
    return `UNEXPECTED:${(error as Error).name}:${(error as Error).message}`;
  }
}

async function codeOfAsync(fn: () => Promise<unknown>): Promise<string> {
  try {
    await fn();
    return 'NO_ERROR';
  } catch (error) {
    if (error instanceof PortableVaultError) return error.code;
    return `UNEXPECTED:${(error as Error).name}:${(error as Error).message}`;
  }
}

/** Independent writer using WebCrypto + scrypt to craft arbitrary authenticated test envelopes. */
async function craftEnvelope(
  headerOverrides: Partial<BackupInventoryHeader> & { readonly count: number },
  plaintextBytes: Uint8Array,
  passphrase = PASS,
): Promise<string> {
  const kdf = headerOverrides.kdf ?? {
    name: 'scrypt' as const,
    N: FAST_N,
    r: 1,
    p: 1,
    dkLen: 32 as const,
    salt: `0x${'11'.repeat(16)}`,
  };
  const cipher = headerOverrides.cipher ?? {
    name: 'AES-256-GCM' as const,
    iv: `0x${'22'.repeat(12)}`,
    tagLength: 128 as const,
  };
  const header: BackupInventoryHeader = {
    format: BACKUP_INVENTORY_FORMAT,
    version: 1,
    sessionProfile: headerOverrides.sessionProfile ?? 'standard',
    createdAt: headerOverrides.createdAt ?? CREATED_AT,
    count: headerOverrides.count,
    kdf,
    cipher,
  };
  const rawKey = await scryptAsync(utf8ToBytes(passphrase.normalize('NFKC')), hexToBytes(kdf.salt.slice(2)), {
    N: kdf.N,
    r: kdf.r,
    p: kdf.p,
    dkLen: 32,
    maxmem: 2 ** 29,
  });
  const key = await crypto.subtle.importKey('raw', rawKey as Uint8Array<ArrayBuffer>, { name: 'AES-GCM' }, false, ['encrypt']);
  const aad = utf8ToBytes(`${BACKUP_INVENTORY_DOMAIN}\n${canonicalize(header)}`);
  const ct = new Uint8Array(
    await crypto.subtle.encrypt(
      { name: 'AES-GCM', iv: hexToBytes(cipher.iv.slice(2)) as Uint8Array<ArrayBuffer>, additionalData: aad, tagLength: 128 },
      key,
      plaintextBytes as Uint8Array<ArrayBuffer>,
    ),
  );
  return JSON.stringify({ ...header, ciphertext: `0x${bytesToHex(ct)}` }, null, 2);
}

function sampleFiles() {
  const keystoreBytes = utf8ToBytes('{"v":1,"sample":"keystore"}');
  const masterBytes = utf8ToBytes('{"format":"ghostpay-stealth-master-v1","sample":true}');
  const reconBytes = utf8ToBytes('{"sample":"reconciliation-vault"}');
  const payJournalBytes = utf8ToBytes('{"sample":"payment-journal"}');
  const sweepJournalBytes = utf8ToBytes('{"sample":"sweep-journal"}');
  const settingsBytes = utf8ToBytes('{"sample":"settings"}');
  return { keystoreBytes, masterBytes, reconBytes, payJournalBytes, sweepJournalBytes, settingsBytes };
}

afterEach(() => {
  vi.restoreAllMocks();
  kdfSpy.mockClear();
});

describe('backup-inventory constants, exports, and factory', () => {
  it('exposes canonical format constants and re-exports through portable barrel', () => {
    expect(BACKUP_INVENTORY_FORMAT).toBe('ghostpay-backup-inventory-v1');
    expect(BACKUP_INVENTORY_DOMAIN).toBe('GhostPay.backup-inventory.v1');
    expect(BACKUP_INVENTORY_FILENAME).toBe('ghostpay-backup-inventory.json');
    expect(BACKUP_INVENTORY_SCRYPT).toEqual({ N: 1 << 17, r: 8, p: 1 });
    expect(BACKUP_INVENTORY_LIMITS.maxFileBytes).toBe(262_144);
    expect(BACKUP_INVENTORY_LIMITS.maxCiphertextBytes).toBe(130_560);
    expect(BACKUP_INVENTORY_LIMITS.minCiphertextBytes).toBe(18);
    expect(BACKUP_INVENTORY_LIMITS.maxEntries).toBe(256);
    expect(BACKUP_INVENTORY_LIMITS.maxArtifactBytes).toBe(20_971_520);
    expect(BACKUP_INVENTORY_LIMITS.maxNotesLength).toBe(280);
    expect(Object.isFrozen(BACKUP_INVENTORY_SESSION_PROFILES)).toBe(true);
    expect(Object.isFrozen(BACKUP_INVENTORY_KINDS)).toBe(true);
    expect(Object.isFrozen(BACKUP_INVENTORY_LIMITS)).toBe(true);
    expect(Object.isFrozen(BACKUP_INVENTORY_SCRYPT)).toBe(true);
    expect(Object.isFrozen(createBackupInventoryApi().BACKUP_INVENTORY_SCRYPT)).toBe(true);
    expect(BACKUP_INVENTORY_KINDS).toEqual([
      'seller-keystore-v1',
      'stealth-master-v1',
      'stealth-keypair-v1',
      'stealth-public-v1',
      'reconciliation-vault-v1',
      'tag-archive-v1',
      'payment-journal-v1',
      'sweep-journal-v1',
      'settings-exchange-v1',
    ]);
    expect(portable.BACKUP_INVENTORY_FORMAT).toBe(BACKUP_INVENTORY_FORMAT);
    expect(portable.createBackupInventoryApi).toBe(createBackupInventoryApi);
    expect(portable.sha256Hex).toBe(sha256Hex);
  });

  it('supports custom UserFacingError and displayMessage injection', () => {
    class LocalizedError extends Error {
      public constructor(public readonly descriptor: { key: string }) {
        super(`loc:${descriptor.key}`);
      }
    }
    const display = vi.fn((m: { key: string }) => `disp:${m.key}`);
    const local = createBackupInventoryApi(LocalizedError, display);
    expect(() => local.inspectBackupInventoryHeader('{')).toThrow('loc:error.stealthExport.invalidFile');
    expect(local.BACKUP_INVENTORY_FORMAT).toBe(BACKUP_INVENTORY_FORMAT);
    expect(local.BACKUP_INVENTORY_DOMAIN).toBe(BACKUP_INVENTORY_DOMAIN);
    expect(local.BACKUP_INVENTORY_FILENAME).toBe(BACKUP_INVENTORY_FILENAME);
  });
});

describe('sha256Hex', () => {
  it('computes standard SHA-256 digests including empty input and non-zero byteOffset subarrays', () => {
    expect(sha256Hex(new Uint8Array(0))).toBe('0xe3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855');
    expect(sha256Hex(utf8ToBytes('abc'))).toBe('0xba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
    const buf = utf8ToBytes('xxabcyy');
    expect(sha256Hex(buf.subarray(2, 5))).toBe('0xba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
  });

  it('rejects non-Uint8Array inputs fail closed', () => {
    for (const bad of [null, undefined, 'abc', [1, 2, 3], new Uint16Array(2), new ArrayBuffer(4)]) {
      expect(codeOfSync(() => sha256Hex(bad as unknown as Uint8Array))).toBe('error.stealthExport.invalidRecord');
    }
  });
});

describe('buildInventoryEntry', () => {
  it('builds a validated frozen entry for every artifact kind and omits undefined optional fields', () => {
    const bytes = utf8ToBytes('artifact-payload');
    for (const kind of BACKUP_INVENTORY_KINDS) {
      const entry = buildInventoryEntry({
        id: `entry.${kind}`,
        kind,
        filename: `${kind}.json`,
        bytes,
      });
      expect(Object.isFrozen(entry)).toBe(true);
      expect(entry).toEqual({
        id: `entry.${kind}`,
        kind,
        filename: `${kind}.json`,
        sha256: sha256Hex(bytes),
        byteLength: bytes.byteLength,
        required: true,
      });
      expect('chainId' in entry).toBe(false);
      expect('metaAddress' in entry).toBe(false);
    }

    const full = buildInventoryEntry({
      id: 'ks-01_a.b',
      kind: 'seller-keystore-v1',
      filename: 'ghostpay-keystore.json',
      bytes,
      required: false,
      chainId: 84532,
      metaAddress: META_A,
    });
    expect(full.required).toBe(false);
    expect(full.chainId).toBe(84532);
    expect(full.metaAddress).toBe(META_A);
  });

  it('rejects invalid ids, kinds, filenames, byte lengths, required, chainIds, and metaAddresses', () => {
    const okBytes = utf8ToBytes('x');
    const base = { id: 'a1', kind: 'seller-keystore-v1' as BackupArtifactKind, filename: 'ghostpay-keystore.json', bytes: okBytes };

    expect(codeOfSync(() => buildInventoryEntry(null as unknown as typeof base))).toBe('error.stealthExport.invalidRecord');

    for (const badId of ['', 'A1', '.lead', '-lead', '_lead', 'a b', 'a/b', 'a'.repeat(65)]) {
      expect(codeOfSync(() => buildInventoryEntry({ ...base, id: badId })), badId).toBe('error.stealthExport.invalidRecord');
    }
    expect(codeOfSync(() => buildInventoryEntry({ ...base, kind: 'unknown-v1' as BackupArtifactKind }))).toBe('error.stealthExport.invalidRecord');

    for (const badFile of [
      '',
      '.hidden',
      '-flag.json',
      '../escape.json',
      'sub/file.json',
      'sub\\file.json',
      'foo..bar.json',
      'has space.json',
      'has\ttab.json',
      'caf\u00e9.json',
      'a'.repeat(129),
    ]) {
      expect(codeOfSync(() => buildInventoryEntry({ ...base, filename: badFile })), badFile).toBe('error.stealthExport.invalidRecord');
    }

    expect(codeOfSync(() => buildInventoryEntry({ ...base, bytes: new Uint8Array(0) }))).toBe('error.stealthExport.invalidRecord');
    expect(codeOfSync(() => buildInventoryEntry({ ...base, bytes: 'not-bytes' as unknown as Uint8Array }))).toBe('error.stealthExport.invalidRecord');
    expect(codeOfSync(() => buildInventoryEntry({ ...base, bytes: new Uint8Array(BACKUP_INVENTORY_LIMITS.maxArtifactBytes + 1) }))).toBe(
      'error.stealthExport.tooLarge',
    );
    expect(codeOfSync(() => buildInventoryEntry({ ...base, required: 'yes' as unknown as boolean }))).toBe('error.stealthExport.invalidRecord');

    for (const badChain of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, Number.MAX_SAFE_INTEGER + 1]) {
      expect(codeOfSync(() => buildInventoryEntry({ ...base, chainId: badChain }))).toBe('error.stealthExport.invalidChain');
    }

    const samePubKey = META_A.slice(0, 'st:eth:0x'.length + 66) + META_A.slice('st:eth:0x'.length, 'st:eth:0x'.length + 66);
    const offCurve = `st:eth:0x02${'00'.repeat(32)}${META_A.slice('st:eth:0x'.length + 66)}`;
    for (const badMeta of [
      '',
      META_A.toUpperCase(),
      `st:eth:0x${META_A.slice('st:eth:0x'.length).toUpperCase()}`,
      META_A.slice(0, -2),
      samePubKey,
      offCurve,
    ]) {
      expect(codeOfSync(() => buildInventoryEntry({ ...base, metaAddress: badMeta })), badMeta).toBe('error.stealthExport.invalidRecord');
    }
  });
});

describe('createBackupInventory', () => {
  it('sorts entries ascending by id without mutating input and supports Date and RFC 3339 strings', () => {
    const { keystoreBytes, reconBytes } = sampleFiles();
    const e2 = buildInventoryEntry({ id: 'z-recon', kind: 'reconciliation-vault-v1', filename: 'recon.json', bytes: reconBytes, chainId: 84532 });
    const e1 = buildInventoryEntry({ id: 'a-keystore', kind: 'seller-keystore-v1', filename: 'ghostpay-keystore.json', bytes: keystoreBytes, metaAddress: META_A });
    const inputEntries = [e2, e1];

    const docFromDate = createBackupInventory({
      sessionProfile: 'tor-ephemeral',
      createdAt: new Date('2026-12-17T07:00:00.999Z'),
      entries: inputEntries,
      notes: 'Tor Browser session backup before closing tab.',
    });
    expect(inputEntries.map((e) => e.id)).toEqual(['z-recon', 'a-keystore']);
    expect(docFromDate.format).toBe(BACKUP_INVENTORY_FORMAT);
    expect(docFromDate.version).toBe(1);
    expect(docFromDate.sessionProfile).toBe('tor-ephemeral');
    expect(docFromDate.createdAt).toBe('2026-12-17T07:00:00Z');
    expect(docFromDate.entries.map((e) => e.id)).toEqual(['a-keystore', 'z-recon']);
    expect(docFromDate.notes).toBe('Tor Browser session backup before closing tab.');
    expect(Object.isFrozen(docFromDate)).toBe(true);
    expect(Object.isFrozen(docFromDate.entries)).toBe(true);

    const docFromString = createBackupInventory({
      sessionProfile: 'standard',
      createdAt: CREATED_AT,
      entries: [e1],
    });
    expect(docFromString.createdAt).toBe(CREATED_AT);
    expect('notes' in docFromString).toBe(false);
  });

  it('rejects invalid profile, timestamps, entry counts, duplicates, and notes', () => {
    const e1 = buildInventoryEntry({ id: 'a', kind: 'seller-keystore-v1', filename: 'ks.json', bytes: utf8ToBytes('1') });
    expect(codeOfSync(() => createBackupInventory(null as unknown as Parameters<typeof createBackupInventory>[0]))).toBe(
      'error.stealthExport.invalidRecord',
    );
    expect(
      codeOfSync(() => createBackupInventory({ sessionProfile: 'private' as 'standard', createdAt: CREATED_AT, entries: [e1] })),
    ).toBe('error.stealthExport.invalidRecord');

    for (const badTime of [
      new Date(Number.NaN),
      '2026-12-17T07:00:00.000Z',
      '2026-12-17T07:00:00+00:00',
      '2026-02-30T00:00:00Z',
      '2026-12-17T23:59:60Z',
      'not-a-date',
      1700000000 as unknown as string,
    ]) {
      expect(codeOfSync(() => createBackupInventory({ sessionProfile: 'standard', createdAt: badTime, entries: [e1] }))).toBe(
        'error.stealthExport.invalidTime',
      );
    }

    expect(codeOfSync(() => createBackupInventory({ sessionProfile: 'standard', createdAt: CREATED_AT, entries: [] }))).toBe(
      'error.stealthExport.invalidRecord',
    );

    const dup2 = buildInventoryEntry({ id: 'a', kind: 'stealth-master-v1', filename: 'master.json', bytes: utf8ToBytes('2') });
    expect(codeOfSync(() => createBackupInventory({ sessionProfile: 'standard', createdAt: CREATED_AT, entries: [e1, dup2] }))).toBe(
      'error.stealthExport.duplicate',
    );

    const tooMany = Array.from({ length: 257 }, (_, i) =>
      buildInventoryEntry({ id: `e${String(i).padStart(3, '0')}`, kind: 'stealth-public-v1', filename: `f${String(i)}.json`, bytes: utf8ToBytes('x') }),
    );
    expect(codeOfSync(() => createBackupInventory({ sessionProfile: 'standard', createdAt: CREATED_AT, entries: tooMany }))).toBe(
      'error.stealthExport.tooMany',
    );

    for (const badNotes of ['', 'a'.repeat(281), 'line1\nline2', 'tab\there', 'cr\rhere', 'nul\u0000', 'del\u007f', 'caf\u00e9', 123 as unknown as string]) {
      expect(codeOfSync(() => createBackupInventory({ sessionProfile: 'standard', createdAt: CREATED_AT, entries: [e1], notes: badNotes }))).toBe(
        'error.stealthExport.invalidRecord',
      );
    }
  });

  it('rejects sparse entries arrays fail closed across create, seal, and verify and enforces single-read getter discipline', async () => {
    const e1 = buildInventoryEntry({ id: 'a', kind: 'seller-keystore-v1', filename: 'ks.json', bytes: utf8ToBytes('1') });
    const holeOnly = new Array<typeof e1>(1);
    const trailingHole: typeof e1[] = [e1];
    trailingHole.length = 2;

    for (const sparse of [holeOnly, trailingHole]) {
      expect(codeOfSync(() => createBackupInventory({ sessionProfile: 'standard', createdAt: CREATED_AT, entries: sparse }))).toBe(
        'error.stealthExport.invalidRecord',
      );
      const sparseDoc: BackupInventoryDocument = {
        format: BACKUP_INVENTORY_FORMAT,
        version: 1,
        sessionProfile: 'standard',
        createdAt: CREATED_AT,
        entries: sparse,
      };
      expect(await codeOfAsync(() => sealBackupInventory(sparseDoc, { passphrase: PASS, N: FAST_N }))).toBe('error.stealthExport.invalidRecord');
      expect(codeOfSync(() => verifyBackupInventoryFiles(sparseDoc, []))).toBe('error.stealthExport.invalidRecord');
    }

    // Single-read discipline: chainId, metaAddress, and notes getters must be read at most once
    let chainReads = 0;
    let metaReads = 0;
    let notesReads = 0;
    const singleReadEntry = {
      id: 'a',
      kind: 'seller-keystore-v1' as const,
      filename: 'ks.json',
      sha256: e1.sha256,
      byteLength: e1.byteLength,
      required: true,
      get chainId(): number {
        chainReads++;
        if (chainReads > 1) throw new Error('chainId read more than once');
        return 84532;
      },
      get metaAddress(): string {
        metaReads++;
        if (metaReads > 1) throw new Error('metaAddress read more than once');
        return META_A;
      },
    };
    const singleReadDoc: BackupInventoryDocument = {
      format: BACKUP_INVENTORY_FORMAT,
      version: 1,
      sessionProfile: 'standard',
      createdAt: CREATED_AT,
      entries: [singleReadEntry],
      get notes(): string {
        notesReads++;
        if (notesReads > 1) throw new Error('notes read more than once');
        return 'read-once';
      },
    };
    const verified = verifyBackupInventoryFiles(singleReadDoc, []);
    expect(verified.status).toBe('incomplete');
    expect(chainReads).toBe(1);
    expect(metaReads).toBe(1);
    expect(notesReads).toBe(1);
  });
});

describe('sealBackupInventory, inspectBackupInventoryHeader, and openBackupInventory', () => {
  it('roundtrips encrypted inventory with exact outer key order, 2-space pretty JSON, no trailing newline, and zero-KDF header inspection', async () => {
    const { keystoreBytes, reconBytes } = sampleFiles();
    const doc = createBackupInventory({
      sessionProfile: 'tor-ephemeral',
      createdAt: CREATED_AT,
      entries: [
        buildInventoryEntry({
          id: '02-recon',
          kind: 'reconciliation-vault-v1',
          filename: 'ghostpay-reconciliation-84532.json',
          bytes: reconBytes,
          chainId: 84532,
          metaAddress: META_A,
        }),
        buildInventoryEntry({
          id: '01-keystore',
          kind: 'seller-keystore-v1',
          filename: 'ghostpay-keystore.json',
          bytes: keystoreBytes,
          metaAddress: META_A,
        }),
      ],
      notes: 'Offline cold backup set #1',
    });

    const sealed1 = await sealBackupInventory(doc, { passphrase: PASS, N: FAST_N });
    const sealed2 = await sealBackupInventory(doc, { passphrase: PASS, N: FAST_N });
    expect(sealed1).not.toBe(sealed2);
    expect(sealed1.endsWith('\n')).toBe(false);
    expect(/^[\t\n\r\x20-\x7e]*$/.test(sealed1)).toBe(true);
    expect(sealed1).not.toContain('Offline cold backup set #1');
    expect(sealed1).not.toContain('ghostpay-keystore.json');
    expect(sealed1).not.toContain(META_A);

    const parsed = JSON.parse(sealed1) as Record<string, unknown>;
    expect(Object.keys(parsed)).toEqual(['format', 'version', 'sessionProfile', 'createdAt', 'count', 'kdf', 'cipher', 'ciphertext']);
    expect(Object.keys(parsed['kdf'] as Record<string, unknown>)).toEqual(['name', 'N', 'r', 'p', 'dkLen', 'salt']);
    expect(Object.keys(parsed['cipher'] as Record<string, unknown>)).toEqual(['name', 'iv', 'tagLength']);
    expect(sealed1).toBe(JSON.stringify(parsed, null, 2));

    kdfSpy.mockClear();
    const inspected = inspectBackupInventoryHeader(sealed1);
    expect(kdfSpy).not.toHaveBeenCalled();
    expect(inspected).toEqual({
      format: BACKUP_INVENTORY_FORMAT,
      version: 1,
      sessionProfile: 'tor-ephemeral',
      createdAt: CREATED_AT,
      count: 2,
      kdf: parsed['kdf'],
      cipher: parsed['cipher'],
    });

    const opened = await openBackupInventory(sealed1, PASS);
    expect(opened.header).toEqual(inspected);
    expect(opened.document).toEqual(doc);
    expect(Object.isFrozen(opened)).toBe(true);
    expect(Object.isFrozen(opened.document)).toBe(true);
    expect(Object.isFrozen(opened.header)).toBe(true);
  });

  it('normalizes passphrases with NFKC and accepts non-default valid import KDF bounds (32-byte salt, r=4, p=2)', async () => {
    const e1 = buildInventoryEntry({ id: 'ks', kind: 'seller-keystore-v1', filename: 'ghostpay-keystore.json', bytes: utf8ToBytes('k') });
    const doc = createBackupInventory({ sessionProfile: 'standard', createdAt: CREATED_AT, entries: [e1] });

    const fullWidthPass = PASS.replace('cobalt', '\uff43\uff4f\uff42\uff41\uff4c\uff54');
    const sealed = await sealBackupInventory(doc, { passphrase: fullWidthPass, N: FAST_N });
    const opened = await openBackupInventory(sealed, PASS);
    expect(opened.document).toEqual(doc);

    const bodyBytes = utf8ToBytes(canonicalize({ entries: doc.entries }));
    const custom = await craftEnvelope(
      {
        count: 1,
        kdf: { name: 'scrypt', N: 1 << 14, r: 4, p: 2, dkLen: 32, salt: `0x${'ab'.repeat(32)}` },
      },
      bodyBytes,
      PASS,
    );
    const openedCustom = await openBackupInventory(custom, PASS);
    expect(openedCustom.document).toEqual(doc);
  });

  it('enforces passphrase strength, scrypt cost bounds, WebCrypto availability, and max sealed file size', async () => {
    const e1 = buildInventoryEntry({ id: 'ks', kind: 'seller-keystore-v1', filename: 'ghostpay-keystore.json', bytes: utf8ToBytes('k') });
    const doc = createBackupInventory({ sessionProfile: 'standard', createdAt: CREATED_AT, entries: [e1] });

    expect(await codeOfAsync(() => sealBackupInventory(doc, { passphrase: 'short', N: FAST_N }))).toBe('error.keystore.passphraseShort');
    expect(await codeOfAsync(() => sealBackupInventory(doc, { passphrase: 'passwordpassword', N: FAST_N }))).toBe('error.keystore.passphraseWeak');
    expect(await codeOfAsync(() => sealBackupInventory(doc, { passphrase: undefined as unknown as string, N: FAST_N }))).toBe(
      'error.keystore.passphraseShort',
    );
    expect(await codeOfAsync(() => sealBackupInventory(doc, null as unknown as { passphrase: string }))).toBe('error.stealthExport.invalidRecord');

    for (const badN of [1 << 13, 1 << 19, (1 << 14) + 1, 1.5, Number.NaN, null as unknown as number]) {
      expect(await codeOfAsync(() => sealBackupInventory(doc, { passphrase: PASS, N: badN }))).toBe('error.stealthExport.invalidScryptCost');
    }

    // Oversize document (> 130,560 ciphertext bytes / > 262,144 serialized bytes) must be refused BEFORE running KDF.
    const maxEntries = Array.from({ length: 256 }, (_, i) =>
      buildInventoryEntry({
        id: `${String(i).padStart(3, '0')}-${'a'.repeat(60)}`,
        kind: 'reconciliation-vault-v1',
        filename: `${String(i).padStart(3, '0')}-${'f'.repeat(119)}.json`,
        bytes: utf8ToBytes(`payload-${String(i)}`),
        chainId: 84532,
        metaAddress: META_A,
      }),
    );
    const hugeDoc = createBackupInventory({ sessionProfile: 'standard', createdAt: CREATED_AT, entries: maxEntries, notes: 'n'.repeat(280) });
    kdfSpy.mockClear();
    expect(await codeOfAsync(() => sealBackupInventory(hugeDoc, { passphrase: PASS, N: FAST_N }))).toBe('error.stealthExport.tooLarge');
    expect(kdfSpy).not.toHaveBeenCalled();

    // Missing WebCrypto checks (both seal and open must refuse before KDF)
    const validSealed = await sealBackupInventory(doc, { passphrase: PASS, N: FAST_N });
    kdfSpy.mockClear();
    const origCrypto = globalThis.crypto;
    vi.stubGlobal('crypto', {});
    try {
      expect(await codeOfAsync(() => sealBackupInventory(doc, { passphrase: PASS, N: FAST_N }))).toBe('error.stealthExport.noWebCrypto');
      expect(await codeOfAsync(() => openBackupInventory(validSealed, PASS))).toBe('error.stealthExport.noWebCrypto');
      expect(kdfSpy).not.toHaveBeenCalled();
    } finally {
      vi.stubGlobal('crypto', origCrypto);
    }
  });

  it('rejects malformed envelopes, wrong versions, duplicate keys, and out-of-bounds KDF/cipher/ciphertext BEFORE running KDF', async () => {
    const e1 = buildInventoryEntry({ id: 'ks', kind: 'seller-keystore-v1', filename: 'ghostpay-keystore.json', bytes: utf8ToBytes('k') });
    const doc = createBackupInventory({ sessionProfile: 'standard', createdAt: CREATED_AT, entries: [e1] });
    const sealed = await sealBackupInventory(doc, { passphrase: PASS, N: FAST_N });
    const base = JSON.parse(sealed) as Record<string, unknown>;
    const baseKdf = base['kdf'] as Record<string, unknown>;
    const baseCipher = base['cipher'] as Record<string, unknown>;
    kdfSpy.mockClear();

    expect(await codeOfAsync(() => openBackupInventory(`${sealed}${' '.repeat(BACKUP_INVENTORY_LIMITS.maxFileBytes)}`, PASS))).toBe(
      'error.stealthExport.tooLarge',
    );
    expect(await codeOfAsync(() => openBackupInventory(JSON.stringify({ ...base, format: 'ghostpay-backup-inventory-v2' }), PASS))).toBe(
      'error.stealthExport.unsupportedVersion',
    );
    expect(await codeOfAsync(() => openBackupInventory(JSON.stringify({ ...base, version: 2 }), PASS))).toBe(
      'error.stealthExport.unsupportedVersion',
    );
    expect(await codeOfAsync(() => openBackupInventory(JSON.stringify({ ...base, version: 0 }), PASS))).toBe(
      'error.stealthExport.unsupportedVersion',
    );

    const oversizeCiphertextEnvelope = JSON.stringify({ ...base, ciphertext: `0x${'aa'.repeat(130_561)}` });
    expect(oversizeCiphertextEnvelope.length).toBeLessThanOrEqual(BACKUP_INVENTORY_LIMITS.maxFileBytes);

    const invalidInputs: string[] = [
      '',
      '{',
      '[]',
      `\ufeff${sealed}`,
      `${sealed}\u0000`,
      `{"format":"ghostpay-backup-inventory-v1","format":"ghostpay-backup-inventory-v1",${sealed.slice(1)}`,
      `{"__proto__":{},${sealed.slice(1)}`,
      JSON.stringify({ ...base, format: 'ghostpay-stealth-master-v1' }),
      JSON.stringify({ ...base, version: '1' }),
      JSON.stringify({ ...base, extra: 1 }),
      JSON.stringify({ ...base, sessionProfile: 'ephemeral' }),
      JSON.stringify({ ...base, createdAt: '2026-02-30T00:00:00Z' }),
      JSON.stringify({ ...base, count: 0 }),
      JSON.stringify({ ...base, count: 257 }),
      JSON.stringify({ ...base, kdf: { ...baseKdf, name: 'pbkdf2' } }),
      JSON.stringify({ ...base, kdf: { ...baseKdf, N: 1 << 13 } }),
      JSON.stringify({ ...base, kdf: { ...baseKdf, N: 1 << 19 } }),
      JSON.stringify({ ...base, kdf: { ...baseKdf, N: (1 << 14) + 1 } }),
      JSON.stringify({ ...base, kdf: { ...baseKdf, r: 0 } }),
      JSON.stringify({ ...base, kdf: { ...baseKdf, r: 9 } }),
      JSON.stringify({ ...base, kdf: { ...baseKdf, p: 0 } }),
      JSON.stringify({ ...base, kdf: { ...baseKdf, p: 3 } }),
      JSON.stringify({ ...base, kdf: { ...baseKdf, dkLen: 16 } }),
      JSON.stringify({ ...base, kdf: { ...baseKdf, salt: `0x${'11'.repeat(15)}` } }),
      JSON.stringify({ ...base, kdf: { ...baseKdf, salt: `0x${'11'.repeat(65)}` } }),
      JSON.stringify({ ...base, kdf: { ...baseKdf, salt: `0x${'AA'.repeat(16)}` } }),
      JSON.stringify({ ...base, cipher: { ...baseCipher, name: 'AES-128-GCM' } }),
      JSON.stringify({ ...base, cipher: { ...baseCipher, iv: `0x${'22'.repeat(11)}` } }),
      JSON.stringify({ ...base, cipher: { ...baseCipher, iv: `0x${'22'.repeat(13)}` } }),
      JSON.stringify({ ...base, cipher: { ...baseCipher, tagLength: 96 } }),
      JSON.stringify({ ...base, ciphertext: `0x${'aa'.repeat(17)}` }),
      oversizeCiphertextEnvelope,
      JSON.stringify({ ...base, ciphertext: '0x123' }),
      JSON.stringify({ ...base, ciphertext: `0x${'AA'.repeat(32)}` }),
    ];

    for (const raw of invalidInputs) {
      expect(codeOfSync(() => inspectBackupInventoryHeader(raw)), raw.slice(0, 120)).toBe('error.stealthExport.invalidFile');
      expect(await codeOfAsync(() => openBackupInventory(raw, PASS)), raw.slice(0, 120)).toBe('error.stealthExport.invalidFile');
    }
    expect(codeOfSync(() => inspectBackupInventoryHeader(null as unknown as string))).toBe('error.stealthExport.invalidFile');
    expect(kdfSpy).not.toHaveBeenCalled();
  });

  it('produces the exact same opaque error for wrong passphrase and any header/AAD/salt/iv/ciphertext tampering', async () => {
    const e1 = buildInventoryEntry({ id: 'ks', kind: 'seller-keystore-v1', filename: 'ghostpay-keystore.json', bytes: utf8ToBytes('k') });
    const doc = createBackupInventory({ sessionProfile: 'standard', createdAt: CREATED_AT, entries: [e1] });
    const expectedError = 'error.stealthExport.wrongPassphraseOrModified';

    // Real sealBackupInventory envelope (r=8) rejects wrong passphrase and non-string passphrase opaquely
    const realSealed = await sealBackupInventory(doc, { passphrase: PASS, N: FAST_N });
    expect(await codeOfAsync(() => openBackupInventory(realSealed, 'wrong-passphrase-that-is-long'))).toBe(expectedError);
    expect(await codeOfAsync(() => openBackupInventory(realSealed, null as unknown as string))).toBe(expectedError);

    // Valid r=1 envelope exercises full 8-way header/AAD/salt/iv/ciphertext tamper matrix fast under V8 coverage
    const fastSealed = await craftEnvelope({ count: 1 }, utf8ToBytes(canonicalize({ entries: [e1] })), PASS);
    const base = JSON.parse(fastSealed) as Record<string, unknown>;
    const baseKdf = base['kdf'] as Record<string, unknown>;
    const baseCipher = base['cipher'] as Record<string, unknown>;
    const ct = base['ciphertext'] as string;
    const flipLast = (hexStr: string) => hexStr.slice(0, -1) + (hexStr.endsWith('0') ? '1' : '0');

    const tamperedCopies: Record<string, unknown>[] = [
      { ...base, sessionProfile: 'tor-ephemeral' },
      { ...base, createdAt: '2026-12-17T07:00:01Z' },
      { ...base, count: 2 },
      { ...base, kdf: { ...baseKdf, salt: flipLast(baseKdf['salt'] as string) } },
      { ...base, kdf: { ...baseKdf, r: 2 } },
      { ...base, cipher: { ...baseCipher, iv: flipLast(baseCipher['iv'] as string) } },
      { ...base, ciphertext: flipLast(ct) },
      { ...base, ciphertext: ct.slice(0, -4) }, // still >= 18 bytes
    ];

    for (const mutated of tamperedCopies) {
      expect(await codeOfAsync(() => openBackupInventory(JSON.stringify(mutated, null, 2), PASS))).toBe(expectedError);
    }
  });

  it('rejects non-canonical, count-mismatched, unsorted, duplicate, or invalid decrypted plaintext bodies', async () => {
    const e1 = buildInventoryEntry({ id: 'a', kind: 'seller-keystore-v1', filename: 'ks.json', bytes: utf8ToBytes('1') });
    const e2 = buildInventoryEntry({ id: 'b', kind: 'stealth-master-v1', filename: 'master.json', bytes: utf8ToBytes('2') });
    const validBody = { entries: [e1] };
    const canonicalStr = canonicalize(validBody);

    const badBodies: Array<{ count: number; bytes: Uint8Array }> = [
      { count: 1, bytes: utf8ToBytes(` ${canonicalStr}`) }, // non-canonical leading whitespace
      { count: 1, bytes: utf8ToBytes(JSON.stringify({ notes: 'hi', entries: [e1] })) }, // non-canonical key order
      { count: 1, bytes: utf8ToBytes(canonicalStr.replace('"a"', '"\\u0061"')) }, // non-canonical escape
      { count: 1, bytes: new Uint8Array([0xef, 0xbb, 0xbf, ...utf8ToBytes(canonicalStr)]) }, // UTF-8 BOM
      { count: 1, bytes: utf8ToBytes('{"entries":[],"extra":1}') }, // extra key
      { count: 2, bytes: utf8ToBytes(canonicalStr) }, // count mismatch
      { count: 2, bytes: utf8ToBytes(canonicalize({ entries: [e2, e1] })) }, // unsorted entries
      { count: 2, bytes: utf8ToBytes(canonicalize({ entries: [e1, e1] })) }, // duplicate id
      { count: 1, bytes: utf8ToBytes(canonicalize({ entries: [e1], notes: '' })) }, // empty notes
      { count: 1, bytes: utf8ToBytes(canonicalize({ entries: [{ ...e1, filename: '../bad.json' }] })) }, // unsafe filename
    ];

    for (const { count, bytes } of badBodies) {
      const env = await craftEnvelope({ count }, bytes, PASS);
      expect(await codeOfAsync(() => openBackupInventory(env, PASS))).toBe('error.stealthExport.invalidFile');
    }
  });

  it('wipes passphrase bytes, derived key bytes, and plaintext buffers in finally on both seal and open', async () => {
    const e1 = buildInventoryEntry({ id: 'ks', kind: 'seller-keystore-v1', filename: 'ghostpay-keystore.json', bytes: utf8ToBytes('secret-meta') });
    const doc = createBackupInventory({ sessionProfile: 'standard', createdAt: CREATED_AT, entries: [e1], notes: 'sensitive-note' });

    const origEncrypt = crypto.subtle.encrypt.bind(crypto.subtle);
    const origDecrypt = crypto.subtle.decrypt.bind(crypto.subtle);
    let capturedEncryptPlain: Uint8Array | undefined;
    let capturedDecryptPlain: Uint8Array | undefined;
    const rawDerived1 = new Uint8Array(32).fill(0x5a);
    const rawDerived2 = new Uint8Array(32).fill(0x5a);

    kdfSpy.mockResolvedValueOnce(rawDerived1).mockResolvedValueOnce(rawDerived2);
    vi.spyOn(crypto.subtle, 'encrypt').mockImplementationOnce(async (algo, key, data) => {
      capturedEncryptPlain = data as Uint8Array;
      return origEncrypt(algo, key, data);
    });

    const sealed = await sealBackupInventory(doc, { passphrase: PASS, N: FAST_N });
    const sealPassBytes = kdfSpy.mock.calls[0]?.[0] as Uint8Array;
    expect(sealPassBytes.every((b) => b === 0)).toBe(true);
    expect(rawDerived1.every((b) => b === 0)).toBe(true);
    expect(capturedEncryptPlain).toBeInstanceOf(Uint8Array);
    expect(capturedEncryptPlain!.every((b) => b === 0)).toBe(true);

    // Intercept Uint8Array returned from open decryption via TextDecoder.decode spy
    const helperDecode = (input?: AllowSharedBufferSource, opts?: TextDecodeOptions): string =>
      new TextDecoder('utf-8', { fatal: true }).decode(input, opts);
    vi.spyOn(TextDecoder.prototype, 'decode').mockImplementationOnce((input?: AllowSharedBufferSource, opts?: TextDecodeOptions) => {
      capturedDecryptPlain = input as Uint8Array;
      return helperDecode(input, opts);
    });
    vi.spyOn(crypto.subtle, 'decrypt').mockImplementationOnce((algo, key, data) => origDecrypt(algo, key, data));

    const opened = await openBackupInventory(sealed, PASS);
    expect(opened.document).toEqual(doc);
    const openPassBytes = kdfSpy.mock.calls[1]?.[0] as Uint8Array;
    expect(openPassBytes.every((b) => b === 0)).toBe(true);
    expect(rawDerived2.every((b) => b === 0)).toBe(true);
    expect(capturedDecryptPlain).toBeInstanceOf(Uint8Array);
    expect(capturedDecryptPlain!.every((b) => b === 0)).toBe(true);

    // Verify wipe also happens when encrypt rejects
    const rawDerived3 = new Uint8Array(32).fill(0x77);
    let failedEncryptPlain: Uint8Array | undefined;
    kdfSpy.mockResolvedValueOnce(rawDerived3);
    vi.spyOn(crypto.subtle, 'encrypt').mockImplementationOnce((_algo, _key, data) => {
      failedEncryptPlain = data as Uint8Array;
      return Promise.reject(new Error('synthetic encrypt failure'));
    });
    await expect(sealBackupInventory(doc, { passphrase: PASS, N: FAST_N })).rejects.toThrow('synthetic encrypt failure');
    expect((kdfSpy.mock.calls[2]?.[0] as Uint8Array).every((b) => b === 0)).toBe(true);
    expect(rawDerived3.every((b) => b === 0)).toBe(true);
    expect(failedEncryptPlain!.every((b) => b === 0)).toBe(true);

    // Verify openBackupInventory also wipes decrypted plaintext when post-decrypt validation fails
    const badEnv = await craftEnvelope({ count: 2 }, utf8ToBytes(canonicalize({ entries: [e1] })), PASS);
    let failedOpenPlain: Uint8Array | undefined;
    vi.spyOn(TextDecoder.prototype, 'decode').mockImplementationOnce((input?: AllowSharedBufferSource, opts?: TextDecodeOptions) => {
      failedOpenPlain = input as Uint8Array;
      return helperDecode(input, opts);
    });
    expect(await codeOfAsync(() => openBackupInventory(badEnv, PASS))).toBe('error.stealthExport.invalidFile');
    expect(failedOpenPlain).toBeInstanceOf(Uint8Array);
    expect(failedOpenPlain!.every((b) => b === 0)).toBe(true);

    // Verify diagnostics never echo passphrases or notes
    const leakErrors: unknown[] = [];
    for (const run of [
      () => sealBackupInventory(doc, { passphrase: 'MY_SECRET', N: FAST_N }),
      () => openBackupInventory(sealed, 'WRONG_PRIVATE_PASS_12345'),
      () => Promise.resolve().then(() => inspectBackupInventoryHeader('SECRET_FILE_BODY')),
    ]) {
      try {
        await run();
      } catch (error) {
        leakErrors.push(error);
      }
    }
    expect(leakErrors).toHaveLength(3);
    for (const err of leakErrors) {
      const text = `${String(err)} ${JSON.stringify(err)} ${(err as Error).stack ?? ''}`;
      for (const secret of ['MY_SECRET', 'WRONG_PRIVATE_PASS_12345', 'SECRET_FILE_BODY', 'sensitive-note']) {
        expect(text).not.toContain(secret);
      }
    }
  });
});

describe('verifyBackupInventoryFiles', () => {
  it('verifies a complete backup set and returns a deeply frozen result', () => {
    const { keystoreBytes, reconBytes, settingsBytes } = sampleFiles();
    const eKey = buildInventoryEntry({
      id: '01-keystore',
      kind: 'seller-keystore-v1',
      filename: 'ghostpay-keystore.json',
      bytes: keystoreBytes,
      metaAddress: META_A,
    });
    const eRecon = buildInventoryEntry({
      id: '02-recon',
      kind: 'reconciliation-vault-v1',
      filename: 'ghostpay-reconciliation-84532.json',
      bytes: reconBytes,
      chainId: 84532,
      metaAddress: META_A,
    });
    const eOpt = buildInventoryEntry({
      id: '03-settings',
      kind: 'settings-exchange-v1',
      filename: 'ghostpay-settings.json',
      bytes: settingsBytes,
      required: false,
    });
    const doc = createBackupInventory({ sessionProfile: 'tor-ephemeral', createdAt: CREATED_AT, entries: [eKey, eRecon, eOpt] });

    const res = verifyBackupInventoryFiles(
      doc,
      [
        { filename: 'ghostpay-keystore.json', bytes: keystoreBytes },
        { filename: 'ghostpay-reconciliation-84532.json', bytes: reconBytes },
      ],
      { expectedMetaAddress: META_A, expectedChainIds: [84532] },
    );

    expect(res.ok).toBe(true);
    expect(res.status).toBe('complete');
    expect(res.blockers).toEqual([]);
    expect(res.matched.map((m) => m.entry.id)).toEqual(['01-keystore', '02-recon']);
    expect(res.missing.map((e) => e.id)).toEqual(['03-settings']);
    expect(res.tampered).toEqual([]);
    expect(res.extra).toEqual([]);
    expect(Object.isFrozen(res)).toBe(true);
    expect(Object.isFrozen(res.matched)).toBe(true);
    expect(Object.isFrozen(res.missing)).toBe(true);
    expect(Object.isFrozen(res.tampered)).toBe(true);
    expect(Object.isFrozen(res.extra)).toBe(true);
    expect(Object.isFrozen(res.blockers)).toBe(true);
  });

  it('supports multiple entries with the same fixed secret-free filename via exact (filename, sha256, byteLength) matching first', () => {
    const bytesSepolia = utf8ToBytes('{"chain":11155111,"archive":"sepolia"}');
    const bytesBase = utf8ToBytes('{"chain":84532,"archive":"base-sepolia"}');
    const e1 = buildInventoryEntry({
      id: '01-sepolia',
      kind: 'stealth-keypair-v1',
      filename: 'ghostpay-stealth-keypairs.json',
      bytes: bytesSepolia,
      chainId: 11155111,
      required: false,
    });
    const e2 = buildInventoryEntry({
      id: '02-base',
      kind: 'stealth-keypair-v1',
      filename: 'ghostpay-stealth-keypairs.json',
      bytes: bytesBase,
      chainId: 84532,
      required: true,
    });
    const doc = createBackupInventory({ sessionProfile: 'standard', createdAt: CREATED_AT, entries: [e1, e2] });

    const both = verifyBackupInventoryFiles(doc, [
      { filename: e2.filename, bytes: bytesBase },
      { filename: e1.filename, bytes: bytesSepolia },
    ]);
    expect(both.ok).toBe(true);
    expect(both.matched.map((m) => m.entry.id)).toEqual([e1.id, e2.id]);
    expect(both.missing).toEqual([]);
    expect(codeOfSync(() => verifyBackupInventoryFiles(doc, [
      { filename: e2.filename, bytes: bytesBase },
      { filename: e1.filename, bytes: utf8ToBytes('unknown') },
    ]))).toBe('error.stealthExport.duplicate');

    // Providing only bytesBase matches e2 without marking e1 tampered.
    const exactSecond = verifyBackupInventoryFiles(doc, [{ filename: 'ghostpay-stealth-keypairs.json', bytes: bytesBase }]);
    expect(exactSecond.ok).toBe(true);
    expect(exactSecond.status).toBe('complete');
    expect(exactSecond.matched.map((m) => m.entry.id)).toEqual(['02-base']);
    expect(exactSecond.missing.map((e) => e.id)).toEqual(['01-sepolia']);
    expect(exactSecond.tampered).toEqual([]);

    // Providing corrupted bytes for the shared filename flags tampering and marks remaining entry missing.
    const corrupted = utf8ToBytes('{"chain":84532,"archive":"CORRUPTED"}');
    const bad = verifyBackupInventoryFiles(doc, [{ filename: 'ghostpay-stealth-keypairs.json', bytes: corrupted }]);
    expect(bad.ok).toBe(false);
    expect(bad.status).toBe('tampered');
    expect(bad.tampered).toHaveLength(1);
    expect(bad.tampered[0]?.entry.id).toBe('01-sepolia');
    expect(bad.tampered[0]?.actualSha256).toBe(sha256Hex(corrupted));
    expect(bad.missing.map((e) => e.id)).toEqual(['02-base']);
    expect(bad.blockers).toContain('tampered-artifact');
    expect(bad.blockers).toContain('missing-required-artifact');
  });

  it('detects tampered digest/length, truncated 0-byte files, missing required entries, and extra files', () => {
    const { keystoreBytes, reconBytes } = sampleFiles();
    const eKey = buildInventoryEntry({ id: '01-ks', kind: 'seller-keystore-v1', filename: 'ghostpay-keystore.json', bytes: keystoreBytes });
    const eRecon = buildInventoryEntry({ id: '02-recon', kind: 'reconciliation-vault-v1', filename: 'recon.json', bytes: reconBytes });
    const doc = createBackupInventory({ sessionProfile: 'standard', createdAt: CREATED_AT, entries: [eKey, eRecon] });

    const flipped = new Uint8Array(keystoreBytes);
    flipped[0] = (flipped[0] ?? 0) ^ 0x01;
    const extraBytes = utf8ToBytes('uninventoried-file');
    const res = verifyBackupInventoryFiles(doc, [
      { filename: 'ghostpay-keystore.json', bytes: flipped },
      { filename: 'recon.json', bytes: new Uint8Array(0) },
      { filename: 'extra-notes.txt', bytes: extraBytes },
    ]);

    expect(res.ok).toBe(false);
    expect(res.status).toBe('tampered');
    expect(res.tampered).toHaveLength(2);
    expect(res.tampered[0]).toEqual({
      entry: eKey,
      filename: 'ghostpay-keystore.json',
      expectedSha256: eKey.sha256,
      actualSha256: sha256Hex(flipped),
      expectedByteLength: keystoreBytes.byteLength,
      actualByteLength: flipped.byteLength,
    });
    expect(res.tampered[1]?.actualByteLength).toBe(0);
    expect(res.extra).toEqual([{ filename: 'extra-notes.txt', sha256: sha256Hex(extraBytes), byteLength: extraBytes.byteLength }]);
    expect(res.blockers).toEqual(['tampered-artifact']);
  });

  it('detects cross-metaAddress conflicts, expectedMetaAddress mismatches, and expectedChainIds mismatches', () => {
    const { keystoreBytes, masterBytes, reconBytes } = sampleFiles();
    const eA = buildInventoryEntry({ id: '01-a', kind: 'seller-keystore-v1', filename: 'ks-a.json', bytes: keystoreBytes, metaAddress: META_A });
    const eB = buildInventoryEntry({ id: '02-b', kind: 'stealth-master-v1', filename: 'master-b.json', bytes: masterBytes, metaAddress: META_B });
    const conflictDoc = createBackupInventory({ sessionProfile: 'standard', createdAt: CREATED_AT, entries: [eA, eB] });

    const conflict = verifyBackupInventoryFiles(conflictDoc, [
      { filename: 'ks-a.json', bytes: keystoreBytes },
      { filename: 'master-b.json', bytes: masterBytes },
    ]);
    expect(conflict.ok).toBe(false);
    expect(conflict.status).toBe('mismatched');
    expect(conflict.blockers).toEqual(['meta-address-mismatch']);

    const singleMetaDoc = createBackupInventory({
      sessionProfile: 'standard',
      createdAt: CREATED_AT,
      entries: [
        eA,
        buildInventoryEntry({ id: '02-recon', kind: 'reconciliation-vault-v1', filename: 'recon.json', bytes: reconBytes, chainId: 11155111 }),
      ],
    });
    const wrongExpectations = verifyBackupInventoryFiles(
      singleMetaDoc,
      [
        { filename: 'ks-a.json', bytes: keystoreBytes },
        { filename: 'recon.json', bytes: reconBytes },
      ],
      { expectedMetaAddress: META_B, expectedChainIds: [84532] },
    );
    expect(wrongExpectations.ok).toBe(false);
    expect(wrongExpectations.status).toBe('mismatched');
    expect(wrongExpectations.blockers).toEqual(['meta-address-mismatch', 'chain-mismatch']);
  });

  it('enforces ephemeral/Tor key backup, unresolved payment journal, and unresolved sweep journal policy blockers', () => {
    const { keystoreBytes, masterBytes, reconBytes, payJournalBytes, sweepJournalBytes } = sampleFiles();
    const eRecon = buildInventoryEntry({ id: '01-recon', kind: 'reconciliation-vault-v1', filename: 'recon.json', bytes: reconBytes });
    const eKs = buildInventoryEntry({ id: '02-ks', kind: 'seller-keystore-v1', filename: 'ghostpay-keystore.json', bytes: keystoreBytes });
    const eMaster = buildInventoryEntry({ id: '02-master', kind: 'stealth-master-v1', filename: 'ghostpay-stealth-master.json', bytes: masterBytes });
    const ePay = buildInventoryEntry({ id: '03-pay', kind: 'payment-journal-v1', filename: 'payment-journal.json', bytes: payJournalBytes });
    const eSweep = buildInventoryEntry({ id: '04-sweep', kind: 'sweep-journal-v1', filename: 'sweep-journal.json', bytes: sweepJournalBytes });

    // Tor ephemeral session without any key backup -> blocked
    const torNoKeys = createBackupInventory({ sessionProfile: 'tor-ephemeral', createdAt: CREATED_AT, entries: [eRecon] });
    const r1 = verifyBackupInventoryFiles(torNoKeys, [{ filename: 'recon.json', bytes: reconBytes }], {
      hasUnresolvedPayments: true,
      hasUnresolvedSweeps: true,
    });
    expect(r1.ok).toBe(false);
    expect(r1.status).toBe('incomplete');
    expect(r1.blockers).toEqual(['missing-key-backup', 'missing-payment-journal', 'missing-sweep-journal']);

    // An optional standard-profile setting cannot relax the ephemeral recovery requirement.
    const rOverride = verifyBackupInventoryFiles(torNoKeys, [{ filename: 'recon.json', bytes: reconBytes }], {
      requireKeyBackup: false,
    });
    expect(rOverride.ok).toBe(false);
    expect(rOverride.blockers).toEqual(['missing-key-backup']);

    // Standard session defaults requireKeyBackup to false, but respects requireKeyBackup: true
    const stdNoKeys = createBackupInventory({ sessionProfile: 'standard', createdAt: CREATED_AT, entries: [eRecon] });
    expect(verifyBackupInventoryFiles(stdNoKeys, [{ filename: 'recon.json', bytes: reconBytes }]).ok).toBe(true);
    const stdReqKeys = verifyBackupInventoryFiles(stdNoKeys, [{ filename: 'recon.json', bytes: reconBytes }], { requireKeyBackup: true });
    expect(stdReqKeys.ok).toBe(false);
    expect(stdReqKeys.blockers).toEqual(['missing-key-backup']);

    // stealth-master-v1 satisfies key backup requirement, and journals satisfy unresolved flags
    const torComplete = createBackupInventory({
      sessionProfile: 'tor-ephemeral',
      createdAt: CREATED_AT,
      entries: [eRecon, eMaster, ePay, eSweep],
    });
    const rComplete = verifyBackupInventoryFiles(
      torComplete,
      [
        { filename: 'recon.json', bytes: reconBytes },
        { filename: 'ghostpay-stealth-master.json', bytes: masterBytes },
        { filename: 'payment-journal.json', bytes: payJournalBytes },
        { filename: 'sweep-journal.json', bytes: sweepJournalBytes },
      ],
      { hasUnresolvedPayments: true, hasUnresolvedSweeps: true },
    );
    expect(rComplete.ok).toBe(true);
    expect(rComplete.status).toBe('complete');
    expect(rComplete.blockers).toEqual([]);

    // Tampered keystore still triggers BOTH tampered-artifact and missing-key-backup
    const torTamperedKey = createBackupInventory({ sessionProfile: 'tor-ephemeral', createdAt: CREATED_AT, entries: [eKs] });
    const badKey = new Uint8Array(keystoreBytes);
    badKey[0] = (badKey[0] ?? 0) ^ 0xff;
    const rTamperedKey = verifyBackupInventoryFiles(torTamperedKey, [{ filename: 'ghostpay-keystore.json', bytes: badKey }]);
    expect(rTamperedKey.ok).toBe(false);
    expect(rTamperedKey.status).toBe('tampered');
    expect(rTamperedKey.blockers).toEqual(['tampered-artifact', 'missing-key-backup']);
  });

  it('rejects duplicate filenames, oversize files, unsafe filenames, and invalid options fail closed', () => {
    const bytes = utf8ToBytes('ok');
    const e1 = buildInventoryEntry({ id: 'a', kind: 'seller-keystore-v1', filename: 'ks.json', bytes });
    const doc = createBackupInventory({ sessionProfile: 'standard', createdAt: CREATED_AT, entries: [e1] });

    expect(
      codeOfSync(() =>
        verifyBackupInventoryFiles(doc, [
          { filename: 'ks.json', bytes },
          { filename: 'ks.json', bytes },
        ]),
      ),
    ).toBe('error.stealthExport.duplicate');

    expect(
      codeOfSync(() =>
        verifyBackupInventoryFiles(doc, [{ filename: 'ks.json', bytes: new Uint8Array(BACKUP_INVENTORY_LIMITS.maxArtifactBytes + 1) }]),
      ),
    ).toBe('error.stealthExport.tooLarge');

    for (const unsafe of ['../ks.json', 'dir/ks.json', 'dir\\ks.json', 'a..b.json', '.ks.json', 'ks .json', '']) {
      expect(codeOfSync(() => verifyBackupInventoryFiles(doc, [{ filename: unsafe, bytes }])), unsafe).toBe('error.stealthExport.invalidRecord');
    }

    expect(codeOfSync(() => verifyBackupInventoryFiles(doc, 'not-array' as unknown as []))).toBe('error.stealthExport.invalidRecord');
    expect(codeOfSync(() => verifyBackupInventoryFiles(doc, [{ filename: 'ks.json', bytes: 'x' as unknown as Uint8Array }]))).toBe(
      'error.stealthExport.invalidRecord',
    );
    expect(codeOfSync(() => verifyBackupInventoryFiles(doc, [], { expectedMetaAddress: 'bad-meta' }))).toBe('error.stealthExport.invalidRecord');
    expect(codeOfSync(() => verifyBackupInventoryFiles(doc, [], { expectedChainIds: [0] }))).toBe('error.stealthExport.invalidChain');
    expect(codeOfSync(() => verifyBackupInventoryFiles(doc, [], { expectedChainIds: '84532' as unknown as number[] }))).toBe(
      'error.stealthExport.invalidChain',
    );
    expect(codeOfSync(() => verifyBackupInventoryFiles(doc, [], { requireKeyBackup: 'yes' as unknown as boolean }))).toBe(
      'error.stealthExport.invalidRecord',
    );
    expect(codeOfSync(() => verifyBackupInventoryFiles(doc, [], { hasUnresolvedPayments: 1 as unknown as boolean }))).toBe(
      'error.stealthExport.invalidRecord',
    );
    expect(codeOfSync(() => verifyBackupInventoryFiles(doc, [], { hasUnresolvedSweeps: 1 as unknown as boolean }))).toBe(
      'error.stealthExport.invalidRecord',
    );
    expect(codeOfSync(() => verifyBackupInventoryFiles({ ...doc, entries: [] }, []))).toBe('error.stealthExport.invalidRecord');
    expect(codeOfSync(() => verifyBackupInventoryFiles({ ...doc, entries: [{ ...e1, sha256: '0xBAD' }] }, []))).toBe(
      'error.stealthExport.invalidRecord',
    );
  });
});

describe('incremental backup selection', () => {
  it('matches locally computed digests with the same rules as the raw file path', () => {
    const file = { filename: 'ghostpay-keystore.json', bytes: utf8ToBytes('sample') };
    const entry = buildInventoryEntry({ ...file, id: 'keys', kind: 'seller-keystore-v1', metaAddress: META_A });
    const doc = createBackupInventory({ sessionProfile: 'tor-ephemeral', createdAt: CREATED_AT, entries: [entry] });
    for (const files of [[], [file], [{ ...file, bytes: new Uint8Array() }], [file, { ...file, filename: 'extra.json' }]]) {
      const digests = files.map(({ filename, bytes }) => ({ filename, sha256: sha256Hex(bytes), byteLength: bytes.length }));
      for (const options of [{}, { expectedMetaAddress: META_B }, { hasUnresolvedPayments: true }]) {
        expect(verifyBackupInventoryDigests(doc, digests, options)).toEqual(verifyBackupInventoryFiles(doc, files, options));
      }
    }
    expect(verifyBackupInventoryDigests(doc, [entry]).ok).toBe(true);
    expect(() => verifyBackupInventoryDigests(doc, [entry, entry])).toThrow();
    expect(() => verifyBackupInventoryDigests(doc, [file as never])).toThrow();
    // A claimed digest must never stand in for the bytes in the original API.
    expect(() => verifyBackupInventoryFiles(doc, [entry as never])).toThrow();
    for (const bad of [{ byteLength: -1 }, { byteLength: 20_971_521 }, { byteLength: 0.1 }, { sha256: '0xF' }, { sha256: null }]) {
      expect(() => verifyBackupInventoryDigests(doc, [{ ...entry, ...bad } as never])).toThrow();
    }
  });
});
