/**
 * The encrypted backup of the whole vault, which a deposit requires (D5).
 *
 * A backup is the vault's own encrypted records plus a seal: a second vault under the same passphrase holding the SHA-256
 * of those records. So a removed, added or swapped record is found even though each record would still decrypt, and
 * nothing is restored unless the whole file opens. A backup is only counted once it has been restored into scratch memory
 * and compared with the vault it came from.
 */
import { MemoryVaultStorage, Vault, fail, type VaultStorage } from '@ghostpay/external-pools';
import { sha256 } from '@noble/hashes/sha2.js';
import { bytesToHex, utf8ToBytes } from '@noble/hashes/utils.js';
import { depositIds, readAttempts } from './journal.js';
import { withVault } from './locks.js';
import { ensureRootSeed, loadRootSeed } from './seed.js';
import { assertSafePlainObject, parseSafeJson } from './validate.js';

const FORMAT = 'ghostpay-ppv1-backup';
const VERIFIED_ID = 'ppv1-backup-verified';
const DIGEST_ID = 'digest';
const HEADER_KEY = 'hdr';
const MAX_FILE = 16 * 1024 * 1024;

const corrupt = (): never => fail('VAULT_CORRUPT', 'the backup file is damaged');
const digestOf = (text: string): Uint8Array => sha256(utf8ToBytes(text));
const same = (a: Uint8Array | undefined, b: Uint8Array): boolean => a !== undefined && bytesToHex(a) === bytesToHex(b);

interface BackupFile {
  readonly bundle: string;
  readonly seal: string;
}

function json(text: string): Record<string, unknown> {
  if (typeof text !== 'string' || text.length > MAX_FILE) return corrupt();
  return assertSafePlainObject(parseSafeJson(text, 'VAULT_CORRUPT', 'the backup file is damaged', 4), 'backup', 'VAULT_CORRUPT');
}

function parseFile(text: string): BackupFile {
  const o = json(text);
  const { format, v, bundle, seal, ...rest } = o;
  if (format !== FORMAT || v !== 1 || typeof bundle !== 'string' || typeof seal !== 'string' || Object.keys(rest).length > 0) return corrupt();
  return { bundle, seal };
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
  return bytesToHex(digestOf(`${seed === undefined ? '' : bytesToHex(seed)}|${rest}`));
}

/** The header's scrypt parameters, so the seal is never a cheaper way to guess the passphrase than the vault itself. */
function kdfOf(bundle: string): { N: number; r: number; p: number } {
  const header = assertSafePlainObject(json(bundle)['entries'], 'bundle entries', 'VAULT_CORRUPT')[HEADER_KEY];
  const { N, r, p } = json(typeof header === 'string' ? header : corrupt());
  return typeof N === 'number' && typeof r === 'number' && typeof p === 'number' ? { N, r, p } : corrupt();
}

/** Checks the seal, then restores into scratch memory and reads everything back. */
async function scratchRestore(file: BackupFile, passphrase: string): Promise<Vault> {
  const seal = await Vault.importBundle(new MemoryVaultStorage(), file.seal, passphrase);
  if (!same(await seal.getCache(DIGEST_ID), digestOf(file.bundle))) return corrupt();
  const vault = await Vault.importBundle(new MemoryVaultStorage(), file.bundle, passphrase);
  await contentOf(vault);
  return vault;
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
  await Vault.importBundle(new MemoryVaultStorage(), bundle, passphrase);
  const sealStorage = new MemoryVaultStorage();
  const seal = await Vault.create(sealStorage, passphrase, kdfOf(bundle));
  await seal.putCache(DIGEST_ID, digestOf(bundle));
  return JSON.stringify({ format: FORMAT, v: 1, bundle, seal: await seal.exportBundle() });
}

/**
 * Restores `text` (ideally read back from the file the user saved) into scratch memory, compares it with the vault and
 * records that a working backup exists.
 *
 * @throws ExternalPoolError VAULT_BAD_PASSPHRASE; VAULT_CORRUPT when damaged or behind the vault.
 */
export async function verifyBackup(vault: Vault, text: string, passphrase: string): Promise<void> {
  const copy = await scratchRestore(parseFile(text), passphrase);
  await withVault(vault, async () => {
    if ((await contentOf(copy)) !== (await contentOf(vault))) fail('VAULT_CORRUPT', 'the backup does not match this vault; export it again');
    await markVerified(vault);
  });
}

/**
 * Restores a backup into an empty store. Either the whole vault is restored and opened, or the store is left empty.
 *
 * @throws ExternalPoolError VAULT_CORRUPT when the store is not empty or the file is damaged; VAULT_BAD_PASSPHRASE.
 */
export async function restoreBackup(storage: VaultStorage, text: string, passphrase: string): Promise<Vault> {
  if ((await storage.keys()).length !== 0) return fail('VAULT_CORRUPT', 'target storage is not empty');
  const file = parseFile(text);
  await scratchRestore(file, passphrase);
  try {
    const vault = await Vault.importBundle(storage, headerLast(file.bundle), passphrase);
    await markVerified(vault);
    return vault;
  } catch (e) {
    // The store was empty, so everything in it now is ours to remove.
    for (const key of await storage.keys()) await storage.delete(key);
    throw e;
  }
}
