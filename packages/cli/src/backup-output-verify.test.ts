import { afterEach, describe, expect, it, vi } from 'vitest';
import { encodeMetaAddress, parseCompressedPoint, secretScalarFromBytes } from '@ghostpay/core-crypto';
import { signerPublicKeyHex } from '@ghostpay/invoice-schema';
import { backupFromText, backupToText, createBackup, decodeBackup, defaultCryptoDeps } from '@ghostpay/ux-vault';
import { createTagArchiveApi } from '@ghostpay/ux-vault/portable';
import { keystoreApi, tagArchiveApi } from './backup-data.js';
import { allOutput, G, G2, KEY_HEX, makeIo, SIGNER, stdoutJson, type TestIo } from './fixtures.testutil.js';
import { run } from './run.js';

// Keep every other ux-vault export real; only createBackup is observable so a test can corrupt its result.
vi.mock('@ghostpay/ux-vault', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@ghostpay/ux-vault')>();
  return { ...actual, createBackup: vi.fn(actual.createBackup) };
});

const PASS = 'birch-velvet-otter-copper-archer-quartz';
const OTHER = 'larch-silver-ocean-butter-lantern-thrush';
const SPEND = `${'00'.repeat(31)}01`;
const VIEW = `${'00'.repeat(31)}02`;
const META = { metaAddress: `st:eth:0x${G}${G2}`, signer: SIGNER };
const STORE_KEYS = () => ({ spendingKey: Uint8Array.from(Buffer.from(SPEND, 'hex')), viewingKey: Uint8Array.from(Buffer.from(VIEW, 'hex')), signingKey: Uint8Array.from(Buffer.from(KEY_HEX, 'hex')) });
const CONTACT = { id: '12'.repeat(16), label: 'PRIVATE CONTACT', address: '0xabc', network: 'eth', tags: [], note: '', createdAt: 1, updatedAt: 1 };
const OUT = 'published.out';
const EXISTING = 'EXISTING FILE THAT MUST SURVIVE';
const CODE = 'BACKUP_OUTPUT_UNVERIFIED';

// These tests run the real scrypt profile several times (encrypt, verify and test-side decrypt). Hosted Windows runners
// are several times slower than Linux at it and a test then exceeds the suite's 60 s default; no assertion depends on it.
vi.setConfig({ testTimeout: 180_000 });

// vi.restoreAllMocks() does not reset vi.fn() implementations, so restore the pass-through explicitly.
const realCreateBackup = vi.mocked(createBackup).getMockImplementation() as typeof createBackup;
afterEach(() => { vi.restoreAllMocks(); vi.mocked(createBackup).mockImplementation(realCreateBackup); });

/** Flips the final ciphertext nibble: still a valid envelope, but authentication must fail. */
const flipKeystore = (text: string): string => {
  const file = JSON.parse(text) as { ciphertext: string };
  file.ciphertext = file.ciphertext.slice(0, -1) + (file.ciphertext.endsWith('0') ? '1' : '0');
  const flipped = JSON.stringify(file, null, 2);
  expect(() => keystoreApi.validateKeystoreEnvelope(flipped)).not.toThrow();
  return flipped;
};
const flipBytes = (bytes: Uint8Array): Uint8Array<ArrayBuffer> => { const copy = Uint8Array.from(bytes); copy[copy.length - 1] = (copy[copy.length - 1] as number) ^ 1; return copy; };

const corruptKeystoreEncryption = (): void => {
  const real = keystoreApi.encryptKeystore;
  vi.spyOn(keystoreApi, 'encryptKeystore').mockImplementation(async (...args) => flipKeystore(await real(...args)));
};
const corruptArchiveEncoding = (): void => {
  const real = tagArchiveApi.encodeArchive;
  vi.spyOn(tagArchiveApi, 'encodeArchive').mockImplementation(async (...args) => {
    const bytes = await real(...args);
    expect(() => tagArchiveApi.inspectArchive(flipBytes(bytes))).not.toThrow();
    return flipBytes(bytes);
  });
};
const corruptBackupCreation = (): void => {
  vi.mocked(createBackup).mockImplementation(async (...args) => flipBytes(await realCreateBackup(...args)));
};

/** A different, internally consistent seller keystore (keys 3, 4 and 9) that decrypts cleanly with OTHER. */
const otherKeystore = async (): Promise<string> => {
  const hex = (n: number): string => `${'00'.repeat(31)}${n.toString(16).padStart(2, '0')}`;
  const pub = (n: number): string => { const key = Uint8Array.from(Buffer.from(hex(n), 'hex')); const scalar = secretScalarFromBytes(key); try { return signerPublicKeyHex(scalar); } finally { scalar.fill(0); } };
  const metaAddress = encodeMetaAddress({ spendingPublicKey: parseCompressedPoint(Buffer.from(pub(3), 'hex')), viewingPublicKey: parseCompressedPoint(Buffer.from(pub(4), 'hex')) });
  const bytes = (n: number): Uint8Array => Uint8Array.from(Buffer.from(hex(n), 'hex'));
  return keystoreApi.encryptKeystore({ spendingKey: bytes(3), viewingKey: bytes(4), signingKey: bytes(9) }, { metaAddress, signer: pub(9) }, OTHER, { N: 16384 });
};

const sources = async (): Promise<{ keystore: string; archive: Uint8Array; book: string }> => ({
  keystore: await keystoreApi.encryptKeystore(STORE_KEYS(), META, PASS, { N: 16384 }),
  archive: await createTagArchiveApi().encodeArchive({ createdAt: 1, keyVersion: 1, records: [{ chainId: 8453, createdAt: 1, updatedAt: 1, payload: { stealthAddress: `0x${'ab'.repeat(20)}`, announcementId: `0x${'cd'.repeat(32)}:1`, logIndex: 1, clientLabel: 'PRIVATE CLIENT NAME' } }], history: {} }, PASS, { N: 16384 }),
  book: backupToText(await createBackup(defaultCryptoDeps(), { contacts: [CONTACT] }, 'ab'.repeat(16), PASS, 10)),
});

interface BinaryIo extends TestIo { readonly binaries: Map<string, Uint8Array> }
const binaryIo = (files: Record<string, string>, input?: Uint8Array): BinaryIo => {
  const binaries = new Map<string, Uint8Array>();
  const base = makeIo(files);
  return Object.assign(base, {
    binaries,
    readBinaryFile: (p: string) => Promise.resolve(input ?? new TextEncoder().encode(base.files.get(p) ?? '')),
    writeBinaryFile: (p: string, data: Uint8Array, o: { readonly overwrite: boolean }) => {
      if (!o.overwrite && binaries.has(p)) return Promise.reject(new Error('exists'));
      binaries.set(p, data.slice()); return Promise.resolve();
    },
  });
};
const failedWith = (io: TestIo, code: string): void => {
  expect(JSON.parse(io.err.join(''))).toMatchObject({ error: { code } });
  for (const secret of [PASS, OTHER, KEY_HEX, SPEND, VIEW, 'PRIVATE CLIENT NAME']) expect(allOutput(io)).not.toContain(secret);
  expect(io.out.join('')).toBe('');
};

const createArgs = ['backup', 'create', '--spending-key-file', 'spend', '--viewing-key-file', 'view', '--signing-key-file', 'sign', '--passphrase-file', 'pass', '--out', OUT, '--json'];
const generateArgs = ['backup', 'generate', '--passphrase-file', 'pass', '--out', OUT, '--json'];
const rekeyArgs = ['backup', 'rekey', '--in', 'backup', '--passphrase-file', 'pass', '--new-passphrase-file', 'next', '--out', OUT, '--json'];
const baseFiles = { pass: PASS, next: OTHER, spend: SPEND, view: VIEW, sign: KEY_HEX };

describe('backup output is decrypted and compared before it is published', () => {
  it('backup create refuses an undecryptable keystore and leaves any existing output untouched', async () => {
    corruptKeystoreEncryption();
    const fresh = makeIo(baseFiles);
    expect(await run(createArgs, fresh)).toBe(1);
    failedWith(fresh, CODE);
    expect(fresh.files.has(OUT)).toBe(false);
    const forced = makeIo({ ...baseFiles, [OUT]: EXISTING });
    expect(await run([...createArgs, '--force'], forced)).toBe(1);
    failedWith(forced, CODE);
    expect(forced.files.get(OUT)).toBe(EXISTING);
  });

  it('backup generate refuses an undecryptable keystore and publishes nothing', async () => {
    corruptKeystoreEncryption();
    const io = makeIo({ pass: PASS });
    expect(await run(generateArgs, io)).toBe(1);
    failedWith(io, CODE);
    expect(io.files.has(OUT)).toBe(false);
  });

  it('backup rekey refuses an undecryptable seller keystore and keeps --force output byte-identical', async () => {
    const { keystore } = await sources();
    corruptKeystoreEncryption();
    const fresh = makeIo({ ...baseFiles, backup: keystore });
    expect(await run(rekeyArgs, fresh)).toBe(1);
    failedWith(fresh, CODE);
    expect(fresh.files.has(OUT)).toBe(false);
    const forced = makeIo({ ...baseFiles, backup: keystore, [OUT]: EXISTING });
    expect(await run([...rekeyArgs, '--force'], forced)).toBe(1);
    failedWith(forced, CODE);
    expect(forced.files.get(OUT)).toBe(EXISTING);
  });

  it('backup rekey refuses an undecryptable tag archive and keeps --force output byte-identical', async () => {
    const { archive } = await sources();
    corruptArchiveEncoding();
    const fresh = binaryIo(baseFiles, archive);
    expect(await run(rekeyArgs, fresh)).toBe(1);
    failedWith(fresh, CODE);
    expect(fresh.binaries.has(OUT)).toBe(false);
    const forced = binaryIo(baseFiles, archive);
    forced.binaries.set(OUT, new TextEncoder().encode(EXISTING));
    expect(await run([...rekeyArgs, '--force'], forced)).toBe(1);
    failedWith(forced, CODE);
    expect(new TextDecoder().decode(forced.binaries.get(OUT))).toBe(EXISTING);
  });

  it('backup rekey refuses an undecryptable address book and keeps --force output byte-identical', async () => {
    const { book } = await sources();
    corruptBackupCreation();
    const fresh = makeIo({ ...baseFiles, backup: book });
    expect(await run(rekeyArgs, fresh)).toBe(1);
    failedWith(fresh, CODE);
    expect(fresh.files.has(OUT)).toBe(false);
    const forced = makeIo({ ...baseFiles, backup: book, [OUT]: EXISTING });
    expect(await run([...rekeyArgs, '--force'], forced)).toBe(1);
    failedWith(forced, CODE);
    expect(forced.files.get(OUT)).toBe(EXISTING);
  });

  it('still publishes a verified keystore from create and generate', async () => {
    const created = makeIo(baseFiles);
    expect(await run(createArgs, created)).toBe(0);
    expect(await keystoreApi.decryptKeystore(created.files.get(OUT)!, PASS)).toEqual(STORE_KEYS());
    const generated = makeIo({ pass: PASS });
    expect(await run(generateArgs, generated)).toBe(0);
    expect(stdoutJson(generated)).toMatchObject({ ok: true, generated: true, recordCount: 3 });
  });

  it('still publishes a verified rekeyed seller keystore', async () => {
    const { keystore } = await sources();
    const io = makeIo({ ...baseFiles, backup: keystore });
    expect(await run(rekeyArgs, io)).toBe(0);
    expect(await keystoreApi.decryptKeystore(io.files.get(OUT)!, OTHER)).toEqual(STORE_KEYS());
  });

  it('still publishes a verified rekeyed tag archive', async () => {
    const { archive } = await sources();
    const io = binaryIo(baseFiles, archive);
    expect(await run(rekeyArgs, io)).toBe(0);
    expect((await createTagArchiveApi().decodeArchive(io.binaries.get(OUT)!, OTHER)).records).toHaveLength(1);
  });

  it('still publishes a verified rekeyed address book', async () => {
    const { book } = await sources();
    const io = makeIo({ ...baseFiles, backup: book });
    expect(await run(rekeyArgs, io)).toBe(0);
    expect((await decodeBackup(defaultCryptoDeps(), backupFromText(io.files.get(OUT)!), OTHER)).book.contacts).toEqual([CONTACT]);
  });
});

describe('backup output that decrypts but does not match its source is not published', () => {
  it('rekey refuses a keystore holding different keys', async () => {
    const { keystore } = await sources();
    const impostor = await otherKeystore();
    vi.spyOn(keystoreApi, 'encryptKeystore').mockResolvedValue(impostor);
    const io = makeIo({ ...baseFiles, backup: keystore });
    expect(await run(rekeyArgs, io)).toBe(1);
    failedWith(io, CODE);
    expect(io.files.has(OUT)).toBe(false);
  });

  it('create refuses a keystore whose keys differ from the supplied keys', async () => {
    vi.spyOn(keystoreApi, 'encryptKeystore').mockResolvedValue(await otherKeystore());
    const io = makeIo({ ...baseFiles, pass: OTHER });
    expect(await run(createArgs, io)).toBe(1);
    failedWith(io, CODE);
    expect(io.files.has(OUT)).toBe(false);
  });

  it('rekey refuses a tag archive with a different record count', async () => {
    const { archive } = await sources();
    const real = tagArchiveApi.encodeArchive;
    vi.spyOn(tagArchiveApi, 'encodeArchive').mockImplementation((contents, ...rest) => real({ ...contents, records: [] }, ...rest));
    const io = binaryIo(baseFiles, archive);
    expect(await run(rekeyArgs, io)).toBe(1);
    failedWith(io, CODE);
    expect(io.binaries.has(OUT)).toBe(false);
  });

  it('rekey refuses an address book with a different contact count or source profile', async () => {
    const { book } = await sources();
    for (const [contacts, profile] of [[[], 'ab'.repeat(16)], [[CONTACT], 'cd'.repeat(16)]] as const) {
      vi.mocked(createBackup).mockImplementation((deps, _book, _profile, password, at) => realCreateBackup(deps, { contacts }, profile, password, at));
      const io = makeIo({ ...baseFiles, backup: book });
      expect(await run(rekeyArgs, io)).toBe(1);
      failedWith(io, CODE);
      expect(io.files.has(OUT)).toBe(false);
    }
  });
});
