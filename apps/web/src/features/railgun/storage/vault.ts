import type { IntentJournalPort } from '@ghostpay/settlement-provider';
import type { RailgunProviderOptions, RestoreSessionPort, SealContext } from '@ghostpay/settlement-railgun';
import { type PersistRequestOutcome, requestPersistentStorage } from '../../../lib/storageHealth';
import { makeAnchor, readAnchor, removeAnchor, writeAnchor } from './anchor';
import { type VaultDocs, createDocs } from './documents';
import { type VaultError, RailgunVaultError, vaultFail } from './errors';
import { type RowWrite, type StoredRow, APP_DB, ENGINE_DB, commitRows, deleteDb, openAppDb, readRows } from './idb';
import { createJournal } from './journal';
import { type VaultHeader, type VaultKeys, createHeader, normalizePassphrase, unlockHeader } from './keys';
import {
  type RecordStore, IV_BYTES, decrypt, encrypt, isBytes, isNewer, manifestAad, openRecord, parseJson, payloadAad, recordAad, recordId, recordIv, sealRecord, shape, toHex, utf8,
} from './record';
import { createSessions } from './sessions';

type Bytes = Uint8Array<ArrayBuffer>;
/** Why chain evidence is needed before a spend: `anchor-missing` and `rolled-back` stay until {@link AppVault.acceptFreshness}. */
export type Freshness = 'ok' | 'anchor-missing' | 'rolled-back';

/** The unlocked store of the RAILGUN view. Every failure is a `RailgunVaultError`. */
export interface AppVault {
  readonly journal: IntentJournalPort;
  readonly sessions: RestoreSessionPort;
  readonly docs: VaultDocs;
  /** For the provider: binds a payload to its intent digest, record version and state. `open` gives `corrupt` for any other. */
  readonly seal: RailgunProviderOptions['seal'];
  readonly open: RailgunProviderOptions['open'];
  contentKeySecret(): Promise<Bytes>;
  engineStoreKey(): Promise<Bytes>;
  /** While this is not `ok` the app must treat the restore phase as `restore-required`: no spend. */
  readonly freshness: Freshness;
  /** Call only after `restoreRailgunWallet` reached `restored`. */
  acceptFreshness(): Promise<void>;
  /** The failure that stopped writing, or null. Only a new open clears it. */
  failed(): VaultError | null;
  /** Drops the keys and the opened records. A transaction that already runs still finishes. */
  lock(): void;
  /** The browser's answer to the one request for persistent storage, made at creation. Null for an opened vault. */
  readonly persistence: Promise<PersistRequestOutcome> | null;
}

/** An opened record. `json` is the text of its value: every read parses its own copy. */
interface Row { readonly store: RecordStore; readonly key: string; readonly id: Bytes; readonly iv: Bytes; readonly json: string }
export interface Put { readonly store: RecordStore; readonly key: string; readonly value: unknown }
/** Set when a delete in any tab, or the browser, took the database connection away. */
interface Link { lost: boolean }

const MANIFEST = 'manifest';
const HEADER = 'header';
const rowName = (store: RecordStore, key: string): string => `${store} ${key}`;
/** Anything that is not our own error (a WebCrypto failure, say) becomes `code`, so no foreign text gets out. */
const own = (e: unknown, code: VaultError): RailgunVaultError => (e instanceof RailgunVaultError ? e : new RailgunVaultError(code));

/** SHA-256 over the sorted (store, id, iv) of every record: a removed, added or replayed record changes it. */
async function contentDigest(rows: Iterable<Row>): Promise<string> {
  const list = Array.from(rows, (r) => [r.store, toHex(r.id), toHex(r.iv)].join(' ')).sort();
  return toHex(new Uint8Array(await crypto.subtle.digest('SHA-256', utf8(JSON.stringify(list)))));
}

/**
 * Keys, opened records and the write queue of one unlocked vault. A write seals first, then compares the stored record and
 * manifest with the ones it last saw and puts both, in one transaction. The first failed write latches: the state on disk
 * is then uncertain or not ours, and the provider must not go on.
 */
export class VaultCore {
  private latch: VaultError | null = null;
  private tail: Promise<unknown> = Promise.resolve();
  private stale: Freshness = 'ok';
  /** Generation of our anchor in localStorage, -1 when there is none. */
  private anchorG = -1;

  public constructor(
    private readonly db: IDBDatabase, private readonly link: Link, private keys: VaultKeys | null, private rows: ReadonlyMap<string, Row>,
    private g: number, private manifestIv: Bytes | null,
  ) {}

  public get freshness(): Freshness { return this.stale; }

  public failed(): VaultError | null { return this.latch ?? (this.link.lost ? 'unavailable' : null); }

  public lock(): void {
    this.keys = null;
    this.rows = new Map();
    this.db.close();
  }

  /** Keys for a write, or for a read when `reading`: a full disk does not make the records unreadable. */
  public unlocked(reading: boolean): VaultKeys {
    if (this.keys === null) return vaultFail('locked');
    const failed = this.failed();
    return failed === null || (reading && (failed === 'quota' || failed === 'write-failed')) ? this.keys : vaultFail(failed);
  }

  public read(store: RecordStore, key: string): unknown {
    this.unlocked(true);
    const row = this.rows.get(rowName(store, key));
    return row === undefined ? undefined : JSON.parse(row.json) as unknown;
  }

  public list(store: RecordStore): readonly Put[] {
    this.unlocked(true);
    return [...this.rows.values()].filter((r) => r.store === store).sort((a, b) => (a.key < b.key ? -1 : 1))
      .map((r) => ({ store, key: r.key, value: JSON.parse(r.json) as unknown }));
  }

  /** Runs a read after every write that was asked for before it. */
  public after<T>(read: () => T): Promise<T> {
    return this.queue(() => new Promise((resolve) => { resolve(read()); }));
  }

  /** Runs `decide` and commits its rows, after every earlier write. `decide` gives null for "do not write": then false. */
  public write(decide: () => readonly Put[] | null): Promise<boolean> {
    return this.queue(async () => {
      this.unlocked(false);
      const puts = decide();
      if (puts === null) return false;
      await this.commit(puts, false);
      return true;
    });
  }

  /** First write of a new vault. The anchor goes first, so a failure there leaves no vault behind. */
  public async create(header: VaultHeader): Promise<void> {
    const keys = this.unlocked(false);
    const manifest = await this.sealManifest(keys, 0, []);
    writeAnchor(await makeAnchor(keys, 0));
    await commitRows(this.db, [{ store: 'vault', key: HEADER, iv: null, value: header }, { store: 'meta', key: MANIFEST, iv: null, value: manifest }])
      .catch((e: unknown) => { throw (e as RailgunVaultError).code === 'conflict' ? new RailgunVaultError('vault-exists') : e; });
    this.manifestIv = manifest.iv;
    this.anchorG = 0;
  }

  /** Compares the opened generation with the anchor. */
  public async checkAnchor(): Promise<void> {
    const keys = this.unlocked(false);
    const anchor = await readAnchor(keys);
    this.anchorG = anchor ?? -1;
    if (anchor === null && this.g > 0) this.stale = 'anchor-missing';
    else if (this.anchorG > this.g) this.stale = 'rolled-back';
    else if (this.anchorG < this.g) this.anchor(await makeAnchor(keys, this.g)); // a crash came between a commit and its anchor
  }

  /**
   * Ends `anchor-missing` or `rolled-back`. The new generation is above every earlier one, so an older copy stays behind it.
   */
  public accept(): Promise<void> {
    return this.queue(async () => {
      this.unlocked(false);
      if (this.stale !== 'ok') await this.commit([], true);
    });
  }

  /** Commits rows of unknown age: from then on, also after a reload, the vault counts as rolled back until {@link accept}. */
  public importRows(decide: () => readonly Put[]): Promise<void> {
    return this.queue(async () => {
      this.unlocked(false);
      const puts = decide();
      this.stale = 'rolled-back';
      await this.commit(puts, false);
    });
  }

  private queue<T>(run: () => Promise<T>): Promise<T> {
    const next = this.tail.then(run).catch((e: unknown) => { throw e instanceof RailgunVaultError ? e : this.stop(e); });
    this.tail = next.catch(() => undefined);
    return next;
  }

  private async sealManifest(keys: VaultKeys, g: number, rows: readonly Row[]): Promise<{ readonly f: 1; readonly iv: Bytes; readonly ct: Bytes }> {
    return sealRecord(keys.enc, utf8(JSON.stringify({ v: 1, g, n: rows.length, h: await contentDigest(rows) })), manifestAad(APP_DB, keys.vaultIdHex));
  }

  /** @throws RailgunVaultError after latching it. */
  private anchor(a: Awaited<ReturnType<typeof makeAnchor>>): void {
    try { writeAnchor(a); } catch (e) { throw this.stop(e); }
    this.anchorG = a.g;
  }

  private stop(e: unknown): RailgunVaultError {
    const failed = own(e, 'write-failed');
    this.latch ??= failed.code;
    return failed;
  }

  private async commit(puts: readonly Put[], accept: boolean): Promise<void> {
    const keys = this.unlocked(false);
    const rows = new Map(this.rows);
    const writes: RowWrite[] = [];
    for (const { store, key, value } of puts) {
      const old = rows.get(rowName(store, key));
      const id = old?.id ?? await recordId(keys.id, store, key);
      const sealed = await sealRecord(keys.enc, utf8(JSON.stringify({ k: key, v: value })), recordAad(APP_DB, store, toHex(id), keys.vaultIdHex));
      rows.set(rowName(store, key), { store, key, id, iv: sealed.iv, json: JSON.stringify(value) });
      writes.push({ store, key: id, iv: old?.iv ?? null, value: sealed });
    }
    const g = (accept ? Math.max(this.g, this.anchorG) : this.g) + 1;
    const manifest = await this.sealManifest(keys, g, [...rows.values()]);
    const after = await makeAnchor(keys, g);
    // While rolled back the anchor stays ahead of the store, and moves first, so no crash can hide the rollback.
    const ahead = this.stale === 'rolled-back' && !accept && this.anchorG <= g ? await makeAnchor(keys, g + 1) : null;
    this.unlocked(false); // locked or taken away while sealing
    if (ahead !== null) this.anchor(ahead);
    await commitRows(this.db, [...writes, { store: 'meta', key: MANIFEST, iv: this.manifestIv, value: manifest }]).catch((e: unknown) => { throw this.stop(e); });
    this.g = g;
    this.manifestIv = manifest.iv;
    if (this.keys !== null) this.rows = rows;
    if (this.link.lost) vaultFail('unavailable'); // deleted meanwhile: do not leave an anchor behind
    if (accept) this.stale = 'ok';
    if (this.stale === 'ok') this.anchor(after);
  }
}

const cores = new WeakMap<AppVault, VaultCore>();
/** @internal For the backup file. */
export const coreOf = (vault: AppVault): VaultCore => cores.get(vault) ?? vaultFail('locked');

/** Provider payload: iv followed by the ciphertext. */
export async function sealPayload(core: VaultCore, plain: Uint8Array, ctx: SealContext): Promise<Bytes> {
  const { seal } = core.unlocked(true);
  if (!isBytes(plain)) return vaultFail('write-failed');
  const { iv, ct } = await encrypt(seal, plain, payloadAad(ctx));
  const out = new Uint8Array(iv.length + ct.length);
  out.set(iv);
  out.set(ct, iv.length);
  return out;
}

export async function openPayload(core: VaultCore, sealed: Uint8Array, ctx: SealContext): Promise<Bytes> {
  const { seal } = core.unlocked(true);
  const plain = isBytes(sealed) ? await decrypt(seal, sealed.slice(0, IV_BYTES), sealed.slice(IV_BYTES), payloadAad(ctx)) : null;
  return plain ?? vaultFail('corrupt');
}

function appVault(core: VaultCore, persistence: AppVault['persistence']): AppVault {
  const vault: AppVault = Object.freeze({
    journal: createJournal(core), sessions: createSessions(core), docs: createDocs(core),
    seal: (plain: Uint8Array, ctx: SealContext) => sealPayload(core, plain, ctx), open: (sealed: Uint8Array, ctx: SealContext) => openPayload(core, sealed, ctx),
    contentKeySecret: async () => core.unlocked(true).secret('content-key'), engineStoreKey: async () => core.unlocked(true).secret('engine-store'),
    get freshness(): Freshness { return core.freshness; },
    acceptFreshness: () => core.accept(), failed: () => core.failed(), lock: () => { core.lock(); }, persistence,
  });
  cores.set(vault, core);
  return vault;
}

const connect = async (create: boolean): Promise<{ readonly db: IDBDatabase | null; readonly link: Link }> => {
  const link: Link = { lost: false };
  return { db: await openAppDb(create, () => { link.lost = true; }), link };
};

/**
 * Whether this browser holds RAILGUN app data: a vault, or remains of one that must not be written over.
 * @throws RailgunVaultError `unavailable`.
 */
export async function vaultExists(): Promise<boolean> {
  try {
    const { db } = await connect(false);
    if (db === null) return false;
    try { return (await readRows(db)).length > 0; } finally { db.close(); }
  } catch (e) {
    if (e instanceof RailgunVaultError && (e.code === 'newer-version' || e.code === 'corrupt')) return true;
    throw e;
  }
}

/** @throws RailgunVaultError `weak-passphrase`, `vault-exists`, `newer-version`, `quota`, `write-failed`, `unavailable`. */
export async function createVault(passphrase: string): Promise<AppVault> {
  if (normalizePassphrase(passphrase) === null) vaultFail('weak-passphrase');
  const { db, link } = await connect(true);
  if (db === null) return vaultFail('unavailable');
  try {
    if ((await readRows(db)).length > 0) vaultFail('vault-exists');
    const persistence = requestPersistentStorage().then((r) => r.outcome);
    const { header, keys } = await createHeader(passphrase);
    const core = new VaultCore(db, link, keys, new Map(), 0, null);
    await core.create(header);
    return appVault(core, persistence);
  } catch (e) {
    db.close();
    throw own(e, 'unavailable');
  }
}

async function openRow(keys: VaultKeys, { store, key, value }: StoredRow): Promise<Row> {
  const id = isBytes(key, 32) && store !== 'vault' && store !== 'meta' ? key : vaultFail('corrupt');
  const plain = shape(parseJson(await openRecord(keys.enc, value, recordAad(APP_DB, store, toHex(id), keys.vaultIdHex))), ['k', 'v']);
  if (typeof plain?.k !== 'string' || toHex(await recordId(keys.id, store as RecordStore, plain.k)) !== toHex(id)) return vaultFail('corrupt');
  return { store: store as RecordStore, key: plain.k, id, iv: recordIv(value) ?? vaultFail('corrupt'), json: JSON.stringify(plain.v) };
}

/**
 * Opens and authenticates every record. Nothing is repaired or deleted.
 * @throws RailgunVaultError `no-vault`, `wrong-passphrase`, `corrupt` (a changed, removed, added or replayed record),
 *   `newer-version`, `unavailable`.
 */
export async function openVault(passphrase: string): Promise<AppVault> {
  const { db, link } = await connect(false);
  if (db === null) return vaultFail('no-vault');
  try {
    const all = await readRows(db);
    if (all.length === 0) vaultFail('no-vault');
    if (all.some((r) => isNewer(r.value))) vaultFail('newer-version');
    const only = (store: StoredRow['store'], key: string): unknown => {
      const [row, ...more] = all.filter((r) => r.store === store);
      return row?.key === key && more.length === 0 ? row.value : vaultFail('corrupt');
    };
    const [header, sealed] = [only('vault', HEADER), only('meta', MANIFEST)];
    const keys = await unlockHeader(header, passphrase);
    const m = shape(parseJson(await openRecord(keys.enc, sealed, manifestAad(APP_DB, keys.vaultIdHex))), ['v', 'g', 'n', 'h']);
    const rows = await Promise.all(all.filter((r) => r.store !== 'vault' && r.store !== 'meta').map((r) => openRow(keys, r)));
    if (m === null || m.v !== 1 || typeof m.g !== 'number' || m.n !== rows.length || m.h !== await contentDigest(rows)) return vaultFail('corrupt');
    const core = new VaultCore(db, link, keys, new Map(rows.map((r) => [rowName(r.store, r.key), r])), m.g, recordIv(sealed));
    await core.checkAnchor();
    return appVault(core, null);
  } catch (e) {
    db.close();
    throw own(e, 'unavailable');
  }
}

/** Deletes the app database and its anchor. The runtime's own database stays. @throws RailgunVaultError `unavailable`. */
export async function deleteVault(): Promise<void> {
  await deleteDb(APP_DB);
  removeAnchor();
}

/**
 * For an app-wide wipe: deletes the app database, the database of the runtime worker and the anchor. Every part is tried;
 * an open vault or worker in any tab loses its connection.
 * @throws RailgunVaultError `unavailable` when one of them was not confirmed as gone.
 */
export async function deleteAllRailgunData(): Promise<void> {
  const parts = await Promise.allSettled([deleteDb(APP_DB), deleteDb(ENGINE_DB)]);
  removeAnchor();
  if (parts.some((p) => p.status === 'rejected')) vaultFail('unavailable');
}
