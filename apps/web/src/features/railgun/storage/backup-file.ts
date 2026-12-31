import type { JournalRecord } from '@ghostpay/settlement-provider';
import type { SealContext } from '@ghostpay/settlement-railgun';
import { base64 } from '@scure/base';
import { isDocKey } from './documents';
import { RailgunVaultError, vaultFail } from './errors';
import { decodeBytes, decodeJournalRecord, encodeJournalRecord, isVersion } from './journal';
import { KDF_ITERATIONS, SALT_BYTES, TAG_KEY_BYTES, iterationsAllowed, normalizePassphrase, passphraseForUnlock, passphraseKey } from './keys';
import { IV_BYTES, backupAad, decrypt, encrypt, isBytes, parseJson, randomBytes, shape, utf8 } from './record';
import { type AppVault, type Put, coreOf, openPayload, sealPayload } from './vault';

export const RAILGUN_BACKUP_FILE_NAME = 'ghostpay-railgun-backup.json';
const FORMAT = 'ghostpay.railgun-backup/v1';
/** Largest file, in characters. The text of a file is ASCII. */
const MAX_CHARS = 8 * 1024 * 1024;

export interface RailgunBackupFacts {
  /** The 0zk address the backup belongs to. */
  readonly address: string;
  /** Sequence of the inventory in the vault. An app that already used a higher one must not trust the file. */
  readonly sequence: number;
}

/** Documents that move to another device. How the vault began, the profile and the check of the recovery words belong to one device. */
const isBackupDoc = (key: unknown): boolean => isDocKey(key) && key !== 'origin' && key !== 'profile' && key !== 'backup-confirmation';
/** What the payload of `r` was sealed for: `sealedFor` when a later write kept the payload. */
const contextOf = (r: JournalRecord): SealContext => ({ intentDigest: r.intentDigest, version: r.sealedFor?.version ?? r.version, state: r.sealedFor?.state ?? r.state });

/**
 * The backup file: inventory, journal, submissions and invoice links, encrypted with a passphrase of its own. It holds no
 * recovery words and no key that opens data: both the words and this file are needed on a new device. The key of the payment
 * tags is inside, because a new vault could not notice a repeated payment without it. Payloads leave the vault opened,
 * because the seal key does not leave it. One that does not open is kept as it is.
 * @throws RailgunVaultError `weak-passphrase`, `locked`, `unavailable`, or `write-failed` for bad facts or a file over 8 MiB.
 */
export async function exportRailgunBackup(vault: AppVault, passphrase: string, { address, sequence }: RailgunBackupFacts): Promise<string> {
  const pass = normalizePassphrase(passphrase) ?? vaultFail('weak-passphrase');
  if (typeof address !== 'string' || address === '' || !isVersion(sequence)) vaultFail('write-failed');
  const core = coreOf(vault);
  const [records, docs] = await core.after(() => [core.list('journal'), core.list('docs').filter((d) => isBackupDoc(d.key))]);
  const journal = await Promise.all(records.map(async ({ value }) => {
    const r = decodeJournalRecord(value);
    const plain = await openPayload(core, r.payload, contextOf(r)).catch((e: unknown) => {
      if ((e as RailgunVaultError).code === 'corrupt') return null;
      throw e;
    });
    return { opened: plain !== null, record: encodeJournalRecord(plain === null ? r : { ...r, payload: plain }) };
  }));
  const salt = randomBytes(SALT_BYTES);
  const saltText = base64.encode(salt);
  const plain = utf8(JSON.stringify({ address, sequence, contentKey: base64.encode(await core.tagKey()), journal, docs: docs.map((d) => [d.key, d.value]) }));
  if (plain.length > MAX_CHARS) vaultFail('write-failed');
  const { iv, ct } = await encrypt(await passphraseKey(pass, salt, KDF_ITERATIONS), plain, backupAad(KDF_ITERATIONS, saltText));
  const file = JSON.stringify({ format: FORMAT, iter: KDF_ITERATIONS, salt: saltText, iv: base64.encode(iv), ct: base64.encode(ct) });
  return file.length > MAX_CHARS ? vaultFail('write-failed') : file;
}

/** Opens the file. All bounds are checked before a key is derived. */
async function openFile(file: string, passphrase: string): Promise<unknown> {
  const f = typeof file === 'string' && file.length <= MAX_CHARS ? parseJson(utf8(file)) : null;
  const format = (f as { readonly format?: unknown } | null)?.format;
  if (typeof format === 'string' && /^ghostpay\.railgun-backup\/v([2-9]|[1-9][0-9]+)$/.test(format)) vaultFail('newer-version');
  const h = shape(f, ['format', 'iter', 'salt', 'iv', 'ct']);
  if (h === null || format !== FORMAT || !iterationsAllowed(h.iter) || typeof h.salt !== 'string') return vaultFail('corrupt');
  const [salt, iv, ct] = [decodeBytes(h.salt), decodeBytes(h.iv), decodeBytes(h.ct)];
  if (!isBytes(salt, SALT_BYTES) || !isBytes(iv, IV_BYTES) || ct.length === 0) return vaultFail('corrupt');
  const pass = passphraseForUnlock(passphrase) ?? vaultFail('wrong-passphrase');
  const plain = await decrypt(await passphraseKey(pass, salt, h.iter), iv, ct, backupAad(h.iter, h.salt));
  return parseJson(plain ?? vaultFail('wrong-passphrase'));
}

/**
 * Puts a backup of the wallet `address` into a new vault. Payloads are sealed again with the key of this vault. Payments
 * made after the file are not in it and nothing here can name them, so the vault then counts as rolled back until
 * `acceptFreshness`. Call this before `contentKeySecret()`: the provider needs the key that comes with the file.
 * @throws RailgunVaultError `corrupt`, `newer-version`, `wrong-passphrase` (which a changed file also gives), `unavailable`
 *   when the browser did not finish the decryption, `conflict` for the backup of another address, `vault-exists` when the
 *   vault holds more than its profile and backup confirmation, or `contentKeySecret()` was called since it was opened.
 *   After any of these the vault is as before. Otherwise a write failure, which latches as usual.
 */
export async function importRailgunBackup(vault: AppVault, passphrase: string, file: string, address: string): Promise<RailgunBackupFacts> {
  const core = coreOf(vault);
  const b = shape(await openFile(file, passphrase), ['address', 'sequence', 'contentKey', 'journal', 'docs']);
  if (b === null || typeof b.address !== 'string' || !isVersion(b.sequence) || !Array.isArray(b.journal) || !Array.isArray(b.docs)) return vaultFail('corrupt');
  if (b.address !== address) vaultFail('conflict');
  const tagKey = decodeBytes(b.contentKey);
  if (!isBytes(tagKey, TAG_KEY_BYTES)) vaultFail('corrupt');
  const stored = (r: JournalRecord): unknown => { try { return encodeJournalRecord(r); } catch { return vaultFail('corrupt'); } };
  const journal = await Promise.all(b.journal.map(async (entry: unknown): Promise<Put> => {
    const e = shape(entry, ['opened', 'record']);
    if (e === null || typeof e.opened !== 'boolean' || typeof e.record !== 'object' || e.record === null) return vaultFail('corrupt');
    const r = decodeJournalRecord(e.record);
    stored(r);
    return { store: 'journal', key: r.intentDigest, value: stored(e.opened ? { ...r, payload: await sealPayload(core, r.payload, contextOf(r)) } : r) };
  }));
  const docs = b.docs.map((entry: unknown): Put => {
    const [key, value, ...more] = Array.isArray(entry) ? entry as readonly unknown[] : [];
    if (!isBackupDoc(key) || more.length > 0) vaultFail('corrupt');
    return { store: 'docs', key: key as string, value: base64.encode(decodeBytes(value)) };
  });
  const puts = [...journal, ...docs];
  if (new Set(puts.map((p) => `${p.store} ${p.key}`)).size !== puts.length) vaultFail('corrupt');
  await core.importRows(tagKey, () => {
    if (core.list('journal').length > 0 || core.list('sessions').length > 0 || core.list('docs').some((d) => isBackupDoc(d.key))) vaultFail('vault-exists');
    return puts;
  });
  return Object.freeze({ address: b.address, sequence: b.sequence });
}
