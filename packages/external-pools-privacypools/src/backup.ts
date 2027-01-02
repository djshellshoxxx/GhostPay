/**
 * The encrypted backup of the whole vault, which a deposit requires (D5).
 *
 * A backup is a second vault under the same passphrase, the seal, which holds only the bundle of the vault's records: one
 * record, or several of {@link CHUNK} bytes for a large vault.
 * Without the passphrase the file shows its size and scrypt parameters, not the record names: those are hashes of note
 * ids and depositing addresses, which anyone could match against the pool's public list. No record can be removed, added
 * or swapped without the passphrase, and nothing is restored unless the whole file opens. A backup is only counted once
 * it has been restored into scratch memory and compared with the vault it came from.
 */
import { MemoryVaultStorage, Vault, fail, type VaultStorage } from '@ghostpay/external-pools';
import { sha256 } from '@noble/hashes/sha2.js';
import { bytesToHex, utf8ToBytes } from '@noble/hashes/utils.js';
import { depositIds, readAttempts } from './journal.js';
import { withVault } from './locks.js';
import { ensureRootSeed, loadRootSeed } from './seed.js';
import { assertSafePlainObject, parseSafeJson } from './validate.js';

const FORMAT = 'ghostpay-ppv1-backup';
const VERSION = 2;
const VERIFIED_ID = 'ppv1-backup-verified';
/** Bundle bytes per record. The vault checks a record's hex with a regex that overflows the stack on a very large one. */
const CHUNK = 256 * 1024;
const HEADER_KEY = 'hdr';
export const MAX_BACKUP_FILE_BYTES = 16 * 1024 * 1024;

const corrupt = (): never => fail('VAULT_CORRUPT', 'the backup file is damaged');
/** Name of record `i` of `n` in the seal. It holds the count, so none can be added or dropped unnoticed. */
export const bundleRecordId = (i: number, n: number): string => `ppv1-backup:${String(i)}:${String(n)}`;
const same = (a: Uint8Array | undefined, b: Uint8Array): boolean => a !== undefined && bytesToHex(a) === bytesToHex(b);

function json(text: string): Record<string, unknown> {
  if (typeof text !== 'string' || text.length > MAX_BACKUP_FILE_BYTES) return corrupt();
  return assertSafePlainObject(parseSafeJson(text, 'VAULT_CORRUPT', 'the backup file is damaged', 4), 'backup', 'VAULT_CORRUPT');
}

/** The sealed bundle of a backup file: the export of the seal. */
function parseFile(text: string): string {
  const { format, v, bundle, ...rest } = json(text);
  if (format !== FORMAT || v !== VERSION || typeof bundle !== 'string' || Object.keys(rest).length > 0) return corrupt();
  return bundle;
}

/** The entries of a vault bundle with the header moved last: a store cut short part way is then not a vault. */
function headerLast(bundle: string): string {
  const entries = Object.entries(assertSafePlainObject(json(bundle)['entries'], 'bundle entries', 'VAULT_CORRUPT'));
  entries.sort(([a], [b]) => Number(a === HEADER_KEY) - Number(b === HEADER_KEY));
  return JSON.stringify({ v: 1, entries: Object.fromEntries(entries) });
}

/** A fingerprint of everything this package keeps in a vault. Reading it also proves those records decrypt. */
async function contentOf(vault: Vault): Promise<string> {
  const seed = await seedDigest(vault);
  const notes = await vault.listNotes();
  const deposits = await depositIds(vault);
  const journals = await Promise.all([...deposits, ...notes.map((n) => n.noteId)].map((id) => readAttempts(vault, id)));
  const depositors = [...notes.map((n) => n.depositor), ...journals.flatMap((j) => (j.deposit === undefined ? [] : [j.deposit.depositor]))];
  const signers = await Promise.all([...new Set(depositors)].map((d) => vault.getSignerRef(d)));
  const rest = JSON.stringify({ notes, deposits, journals, signers }, (_k, v: unknown) => (typeof v === 'bigint' ? v.toString() : v));
  return bytesToHex(sha256(utf8ToBytes(`${seed === undefined ? '' : bytesToHex(seed)}|${rest}`)));
}

/** The header's scrypt parameters, so the seal is never a cheaper way to guess the passphrase than the vault itself. */
function kdfOf(bundle: string): { N: number; r: number; p: number } {
  const header = assertSafePlainObject(json(bundle)['entries'], 'bundle entries', 'VAULT_CORRUPT')[HEADER_KEY];
  const { N, r, p } = json(typeof header === 'string' ? header : corrupt());
  return typeof N === 'number' && typeof r === 'number' && typeof p === 'number' ? { N, r, p } : corrupt();
}

/** Runs `use` on a vault that exists only in memory, then wipes its copy of the key. */
async function scratch<T>(vault: Vault, use: (vault: Vault) => Promise<T>): Promise<T> {
  try {
    return await use(vault);
  } finally {
    vault.lock();
  }
}

/** Decrypts the bundle a seal holds. */
async function unseal(seal: string, passphrase: string): Promise<string> {
  const storage = new MemoryVaultStorage();
  return scratch(await Vault.importBundle(storage, seal, passphrase), async (vault) => {
    // Everything but the header must be a record of the bundle.
    const n = (await storage.keys()).length - 1;
    const decoder = new TextDecoder();
    let bundle = '';
    for (let i = 0; i < n; i++) bundle += decoder.decode((await vault.getCache(bundleRecordId(i, n))) ?? corrupt(), { stream: true });
    return bundle + decoder.decode();
  });
}

/** Opens the file, then restores into scratch memory and reads everything back. */
async function scratchRestore(text: string, passphrase: string): Promise<{ bundle: string; content: string }> {
  const bundle = await unseal(parseFile(text), passphrase);
  const content = await scratch(await Vault.importBundle(new MemoryVaultStorage(), bundle, passphrase), contentOf);
  return { bundle, content };
}

/** SHA-256 of the root seed: what a backup mark refers to, without keeping a copy of the seed around. */
async function seedDigest(vault: Vault): Promise<Uint8Array | undefined> {
  const seed = await loadRootSeed(vault);
  if (seed === undefined) return undefined;
  try {
    return seed.use((s) => sha256(s));
  } finally {
    seed.dispose();
  }
}

async function markVerified(vault: Vault): Promise<void> {
  await vault.putCache(VERIFIED_ID, (await seedDigest(vault)) ?? corrupt());
}

/** Whether a backup holding the current root seed has been restored and compared. */
export async function isBackupVerified(vault: Vault): Promise<boolean> {
  const digest = await seedDigest(vault);
  return digest !== undefined && same(await vault.getCache(VERIFIED_ID), digest);
}

/**
 * @param passphrase The vault's own passphrase.
 * @returns The backup file text, encrypted throughout. It does not count until {@link verifyBackup} accepts it.
 * @throws ExternalPoolError VAULT_BAD_PASSPHRASE if `passphrase` would not open it again.
 */
export async function exportBackup(vault: Vault, passphrase: string): Promise<string> {
  (await ensureRootSeed(vault)).dispose();
  // Under the write lock, so no note or journal write lands between two records of the snapshot.
  const bundle = await withVault(vault, () => vault.exportBundle());
  (await Vault.importBundle(new MemoryVaultStorage(), bundle, passphrase)).lock();
  return scratch(await Vault.create(new MemoryVaultStorage(), passphrase, kdfOf(bundle)), async (seal) => {
    const bytes = utf8ToBytes(bundle);
    const n = Math.ceil(bytes.length / CHUNK);
    for (let i = 0; i < n; i++) await seal.putCache(bundleRecordId(i, n), bytes.subarray(i * CHUNK, (i + 1) * CHUNK));
    const file = JSON.stringify({ format: FORMAT, v: VERSION, bundle: await seal.exportBundle() });
    // Never hand out a file that restoring would refuse.
    if (file.length > MAX_BACKUP_FILE_BYTES) return fail('NOT_SUPPORTED', 'the vault is too large for a backup file');
    return file;
  });
}

/**
 * Restores `text` (ideally read back from the file the user saved) into scratch memory, compares it with the vault and
 * records that a working backup exists.
 *
 * @throws ExternalPoolError VAULT_BAD_PASSPHRASE; VAULT_CORRUPT when damaged or behind the vault.
 */
export async function verifyBackup(vault: Vault, text: string, passphrase: string): Promise<void> {
  const { content } = await scratchRestore(text, passphrase);
  await withVault(vault, async () => {
    if (content !== (await contentOf(vault))) fail('VAULT_CORRUPT', 'the backup does not match this vault; export it again');
    await markVerified(vault);
  });
}

/**
 * Restores a backup into an empty store. Either the whole vault is restored and opened, or keys still holding a value
 * written by this call are removed (best effort without wiping unrelated keys written concurrently). Because
 * {@link VaultStorage} has no atomic compare-and-swap or cross-tab lock, this narrows rather than eliminates races
 * with another context writing concurrently (including identical ciphertexts from restoring the same backup).
 *
 * @throws ExternalPoolError VAULT_CORRUPT when the store is not empty or the file is damaged; VAULT_BAD_PASSPHRASE.
 */
export async function restoreBackup(storage: VaultStorage, text: string, passphrase: string): Promise<Vault> {
  const notEmpty = (): never => fail('VAULT_CORRUPT', 'target storage is not empty');
  const assertEmpty = async (): Promise<void> => {
    if ((await storage.keys()).length !== 0) notEmpty();
  };
  await assertEmpty();
  const { bundle } = await scratchRestore(text, passphrase);
  await assertEmpty();
  let restoring = true;
  const written = new Map<string, Set<string>>();
  const latest = new Map<string, string>();
  const record = (key: string, value: string): void => {
    const vals = written.get(key);
    if (vals === undefined) written.set(key, new Set([value]));
    else vals.add(value);
  };
  const isOwned = async (key: string): Promise<boolean> => {
    const vals = written.get(key);
    if (vals === undefined) return false;
    const current = await storage.get(key);
    return current !== undefined && vals.has(current);
  };
  const tracked: VaultStorage = {
    get: (key) => storage.get(key),
    keys: () => storage.keys(),
    set: async (key, value) => {
      if (restoring) {
        const current = await storage.get(key);
        if (current !== undefined && written.get(key)?.has(current) !== true) notEmpty();
        // Record before writing so a backend that persists then rejects still gets cleaned up on rollback.
        record(key, value);
      }
      await storage.set(key, value);
      if (restoring) {
        // Once this write succeeds, drop superseded values (e.g., an older verification mark) so a replay is not deleted.
        written.set(key, new Set([value]));
        latest.set(key, value);
      }
    },
    delete: async (key) => {
      if (restoring) {
        if (await isOwned(key)) {
          await storage.delete(key);
          written.delete(key);
          latest.delete(key);
        }
        return;
      }
      await storage.delete(key);
    },
  };
  let vault: Vault | undefined;
  try {
    vault = await Vault.importBundle(tracked, headerLast(bundle), passphrase);
    await markVerified(vault);
    if ((await storage.keys()).some((k) => !written.has(k))) notEmpty();
    for (const [key, expected] of latest) {
      if ((await storage.get(key)) !== expected) notEmpty();
    }
    return vault;
  } catch (e) {
    vault?.lock();
    for (const key of written.keys()) {
      try {
        if (await isOwned(key)) await storage.delete(key);
      } catch { /* Best-effort rollback: keep trying remaining keys without masking the original error. */ }
    }
    throw e;
  } finally {
    restoring = false;
    written.clear();
    latest.clear();
  }
}
