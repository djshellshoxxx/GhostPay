import type { IntentJournalPort } from '@ghostpay/settlement-provider';
import type { RailgunProviderOptions, RailgunRecoveryInventory, RestoreReport, RestoreSessionPort, SealContext } from '@ghostpay/settlement-railgun';
import { base64 } from '@scure/base';
import { makeAnchor, readAnchor, removeAnchor, writeAnchor } from './anchor';
import { type DocKey, type VaultDocs, createDocs } from './documents';
import { type VaultError, RailgunVaultError, vaultFail } from './errors';
import { type RowWrite, type StoredRow, APP_DB, ENGINE_DB, commitRows, deleteDb, openAppDb, readRows } from './idb';
import { createJournal, decodeBytes } from './journal';
import { type VaultHeader, type VaultKeys, createHeader, normalizePassphrase, unlockHeader } from './keys';
import {
  type RecordStore, IV_BYTES, decrypt, encrypt, isBytes, isNewer, manifestAad, openRecord, parseJson, payloadAad, recordAad, recordId, recordIv, sealRecord, shape, toHex, utf8,
} from './record';
import { createSessions } from './sessions';

type Bytes = Uint8Array<ArrayBuffer>;
/**
 * Whether the vault may miss payments. `rolled-back`: the database is older than the last one seen here, or it came from a
 * backup file. `anchor-missing`: its age is not known. Both stay until {@link AppVault.acceptFreshness}.
 */
export type Freshness = 'ok' | 'anchor-missing' | 'rolled-back';

/** What the vault reads of a `RestoreReport`. */
export type LossReport = Pick<RestoreReport, 'phase' | 'journalCoverage' | 'journalLossAccepted' | 'nextInventory'>;
export type EncodeInventory = (inventory: RailgunRecoveryInventory) => Promise<Uint8Array>;

/** The unlocked store of the RAILGUN view. Every failure is a `RailgunVaultError`. */
export interface AppVault {
  readonly journal: IntentJournalPort;
  readonly sessions: RestoreSessionPort;
  readonly docs: VaultDocs;
  /** For the provider: binds a payload to its intent digest, record version and state. `open` gives `corrupt` for any other. */
  readonly seal: RailgunProviderOptions['seal'];
  readonly open: RailgunProviderOptions['open'];
  /** Key of the provider's payment tags. After an import it is the one from the file, so read it after the import. */
  contentKeySecret(): Promise<Bytes>;
  engineStoreKey(): Promise<Bytes>;
  /**
   * While this is not `ok` payments may be missing and the vault itself cannot say which. The journal then takes no new
   * record (`restore-required`), so nothing can be authorized; the app must treat the restore phase as `restore-required`.
   *
   * The way on: call `restoreRailgunWallet` with the stored inventory and WITHOUT `journal`. The old journal and the old
   * inventory agree with each other, so with it the result looks complete, and it can say "never sent" for a payment that
   * was sent. Then tell the user that payments may be missing, wait for the blocks the recovery module asks for, restore
   * again with `journalLossAcknowledged: true` after their answer, and pass that report to {@link acceptFreshness}.
   */
  readonly freshness: Freshness;
  /**
   * Ends `rolled-back` or `anchor-missing`, and stores `report.nextInventory`, which records the loss, in the same
   * transaction. So the spend gate still refuses (`journal-lost`) unless the owner enabled `allowAcceptedJournalLoss`.
   * Does nothing while `freshness` is `ok`.
   * @param report From this unlock, made with the system clock as `now`.
   * @param encodeInventory `encodeInventory` of the recovery module.
   * @throws RailgunVaultError `restore-required` unless the report is `restored` with a lost journal that the user accepted
   *   after this vault was opened, from a restore that did not get the old journal. `write-failed` when the inventory
   *   cannot be encoded.
   */
  acceptFreshness(report: LossReport, encodeInventory: EncodeInventory): Promise<void>;
  /** The failure that stopped writing, or null. Only a new open clears it. Reads go on after `quota` and `write-failed`. */
  failed(): VaultError | null;
  /** Drops the keys and the opened records. A transaction that already runs still finishes. */
  lock(): void;
}

/** An opened record. `json` is the text of its value: every read parses its own copy. */
interface Row { readonly store: RecordStore; readonly key: string; readonly id: Bytes; readonly iv: Bytes; readonly json: string }
export interface Put { readonly store: RecordStore; readonly key: string; readonly value: unknown }
/** Set when a delete in any tab, or the browser, took the database connection away. */
interface Link { lost: boolean }

const MANIFEST = 'manifest';
const HEADER = 'header';
/** `docs` key of a tag key that came with a backup. It is no {@link DocKey}, so `docs` does not give it out. */
const CONTENT_KEY = 'content-key';
/**
 * Accepting skips this many generations. The lost ones are not known exactly (no anchor, or a crash before the last one),
 * and none of their copies may look newer than the accepted state.
 */
const ACCEPT_STEP = 1_000_000;
const seconds = (): number => Math.floor(Date.now() / 1000);
const rowName = (store: RecordStore, key: string): string => `${store} ${key}`;
/** Anything that is not our own error (a WebCrypto failure, say) becomes `code`, so no foreign text gets out. */
const own = (e: unknown, code: VaultError): RailgunVaultError => (e instanceof RailgunVaultError ? e : new RailgunVaultError(code));

/** SHA-256 over the sorted (store, id, iv) of every record: a removed, added or replayed record changes it. */
async function contentDigest(rows: Iterable<Row>): Promise<string> {
  const list = Array.from(rows, (r) => [r.store, toHex(r.id), toHex(r.iv)].join(' ')).sort();
  return toHex(new Uint8Array(await crypto.subtle.digest('SHA-256', utf8(JSON.stringify(list)))));
}

/** The inventory to go on with when `report` proves that the user accepted this loss (not an earlier one), else null. */
function acceptedInventory(report: LossReport | null | undefined, since: number): RailgunRecoveryInventory | null {
  const next = report?.nextInventory;
  if (report?.phase !== 'restored' || report.journalCoverage !== 'lost' || report.journalLossAccepted !== true || typeof next !== 'object' || next === null) return null;
  const at: unknown = next.journalLossAcceptance?.acceptedAt;
  // 0 records: the restore did not get the old journal.
  return next.journalCoverage === 'lost' && next.journalRecordCount === 0 && typeof at === 'number' && at >= since ? next : null;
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
  /** Unix seconds when this core found that payments may be missing. */
  private staleSince = 0;
  private tagKeyGiven = false;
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

  /** The provider's tag key: from the backup this vault was made of, else its own. */
  public async tagKey(): Promise<Bytes> {
    const kept = await this.after(() => this.read('docs', CONTENT_KEY));
    return kept === undefined ? this.unlocked(true).secret('content-key') : decodeBytes(kept);
  }

  /** {@link tagKey} for a provider. From then on no backup can bring another one. */
  public async giveTagKey(): Promise<Bytes> {
    await this.after(() => { this.unlocked(true); this.tagKeyGiven = true; });
    return this.tagKey();
  }

  /** First write of a new vault. The anchor goes first, so a failure there leaves no vault behind. */
  public async create(header: VaultHeader): Promise<void> {
    const keys = this.unlocked(false);
    const manifest = await this.sealManifest(keys, 0, []);
    const undo = writeAnchor(await makeAnchor(keys, 0));
    await commitRows(this.db, [{ store: 'vault', key: HEADER, iv: null, value: header }, { store: 'meta', key: MANIFEST, iv: null, value: manifest }])
      .catch((e: unknown) => { undo(); throw (e as RailgunVaultError).code === 'conflict' ? new RailgunVaultError('vault-exists') : e; });
    this.manifestIv = manifest.iv;
    this.anchorG = 0;
  }

  /**
   * Compares the opened generation with the anchor. A lower anchor is normal after a crash and is written again. When that
   * fails the vault still opens, to read it and to make a backup; it only stops writing.
   *
   * W5-LEADS-3: a browser can write localStorage to disk up to a minute after the database, so an anchor may miss the mark of
   * an import. The database shows an import by itself: it has a tag key from a file, and only {@link accept} makes
   * {@link ACCEPT_STEP} generations.
   */
  public async checkAnchor(): Promise<void> {
    const keys = this.unlocked(false);
    const anchor = await readAnchor(keys);
    this.anchorG = anchor ?? -1;
    if (anchor === null) this.setStale('anchor-missing');
    else if (anchor > this.g || (this.g < ACCEPT_STEP && this.rows.has(rowName('docs', CONTENT_KEY)))) this.setStale('rolled-back');
    else if (anchor < this.g) {
      const repaired = await makeAnchor(keys, this.g);
      try { this.anchor(repaired); } catch { /* latched: see failed() */ }
    }
  }

  private setStale(why: Freshness): void {
    this.stale = why;
    this.staleSince = seconds();
  }

  /** Ends `anchor-missing` or `rolled-back` together with the inventory that records the loss. */
  public accept(report: LossReport, encodeInventory: EncodeInventory): Promise<void> {
    return this.queue(async () => {
      this.unlocked(false);
      if (this.stale === 'ok') return;
      const next = acceptedInventory(report, this.staleSince) ?? vaultFail('restore-required');
      const bytes: unknown = await Promise.resolve(next).then(encodeInventory).catch(() => null);
      if (!isBytes(bytes)) return vaultFail('write-failed');
      await this.commit([{ store: 'docs', key: 'inventory' satisfies DocKey, value: base64.encode(bytes) }], true);
    });
  }

  /**
   * Commits rows of unknown age, with the tag key they belong to: from then on, also after a reload, the vault counts as
   * rolled back until {@link accept}.
   * @throws RailgunVaultError `vault-exists` when a provider may already hold the tag key that this would replace.
   */
  public importRows(tagKey: Uint8Array, decide: () => readonly Put[]): Promise<void> {
    return this.queue(async () => {
      this.unlocked(false);
      if (this.tagKeyGiven) vaultFail('vault-exists');
      const puts = decide();
      this.setStale('rolled-back');
      await this.commit([...puts, { store: 'docs', key: CONTENT_KEY, value: base64.encode(tagKey) }], false);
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
      const json = JSON.stringify(value); // one text for the sealed record and for the copy in memory
      const id = old?.id ?? await recordId(keys.id, store, key);
      const sealed = await sealRecord(keys.enc, utf8(`{"k":${JSON.stringify(key)},"v":${json}}`), recordAad(APP_DB, store, toHex(id), keys.vaultIdHex));
      rows.set(rowName(store, key), { store, key, id, iv: sealed.iv, json });
      writes.push({ store, key: id, iv: old?.iv ?? null, value: sealed });
    }
    const g = accept ? Math.max(this.g, this.anchorG) + ACCEPT_STEP : this.g + 1;
    const manifest = await this.sealManifest(keys, g, [...rows.values()]);
    const after = await makeAnchor(keys, g);
    // While rolled back the anchor stays ahead of the store, and moves first, so a crash of the page cannot hide the rollback. A
    // crash of the whole browser can lose the newest anchors: see checkAnchor. It covers an import. An older copy of the database
    // can still count as `ok` when its writes reach the generation of the anchor on disk before that crash.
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

function appVault(core: VaultCore): AppVault {
  const vault: AppVault = Object.freeze({
    journal: createJournal(core), sessions: createSessions(core), docs: createDocs(core),
    seal: (plain: Uint8Array, ctx: SealContext) => sealPayload(core, plain, ctx), open: (sealed: Uint8Array, ctx: SealContext) => openPayload(core, sealed, ctx),
    contentKeySecret: () => core.giveTagKey(), engineStoreKey: async () => core.unlocked(true).secret('engine-store'),
    get freshness(): Freshness { return core.freshness; },
    acceptFreshness: (report: LossReport, encodeInventory: EncodeInventory) => core.accept(report, encodeInventory), failed: () => core.failed(), lock: () => { core.lock(); },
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

/**
 * Does not ask the browser for persistent storage: the shared storage panel (`components/BrowserStorage.tsx`) does, on a click.
 * @throws RailgunVaultError `weak-passphrase`, `vault-exists`, `newer-version`, `quota`, `write-failed`, `unavailable`.
 */
export async function createVault(passphrase: string): Promise<AppVault> {
  if (normalizePassphrase(passphrase) === null) vaultFail('weak-passphrase');
  const { db, link } = await connect(true);
  if (db === null) return vaultFail('unavailable');
  try {
    if ((await readRows(db)).length > 0) vaultFail('vault-exists');
    const { header, keys } = await createHeader(passphrase);
    const core = new VaultCore(db, link, keys, new Map(), 0, null);
    await core.create(header);
    return appVault(core);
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
 * Opens and authenticates every record. Nothing is repaired or deleted. Look at `failed()` and `freshness` of the result: a
 * vault whose anchor cannot be written opens for reading only.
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
    return appVault(core);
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
 * an open vault in any tab loses its connection. Stop the runtime client of this tab first: a worker that keeps its database
 * open makes this wait 5 s and then fail.
 * @throws RailgunVaultError `unavailable` when one of them was not confirmed as gone. The wipe is then not finished: say so,
 *   and ask the user to close the other tabs of the app and to try again.
 */
export async function deleteAllRailgunData(): Promise<void> {
  const parts = await Promise.allSettled([deleteDb(APP_DB), deleteDb(ENGINE_DB)]);
  removeAnchor();
  if (parts.some((p) => p.status === 'rejected')) vaultFail('unavailable');
}
