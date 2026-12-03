/**
 * Encrypted local store for P13 records over an injected key-value port (IndexedDB in a browser, memory in tests).
 * Each value is an envelope `GPC1 | version | recordId | revision | sealed`, sealed with AAD = header + namespace, so
 * an envelope cannot be moved to another record, revision or profile namespace undetected. Writes use
 * compare-and-set (two tabs cannot silently overwrite each other). Nothing is ever deleted automatically.
 *
 * One transaction hash settles at most one record per namespace: the first record to record a hash claims it with a
 * compare-and-set on a claim key (`<ns>/tx-<digest>`, not a record key) and any other record is refused
 * (`P13_RECORD_CONFLICT`). A claim is never released: it may outlive a write that failed after claiming, which only
 * ever refuses a different record for that hash (fails closed); the claiming record re-claims idempotently.
 *
 * Transaction hashes are public, so the digest is keyed: it covers a random 32-byte claim salt that is created on first
 * need, sealed with the record sealer and stored under the fixed non-record key `<ns>/claim-salt`. Without the record key
 * a reader of the key names cannot recompute a claim key from a namespace and a candidate hash, so the key names do not
 * show which transactions were paid. The salt key and the claim keys are not records: not listed, counted, exported or
 * capped. A salt that cannot be opened fails closed (`P13_RECORD_CONFLICT`); it is never replaced. This hides which
 * hashes were recorded from key-name readers only: it does not hide that claims exist, their number, or anything from a
 * holder of the record key.
 */
import { decodeBase64Url, encodeBase64Url } from '@ghostpay/invoice-schema';
import { concat, sha256, stringToBytes } from 'viem';
import { check, fail } from './errors.js';
import type { RecordSealer } from './cipher.js';
import { assertTransition, mayHaveEffect, type P13State } from './lifecycle.js';
import {
  MAX_RECORD_BYTES,
  decodeEvidence,
  decodeRecord,
  encodeRecord,
  sameLineage,
  summarize,
  type ConfidentialRecordV1,
  type RecordEvidence,
  type RecordSummary,
} from './record.js';
import { dataArray, exactRecord, intIn, matchString } from './strict.js';
import { isP13State } from './lifecycle.js';

/** Atomic key-value storage. */
export interface KvPort {
  get(key: string): Promise<Uint8Array | undefined>;
  /** Replaces the value iff the stored bytes equal `expected` (`undefined` = absent). Returns false otherwise. */
  compareAndSet(key: string, expected: Uint8Array | undefined, next: Uint8Array): Promise<boolean>;
  /** Keys starting with `prefix`, any order. */
  keys(prefix: string): Promise<readonly string[]>;
}

const MAGIC = [0x47, 0x50, 0x43, 0x31]; // "GPC1"
const VERSION = 1;
const HEADER_LEN = 4 + 1 + 16 + 4;
/** Largest valid envelope: header + nonce + largest record + tag (audit A10; below the spec's 1 MiB ceiling). */
export const MAX_ENVELOPE_BYTES = HEADER_LEN + 12 + MAX_RECORD_BYTES + 16;
/** Records per backup page (COMMON batch budget). */
export const MAX_BACKUP_RECORDS = 1000;
/** Default and largest per-namespace record cap, enforced on writes (audit A2). */
export const MAX_STORE_RECORDS = 10_000;
// No '/' so one namespace can never be a key prefix of another (`ns/` + 32 hex is the only key shape).
const NAMESPACE_RE = /^[a-z0-9][a-z0-9:_-]{0,127}$/;
const RECORD_ID_RE = /^[0-9a-f]{32}$/;
const B64URL_RE = /^[A-Za-z0-9_-]{1,87456}$/;
const CLAIM_DOMAIN = 'GhostPay/p13/tx-claim/v2\n';
const SALT_DOMAIN = 'GhostPay/p13/tx-claim-salt/v1\n';
/** Fixed key name of the claim salt in a namespace. Not 32 hex, so it is never a record key. */
const SALT_NAME = 'claim-salt';
const SALT_BYTES = 32;
/** Claim key suffix after `<ns>/`. */
const CLAIM_KEY_RE = /^tx-[0-9a-f]{64}$/;
/** `verified` and `reverted` are the settled verdicts: they need a recorded transaction hash. */
const settles = (s: P13State): boolean => s === 'verified' || s === 'reverted';

function equalBytes(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= (a[i] ?? 0) ^ (b[i] ?? 0);
  return diff === 0;
}

function hexToBytes(hex: string): Uint8Array {
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  return out;
}

function bytesToHex(b: Uint8Array): string {
  return Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('');
}

function header(recordId: string, revision: number): Uint8Array {
  const h = new Uint8Array(HEADER_LEN);
  h.set(MAGIC, 0);
  h[4] = VERSION;
  h.set(hexToBytes(recordId), 5);
  new DataView(h.buffer).setUint32(21, revision, false);
  return h;
}

/** Report of {@link ConfidentialRecordStore.reconcileAfterReload}. Counts only; no amounts or ids. */
export interface ReconcileReport {
  readonly total: number;
  readonly invalidatedReviews: number;
  /** Prepared plans bound to an older session epoch (not reviewable; re-prepare or cancel). */
  readonly stalePlans: number;
  readonly needsReconciliation: number;
  readonly corrupt: number;
}

/** Report of {@link ConfidentialRecordStore.importBackup}. */
export interface ImportReport {
  readonly inserted: number;
  readonly replacedOlder: number;
  readonly keptNewerOrEqual: number;
  readonly conflicts: number;
}

/** Encrypted backup: ciphertext envelopes only, readable with the same record key and namespace. */
export interface BackupV1 {
  readonly schema: 'ghostpay.confidential-backup/v1';
  readonly namespace: string;
  readonly records: readonly string[];
}

/**
 * Liveness check run after sealing and immediately before the compare-and-set, so a write from a cancelled or stale
 * operation is not committed. A commit that already started completes; the caller then reports it stale.
 */
export type CommitGuard = () => void;

/** Fields an update may change; everything else (including the session epoch) is immutable after creation. */
export interface RecordPatch {
  readonly state: P13State;
  readonly updatedAt: number;
  readonly evidence?: RecordEvidence;
}

/** Store options. */
export interface StoreOptions {
  /** Per-namespace cap on stored records, 1..{@link MAX_STORE_RECORDS} (default the maximum). */
  readonly maxRecords?: number;
}

/** List entry: a summary, or a marker for an envelope that failed to open (kept, never deleted). */
export type ListEntry = { readonly status: 'ok'; readonly summary: RecordSummary } | { readonly status: 'corrupt'; readonly key: string };

/** Encrypted P13 record store. */
export class ConfidentialRecordStore {
  readonly #kv: KvPort;
  readonly #sealer: RecordSealer;
  readonly #namespace: string;
  readonly #nsBytes: Uint8Array;
  readonly #maxRecords: number;
  /** Highest revision seen per record in this session (rollback detection within a session). */
  readonly #highWater = new Map<string, number>();
  /** Opened claim salt of this namespace (cached for the life of the store), or the load in flight. */
  #salt: Uint8Array | undefined;
  #saltLoading: Promise<Uint8Array> | undefined;

  /**
   * @param namespace Profile/network scope, e.g. `p13:profile-1:eip155-31337`.
   */
  public constructor(kv: KvPort, sealer: RecordSealer, namespace: string, options: StoreOptions = {}) {
    check(typeof namespace === 'string' && NAMESPACE_RE.test(namespace), 'P13_RECORD_INVALID', 'invalid namespace');
    this.#maxRecords = intIn(options.maxRecords ?? MAX_STORE_RECORDS, 1, MAX_STORE_RECORDS, 'P13_RECORD_LIMIT');
    this.#kv = kv;
    this.#sealer = sealer;
    this.#namespace = namespace;
    this.#nsBytes = new TextEncoder().encode(namespace);
  }

  #key(recordId: string): string {
    return `${this.#namespace}/${recordId}`;
  }

  /**
   * Keys of exactly this namespace (`ns/<32 hex>`), sorted. The claim keys (`ns/tx-<digest>`) and the claim salt key
   * (`ns/claim-salt`) are not record keys and are never returned, so they are not listed, counted, exported or capped. Reads tolerate up to twice the write cap (tabs racing past
   * the cap, older data) so inspection, export and reconciliation never lock out; beyond that only a storage writer
   * could have put the records there, and the read is refused as hostile.
   */
  async #ownKeys(): Promise<string[]> {
    const prefix = `${this.#namespace}/`;
    const keys = (await this.#kv.keys(prefix)).filter((k) => k.startsWith(prefix) && RECORD_ID_RE.test(k.slice(prefix.length)));
    check(keys.length <= 2 * this.#maxRecords, 'P13_RECORD_LIMIT', 'too many records');
    return keys.sort();
  }

  #aad(h: Uint8Array): Uint8Array {
    const aad = new Uint8Array(h.length + 1 + this.#nsBytes.length);
    aad.set(h, 0);
    aad[h.length] = this.#nsBytes.length;
    aad.set(this.#nsBytes, h.length + 1);
    return aad;
  }

  async #seal(r: ConfidentialRecordV1): Promise<Uint8Array> {
    const h = header(r.recordId, r.revision);
    const sealed = await this.#sealer.seal(this.#aad(h), encodeRecord(r));
    const out = new Uint8Array(h.length + sealed.length);
    out.set(h, 0);
    out.set(sealed, h.length);
    check(out.length <= MAX_ENVELOPE_BYTES, 'P13_RECORD_LIMIT', 'envelope too large');
    return out;
  }

  /** Opens an envelope; `expectedId` binds it to its storage key. */
  async #open(envelope: Uint8Array, expectedId?: string): Promise<ConfidentialRecordV1> {
    check(envelope.length <= MAX_ENVELOPE_BYTES, 'P13_RECORD_LIMIT', 'envelope too large');
    check(envelope.length > HEADER_LEN, 'P13_RECORD_INVALID', 'envelope too short');
    check(MAGIC.every((b, i) => envelope[i] === b) && envelope[4] === VERSION, 'P13_RECORD_INVALID', 'unknown envelope');
    const h = envelope.subarray(0, HEADER_LEN);
    const recordId = bytesToHex(h.subarray(5, 21));
    const revision = new DataView(h.buffer, h.byteOffset, h.byteLength).getUint32(21, false);
    if (expectedId !== undefined) check(recordId === expectedId, 'P13_RECORD_INVALID', 'envelope stored under another id');
    const plaintext = await this.#sealer.open(this.#aad(h), envelope.subarray(HEADER_LEN));
    const record = decodeRecord(plaintext);
    check(record.recordId === recordId && record.revision === revision, 'P13_RECORD_INVALID', 'header mismatch');
    return record;
  }

  #observe(r: ConfidentialRecordV1): void {
    const seen = this.#highWater.get(r.recordId) ?? 0;
    check(r.revision >= seen, 'P13_RECORD_ROLLBACK', 'record revision went backwards');
    this.#highWater.set(r.recordId, r.revision);
  }

  #saltKey(): string {
    return `${this.#namespace}/${SALT_NAME}`;
  }

  /**
   * The namespace's claim salt, created on first need. Both tabs of a race seal a fresh random salt and compare-and-set
   * it into the absent key: the loser reads and opens the winner's, so one salt survives. A salt that cannot be read or
   * opened (modified, from another key or namespace, wrong length, vanished) fails closed and is never replaced.
   */
  #claimSalt(): Promise<Uint8Array> {
    if (this.#salt !== undefined) return Promise.resolve(this.#salt);
    this.#saltLoading ??= this.#loadSalt().then(
      (salt) => {
        this.#salt = salt;
        this.#saltLoading = undefined;
        return salt;
      },
      (e: unknown) => {
        this.#saltLoading = undefined; // a failure is not remembered: the next claim reads again
        throw e;
      },
    );
    return this.#saltLoading;
  }

  async #loadSalt(): Promise<Uint8Array> {
    const key = this.#saltKey();
    const aad = new TextEncoder().encode(`${SALT_DOMAIN}${key}`);
    if ((await this.#kv.get(key)) === undefined) {
      // Claims are written only after a salt exists, so claim keys without a salt mean the salt was removed. A new salt
      // would silently switch off every recorded claim (and the duplicate-settlement guard with it): refuse instead.
      const prefix = `${this.#namespace}/`;
      const claims = (await this.#kv.keys(prefix)).some((k) => k.startsWith(prefix) && CLAIM_KEY_RE.test(k.slice(prefix.length)));
      check(!claims, 'P13_RECORD_CONFLICT', 'claim salt unreadable');
    }
    const fresh = globalThis.crypto.getRandomValues(new Uint8Array(SALT_BYTES));
    if (await this.#kv.compareAndSet(key, undefined, await this.#sealer.seal(aad, fresh))) return fresh;
    fresh.fill(0);
    const held = await this.#kv.get(key);
    check(held !== undefined, 'P13_RECORD_CONFLICT', 'claim salt unreadable');
    let salt: Uint8Array;
    try {
      salt = await this.#sealer.open(aad, held);
    } catch {
      return fail('P13_RECORD_CONFLICT', 'claim salt unreadable');
    }
    check(salt.length === SALT_BYTES, 'P13_RECORD_CONFLICT', 'claim salt unreadable');
    return salt;
  }

  /**
   * Claim key of a transaction hash: `<ns>/tx-` plus the sha256 of domain, claim salt, namespace and hash. The hash is
   * public and the namespace is a plaintext key prefix, so the salt (readable only with the record key) is what keeps a
   * reader of the key names from testing candidate hashes against them. The claim value is sealed with an AAD that binds
   * it to this key.
   */
  async #claimKey(txHash: string): Promise<string> {
    const salt = await this.#claimSalt();
    return `${this.#namespace}/tx-${sha256(concat([stringToBytes(CLAIM_DOMAIN), salt, stringToBytes(`${this.#namespace}\n${txHash}`)])).slice(2)}`;
  }

  #claimAad(claimKey: string): Uint8Array {
    return new TextEncoder().encode(`${CLAIM_DOMAIN}${claimKey}`);
  }

  /**
   * Claims `txHash` for `recordId` with compare-and-set: exactly one of two racing records wins. Returns true if the
   * hash is now (or already was) held by `recordId`, false if another record holds it or the claim cannot be read.
   */
  async #claimTx(txHash: string, recordId: string): Promise<boolean> {
    const key = await this.#claimKey(txHash);
    const aad = this.#claimAad(key);
    const mine = await this.#sealer.seal(aad, hexToBytes(recordId));
    if (await this.#kv.compareAndSet(key, undefined, mine)) return true;
    const held = await this.#kv.get(key);
    if (held === undefined) return false; // vanished between the two calls: let the caller retry rather than assume
    try {
      return equalBytes(await this.#sealer.open(aad, held), hexToBytes(recordId));
    } catch {
      return false; // unreadable claim: keep it, refuse
    }
  }

  /** Stores a new record (revision 1, state `prepared`). @throws `P13_RECORD_CONFLICT` if the id exists. */
  public async create(input: ConfidentialRecordV1, guard?: CommitGuard): Promise<RecordSummary> {
    // Validate and store one decoded snapshot, never the caller's object (audit A4).
    const r = decodeRecord(encodeRecord(input));
    check(r.revision === 1 && r.state === 'prepared', 'P13_RECORD_INVALID', 'new records start prepared at revision 1');
    // A hash is recorded (and claimed) by update only.
    check(r.evidence?.txHash === undefined, 'P13_RECORD_INVALID', 'new records carry no transaction hash');
    check((await this.#ownKeys()).length < this.#maxRecords, 'P13_RECORD_LIMIT', 'record cap reached');
    const env = await this.#seal(r);
    guard?.();
    const ok = await this.#kv.compareAndSet(this.#key(r.recordId), undefined, env);
    check(ok, 'P13_RECORD_CONFLICT', 'record id already exists');
    this.#observe(r);
    return summarize(r);
  }

  /** Loads and verifies a record; `undefined` if absent. */
  public async load(recordId: string): Promise<ConfidentialRecordV1 | undefined> {
    matchString(recordId, RECORD_ID_RE, 'P13_RECORD_INVALID');
    const env = await this.#kv.get(this.#key(recordId));
    if (env === undefined) return undefined;
    const r = await this.#open(env, recordId);
    this.#observe(r);
    return r;
  }

  /**
   * Applies `patch` if the stored revision equals `expectedRevision` and the lifecycle allows the transition.
   * `verified` / `reverted` need the matching evidence reason from `interpretEvidence` and a recorded transaction hash
   * (already on the record or in the patch). A hash is claimed for one record per namespace when first recorded and
   * again when a verdict is filed. The store persists state; it does not authorise settlement (the gate does).
   * @throws {P13Error} `P13_RECORD_CONFLICT` on a concurrent write (retryable) or when another record holds the
   * transaction hash (not retryable); `P13_TRANSITION`.
   */
  public async update(
    recordId: string,
    expectedRevision: number,
    patchInput: RecordPatch,
    guard?: CommitGuard,
  ): Promise<ConfidentialRecordV1> {
    matchString(recordId, RECORD_ID_RE, 'P13_RECORD_INVALID');
    // Snapshot the patch once (audit A4); unknown keys (e.g. a session epoch rebind, audit A11) are refused.
    const raw = exactRecord(patchInput, ['state', 'updatedAt'], ['evidence'], 'P13_RECORD_INVALID');
    const state = raw['state'];
    check(isP13State(state), 'P13_RECORD_INVALID', 'invalid state');
    const patch: RecordPatch = {
      state,
      updatedAt: intIn(raw['updatedAt'], 0, Number.MAX_SAFE_INTEGER, 'P13_RECORD_INVALID'),
      ...(raw['evidence'] !== undefined ? { evidence: decodeEvidence(raw['evidence']) } : {}),
    };
    const key = this.#key(recordId);
    const env = await this.#kv.get(key);
    check(env !== undefined, 'P13_RECORD_INVALID', 'record not found');
    const cur = await this.#open(env, recordId);
    this.#observe(cur);
    if (cur.revision !== expectedRevision) fail('P13_RECORD_CONFLICT', 'record changed concurrently', true);
    assertTransition(cur.state, patch.state);
    if (patch.state === 'verified') check(patch.evidence?.reason === 'delivered', 'P13_TRANSITION', 'verified needs delivery evidence');
    if (patch.state === 'reverted') check(patch.evidence?.reason === 'reverted', 'P13_TRANSITION', 'reverted needs revert evidence');
    check(Number.isSafeInteger(patch.updatedAt) && patch.updatedAt >= cur.updatedAt, 'P13_RECORD_INVALID', 'time went backwards');
    // A recorded transaction hash is permanent: later evidence carries it forward and may never replace it, so the
    // import rule (audit A1) can treat any changed or missing hash as real divergence.
    const knownTx = cur.evidence?.txHash;
    if (knownTx !== undefined && patch.evidence?.txHash !== undefined)
      check(patch.evidence.txHash === knownTx, 'P13_TRANSITION', 'evidence would replace the recorded transaction');
    const evidence = patch.evidence === undefined || knownTx === undefined || patch.evidence.txHash !== undefined
      ? patch.evidence
      : { ...patch.evidence, txHash: knownTx };
    // A settled verdict needs a hash, from the record or the patch: nothing else can key a duplicate-settlement guard.
    const txHash = evidence?.txHash;
    if (settles(patch.state)) check(txHash !== undefined, 'P13_TRANSITION', 'a verdict needs a recorded transaction hash');
    const next: ConfidentialRecordV1 = {
      ...cur,
      revision: cur.revision + 1,
      state: patch.state,
      updatedAt: patch.updatedAt,
      ...(evidence !== undefined ? { evidence } : {}),
    };
    const nextEnv = await this.#seal(next);
    guard?.();
    // Claim on first recording and on a verdict; a carried hash on other transitions (a reorg rollback) is not
    // re-claimed, so history recorded before claims existed is never blocked from rolling back.
    if (txHash !== undefined && (knownTx === undefined || settles(patch.state)))
      check(await this.#claimTx(txHash, recordId), 'P13_RECORD_CONFLICT', 'transaction already belongs to another record');
    const ok = await this.#kv.compareAndSet(key, env, nextEnv);
    if (!ok) fail('P13_RECORD_CONFLICT', 'record changed concurrently', true);
    this.#observe(next);
    return next;
  }

  /** Amount-free list. Envelopes that fail to open are reported as `corrupt` and left untouched. */
  public async list(): Promise<readonly ListEntry[]> {
    const keys = await this.#ownKeys();
    const out: ListEntry[] = [];
    for (const key of keys) {
      const env = await this.#kv.get(key);
      if (env === undefined) continue;
      try {
        const r = await this.#open(env, key.slice(this.#namespace.length + 1));
        this.#observe(r);
        out.push({ status: 'ok', summary: summarize(r) });
      } catch {
        out.push({ status: 'corrupt', key });
      }
    }
    return out;
  }

  /**
   * After a reload or crash: invalidates reviews from an older session epoch (reviewed -> prepared, still bound to the
   * old epoch) and moves submitted records to `unknown` until evidence arrives. Plans from an older epoch stay
   * unreviewable (`stalePlans`): the user re-prepares or cancels them. Authorized records are only counted: the app
   * cannot know whether a signature left the device, so nothing is resent or cancelled automatically.
   */
  public async reconcileAfterReload(currentEpoch: number, nowSec: number): Promise<ReconcileReport> {
    let invalidatedReviews = 0;
    let stalePlans = 0;
    let needsReconciliation = 0;
    let corrupt = 0;
    const entries = await this.list();
    for (const e of entries) {
      if (e.status === 'corrupt') {
        corrupt += 1;
        continue;
      }
      const s = e.summary;
      const r = await this.load(s.recordId);
      if (r === undefined) continue;
      const at = Math.max(nowSec, r.updatedAt);
      if (r.state === 'reviewed' && r.sessionEpoch !== currentEpoch) {
        await this.update(r.recordId, r.revision, { state: 'prepared', updatedAt: at });
        invalidatedReviews += 1;
        stalePlans += 1;
      } else if (r.state === 'prepared' && r.sessionEpoch !== currentEpoch) {
        stalePlans += 1;
      } else if (r.state === 'submitted') {
        await this.update(r.recordId, r.revision, { state: 'unknown', updatedAt: at, evidence: { ...r.evidence, reason: 'reloaded' } });
        needsReconciliation += 1;
      } else if (mayHaveEffect(r.state) && r.state !== 'verified' && r.state !== 'reverted') {
        needsReconciliation += 1;
      }
    }
    return { total: entries.length, invalidatedReviews, stalePlans, needsReconciliation, corrupt };
  }

  /**
   * Exports every stored envelope as-is (ciphertext only) in one backup.
   * @throws {P13Error} `P13_RECORD_LIMIT` above {@link MAX_BACKUP_RECORDS}: use {@link exportBackupPages}.
   */
  public async exportBackup(): Promise<BackupV1> {
    const pages = await this.exportBackupPages(MAX_BACKUP_RECORDS);
    check(pages.length <= 1, 'P13_RECORD_LIMIT', 'too many records for one backup; export pages');
    return pages[0] ?? { schema: 'ghostpay.confidential-backup/v1', namespace: this.#namespace, records: [] };
  }

  /** Exports every stored envelope as backups of at most `pageSize` records, each importable on its own. */
  public async exportBackupPages(pageSize: number = MAX_BACKUP_RECORDS): Promise<readonly BackupV1[]> {
    intIn(pageSize, 1, MAX_BACKUP_RECORDS, 'P13_RECORD_LIMIT');
    const keys = await this.#ownKeys();
    const pages: BackupV1[] = [];
    let records: string[] = [];
    for (const key of keys) {
      const env = await this.#kv.get(key);
      if (env === undefined) continue;
      records.push(encodeBase64Url(env));
      if (records.length === pageSize) {
        pages.push({ schema: 'ghostpay.confidential-backup/v1', namespace: this.#namespace, records });
        records = [];
      }
    }
    if (records.length > 0 || pages.length === 0) pages.push({ schema: 'ghostpay.confidential-backup/v1', namespace: this.#namespace, records });
    return pages;
  }

  /**
   * Restores a backup. Every envelope is opened and validated first (staged); if any fails, nothing is written.
   * A stored record is replaced only by a higher revision of the same plan that keeps its evidence: never by an older
   * or equal revision, another plan under the same id, a branch that drops a possible on-chain effect, or one that
   * loses a recorded transaction hash (audit A1). A record is also not imported when it is verified or reverted
   * without a transaction hash, or when another record of this namespace already holds its hash (claimed here as for
   * `update`). Such cases are counted as conflicts and the local copy is kept.
   */
  public async importBackup(value: unknown): Promise<ImportReport> {
    const b = exactRecord(value, ['schema', 'namespace', 'records'], [], 'P13_RECORD_INVALID');
    check(b['schema'] === 'ghostpay.confidential-backup/v1', 'P13_RECORD_INVALID', 'unknown backup schema');
    check(b['namespace'] === this.#namespace, 'P13_RECORD_INVALID', 'backup belongs to another namespace');
    const items = dataArray(b['records'], MAX_BACKUP_RECORDS, 'P13_RECORD_LIMIT');
    const staged: { env: Uint8Array; record: ConfidentialRecordV1 }[] = [];
    for (const item of items) {
      let env: Uint8Array;
      try {
        env = decodeBase64Url(matchString(item, B64URL_RE, 'P13_RECORD_INVALID'));
      } catch {
        return fail('P13_RECORD_INVALID', 'backup entry is not base64url');
      }
      staged.push({ env, record: await this.#open(env) });
    }
    const ids = staged.map((s) => s.record.recordId);
    check(new Set(ids).size === ids.length, 'P13_RECORD_INVALID', 'duplicate record in backup');
    // Claims use this store's own salt (the backup carries none). Read or create it before the first write, so an
    // unreadable salt refuses the import instead of leaving it half done.
    if (staged.some((s) => s.record.evidence?.txHash !== undefined)) await this.#claimSalt();
    const present = new Set(await this.#ownKeys());
    const inserts = ids.filter((id) => !present.has(this.#key(id))).length;
    // Only growth is capped: an import that inserts nothing (e.g. newer revisions) stays allowed in an over-cap store.
    check(inserts === 0 || present.size + inserts <= this.#maxRecords, 'P13_RECORD_LIMIT', 'record cap would be exceeded');
    let inserted = 0;
    let replacedOlder = 0;
    let keptNewerOrEqual = 0;
    let conflicts = 0;
    for (const { env, record } of staged) {
      const key = this.#key(record.recordId);
      const incomingTx = record.evidence?.txHash;
      if (settles(record.state) && incomingTx === undefined) {
        conflicts += 1;
        continue;
      }
      const existing = await this.#kv.get(key);
      if (existing === undefined) {
        if (incomingTx !== undefined && !(await this.#claimTx(incomingTx, record.recordId))) conflicts += 1;
        else if (await this.#kv.compareAndSet(key, undefined, env)) inserted += 1;
        else conflicts += 1;
        continue;
      }
      let current: ConfidentialRecordV1 | undefined;
      try {
        current = await this.#open(existing, record.recordId);
      } catch {
        current = undefined; // unreadable local copy: keep it, report a conflict, do not overwrite
      }
      if (current === undefined) {
        conflicts += 1;
      } else if (current.revision < record.revision) {
        const txHash = current.evidence?.txHash;
        const safe =
          sameLineage(current, record) &&
          (!mayHaveEffect(current.state) || mayHaveEffect(record.state)) &&
          (txHash === undefined || record.evidence?.txHash === txHash);
        const claimed = safe && (incomingTx === undefined || (await this.#claimTx(incomingTx, record.recordId)));
        if (claimed && (await this.#kv.compareAndSet(key, existing, env))) replacedOlder += 1;
        else conflicts += 1;
      } else if (current.revision === record.revision && !equalBytes(existing, env)) {
        conflicts += 1;
      } else {
        keptNewerOrEqual += 1;
      }
    }
    return { inserted, replacedOlder, keptNewerOrEqual, conflicts };
  }
}

/** In-memory {@link KvPort} (tests and the fixture flow). Values are copied on read and write. */
export function createMemoryKv(): KvPort & { readonly raw: Map<string, Uint8Array> } {
  const raw = new Map<string, Uint8Array>();
  return {
    raw,
    get: (key) => Promise.resolve(raw.has(key) ? Uint8Array.from(raw.get(key) ?? []) : undefined),
    compareAndSet: (key, expected, next) => {
      const cur = raw.get(key);
      const same = cur === undefined ? expected === undefined : expected !== undefined && equalBytes(cur, expected);
      if (same) raw.set(key, Uint8Array.from(next));
      return Promise.resolve(same);
    },
    keys: (prefix) => Promise.resolve([...raw.keys()].filter((k) => k.startsWith(prefix))),
  };
}
