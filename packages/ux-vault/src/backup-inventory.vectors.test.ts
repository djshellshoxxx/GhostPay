import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { scryptAsync } from '@noble/hashes/scrypt.js';
import { hexToBytes, utf8ToBytes } from '@noble/hashes/utils.js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  buildInventoryEntry,
  createBackupInventory,
  inspectBackupInventoryHeader,
  openBackupInventory,
  sealBackupInventory,
  type BackupInventoryDocument,
  type BackupInventoryHeader,
} from './backup-inventory.js';
import { PortableVaultError } from './portable-errors.js';

vi.mock('@noble/hashes/scrypt.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@noble/hashes/scrypt.js')>();
  return { ...actual, scryptAsync: vi.fn(actual.scryptAsync) };
});

// Frozen Spec 19 vectors, built with node:crypto only by test-vectors/generate-backup-inventory.mjs. A failure here means
// saved inventories may stop opening, or the writer no longer produces the frozen form.
interface Vectors {
  readonly valid: readonly {
    id: string; passphrase: string; openWith?: string; saltHex: string; ivHex: string; writer: boolean;
    artifacts?: Readonly<Record<string, string>>; header: BackupInventoryHeader; document: BackupInventoryDocument; file: string;
  }[];
  readonly invalid: readonly { id: string; note: string; passphrase: string; file: string; error: string; kdf: boolean }[];
}
const V = JSON.parse(readFileSync(new URL('../../../test-vectors/backup-inventory.json', import.meta.url), 'utf8')) as Vectors;
const kdfSpy = vi.mocked(scryptAsync);

async function refusalOf(fn: () => Promise<unknown>): Promise<string> {
  try {
    await fn();
    return 'NO_ERROR';
  } catch (error) {
    return error instanceof PortableVaultError ? error.code : `UNEXPECTED:${String(error)}`;
  }
}

describe('backup inventory vectors (test-vectors/backup-inventory.json)', () => {
  afterEach(() => vi.restoreAllMocks());

  it('has the expected catalogue and matches its generator', () => {
    const numbered = (prefix: string, count: number) => Array.from({ length: count }, (_, i) => `${prefix}-${String(i + 1).padStart(3, '0')}`);
    expect(V.valid.map((v) => v.id)).toEqual(numbered('inventory', 3));
    expect(V.invalid.map((v) => v.id)).toEqual(numbered('inventory-bad', 34));
    const generator = fileURLToPath(new URL('../../../test-vectors/generate-backup-inventory.mjs', import.meta.url));
    expect(() => execFileSync(process.execPath, [generator, '--check'], { stdio: 'pipe' })).not.toThrow();
  });

  it('inventory-002 is opened with a spelling that NFC alone does not reduce to the sealed key input', () => {
    const v = V.valid[1]!;
    expect(v.openWith!.normalize('NFC')).not.toBe(v.openWith!.normalize('NFKC'));
    expect(v.openWith!.normalize('NFKC')).toBe(v.passphrase.normalize('NFKC'));
  });

  for (const v of V.valid) {
    it(`${v.id} opens to the exact header and document`, async () => {
      expect(inspectBackupInventoryHeader(v.file)).toStrictEqual(v.header);
      expect(await openBackupInventory(v.file, v.openWith ?? v.passphrase)).toStrictEqual({ header: v.header, document: v.document });
    });
  }

  for (const v of V.valid.filter((x) => x.writer)) {
    it(`${v.id} is the file the codec writes for the same input, salt and IV`, async () => {
      const fixed = hexToBytes(v.saltHex + v.ivHex);
      vi.spyOn(crypto, 'getRandomValues').mockImplementation(<T extends ArrayBufferView | null>(array: T): T => {
        (array as unknown as Uint8Array).set(fixed);
        return array;
      });
      const { sessionProfile, createdAt, notes } = v.document;
      const entries = v.document.entries.map((entry) =>
        v.artifacts === undefined ? entry : buildInventoryEntry({ ...entry, bytes: utf8ToBytes(v.artifacts[entry.id]!) }),
      );
      expect(entries).toStrictEqual(v.document.entries);
      const doc = createBackupInventory({ sessionProfile, createdAt, entries: [...entries].reverse(), notes });
      expect(doc).toStrictEqual(v.document);
      // The production cost is the default: it is not passed, so a changed default shows.
      const N = v.header.kdf.N === 1 << 17 ? {} : { N: v.header.kdf.N };
      expect(await sealBackupInventory(doc, { passphrase: v.passphrase, ...N })).toBe(v.file);
    });
  }

  for (const v of V.invalid) {
    it(`${v.id} is refused: ${v.note}`, async () => {
      kdfSpy.mockClear();
      expect(await refusalOf(() => openBackupInventory(v.file, v.passphrase))).toBe(v.error);
      // Structural refusals happen before any key derivation.
      expect(kdfSpy).toHaveBeenCalledTimes(v.kdf ? 1 : 0);
    });
  }

  it('refuses a file over 262144 bytes before parsing it', async () => {
    const v = V.valid[0]!;
    const padded = v.file + ' '.repeat(262_145 - v.file.length);
    kdfSpy.mockClear();
    expect(await refusalOf(() => openBackupInventory(padded, v.passphrase))).toBe('error.stealthExport.tooLarge');
    expect(kdfSpy).not.toHaveBeenCalled();
  });
});
