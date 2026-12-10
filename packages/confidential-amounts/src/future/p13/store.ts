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
 * capped. A salt that cannot be opened, or that differs from the one this store already uses, fails closed
 * (`P13_RECORD_CONFLICT`); it is never replaced. A store puts back only the same salt it holds when the key disappears
 * in its session, and re-reads the salt after each claim and refuses the write if it changed meanwhile, so its claims
 * never sit under a salt that is not stored. This hides which hashes were recorded from
 * key-name readers only: it does not hide that claims exist, their number, or anything from a holder of the record key.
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
  /** Optional exact count of all keys, including other namespaces and metadata. Never use a cached estimate. */
  totalKeys?(): Promise<number>;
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
/**
 * Read bound on stored records, independent of the configured cap: tabs racing past a small configured cap must never
 * lock out list, export, import or reconciliation (audit FZ-04).
 */
const MAX_READ_RECORDS = 2 * MAX_STORE_RECORDS;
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
  /**
   * Highest revision seen per record in this session, with its envelope (ciphertext only), for rollback detection and
   * for applying the import rules after the stored entry disappears (lineage, effect, txHash, equal-revision bytes).
   */
  readonly #highWater = new Map<string, { readonly revision: number; readonly env: Uint8Array }>();
  /**
   * Claim salt this store has opened or created, with the stored envelope it last saw. Kept like `#highWater`: storage
   * loss in this session never makes the store claim under a salt that is not stored (see {@link #resolveSalt}).
   */
  #salt: { readonly value: Uint8Array; env: Uint8Array } | undefined;
  /** The salt resolution in flight, shared by concurrent claims of this store. */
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
   * (`ns/claim-salt`) are not record keys and are never returned, so they are not listed, counted, exported or capped.
   * The configured cap is best-effort under concurrent tabs: `create` counts before its compare-and-set, so tabs that all
   * count before any of them writes can each pass and overshoot it. Reads therefore use a fixed bound
   * ({@link MAX_READ_RECORDS}, twice the largest cap) that does not depend on the configured cap, so inspection, export,
   * import and reconciliation never lock out (audit FZ-04); beyond it only a storage writer could have put the records
   * there, and the read is refused as hostile. Writes that add records still enforce the configured cap.
   */
  async #ownKeys(): Promise<string[]> {
    const prefix = `${this.#namespace}/`;
    const keys = (await this.#kv.keys(prefix)).filter((k) => k.startsWith(prefix) && RECORD_ID_RE.test(k.slice(prefix.length)));
    check(keys.length <= MAX_READ_RECORDS, 'P13_RECORD_LIMIT', 'too many records');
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

  #remember(r: ConfidentialRecordV1, env: Uint8Array): void {
    // A newer concurrent write may already have been observed after our CAS committed. Never lower that watermark.
    const seen = this.#highWater.get(r.recordId);
    if (seen === undefined || r.revision > seen.revision) this.#highWater.set(r.recordId, { revision: r.revision, env });
  }

  #observe(r: ConfidentialRecordV1, env: Uint8Array): void {
    const seen = this.#highWater.get(r.recordId)?.revision ?? 0;
    check(r.revision >= seen, 'P13_RECORD_ROLLBACK', 'record revision went backwards');
    this.#remember(r, env);
  }

  /**
   * Opens a stored envelope read from `key` and observes it. A revision below the watermark can be an ordinary in-flight
   * read: another operation of this store committed a newer revision between the read and the open (audit FZ-03). The
   * key is then read once more; the newer stored envelope is returned if it is at or above the watermark. Only a stored
   * revision still below the watermark is a rollback (`P13_RECORD_ROLLBACK`). Returns the envelope actually opened.
   */
  async #openStored(key: string, recordId: string, env: Uint8Array): Promise<{ record: ConfidentialRecordV1; env: Uint8Array }> {
    const r = await this.#open(env, recordId);
    const seen = this.#highWater.get(recordId);
    if (seen === undefined || r.revision >= seen.revision) {
      this.#remember(r, env);
      return { record: r, env };
    }
    const again = await this.#kv.get(key);
    check(again !== undefined, 'P13_RECORD_ROLLBACK', 'record revision went backwards');
    const newer = await this.#open(again, recordId);
    this.#observe(newer, again);
    return { record: newer, env: again };
  }

  #saltKey(): string {
    return `${this.#namespace}/${SALT_NAME}`;
  }

  /** The namespace's claim salt. Concurrent claims of one store share one resolution; a failure is not remembered. */
  #claimSalt(): Promise<Uint8Array> {
    this.#saltLoading ??= this.#resolveSalt().finally(() => {
      this.#saltLoading = undefined;
    });
    return this.#saltLoading;
  }

  /**
   * Reads the salt key on every claim. An unchanged envelope reuses the opened salt. A store that holds a salt and finds
   * the key absent (storage lost in this session) puts the same salt back with compare-and-set, so its claims never sit
   * under a salt that is not stored; a different or unreadable stored salt fails closed. A store that holds no salt
   * creates one when the key is absent and no claim keys exist (both tabs of a race seal a fresh random salt; the loser
   * opens the winner's), and otherwise opens the stored one. Claim keys without a salt mean the salt was removed: a new
   * salt would silently switch off every recorded claim (and the duplicate-settlement guard with it), so that is refused.
   */
  async #resolveSalt(): Promise<Uint8Array> {
    const key = this.#saltKey();
    const aad = new TextEncoder().encode(`${SALT_DOMAIN}${key}`);
    let held = await this.#kv.get(key);
    const known = this.#salt;
    if (known !== undefined && held !== undefined && equalBytes(held, known.env)) return known.value;
    if (held === undefined) {
      if (known === undefined) {
        const prefix = `${this.#namespace}/`;
        const claims = (await this.#kv.keys(prefix)).some((k) => k.startsWith(prefix) && CLAIM_KEY_RE.test(k.slice(prefix.length)));
        check(!claims, 'P13_RECORD_CONFLICT', 'claim salt unreadable');
      }
      const value = known?.value ?? globalThis.crypto.getRandomValues(new Uint8Array(SALT_BYTES));
      const env = await this.#sealer.seal(aad, value);
      if (await this.#kv.compareAndSet(key, undefined, env)) {
        this.#salt = { value, env };
        return value;
      }
      if (known === undefined) value.fill(0);
      held = await this.#kv.get(key);
      check(held !== undefined, 'P13_RECORD_CONFLICT', 'claim salt unreadable');
    }
    let value: Uint8Array;
    try {
      value = await this.#sealer.open(aad, held);
    } catch {
      return fail('P13_RECORD_CONFLICT', 'claim salt unreadable');
    }
    check(value.length === SALT_BYTES, 'P13_RECORD_CONFLICT', 'claim salt unreadable');
    // Another envelope of the same salt (a tab that restored it) is fine; a different salt is not, because claims made
    // under the two salts could not see each other.
    if (known !== undefined) check(equalBytes(value, known.value), 'P13_RECORD_CONFLICT', 'claim salt unreadable');
    this.#salt = { value: known?.value ?? value, env: held };
    return this.#salt.value;
  }

  /**
   * Claim key of a transaction hash: `<ns>/tx-` plus the sha256 of domain, claim salt, namespace and hash. The hash is
   * public and the namespace is a plaintext key prefix, so the salt (readable only with the record key) is what keeps a
   * reader of the key names from testing candidate hashes against them.
   */
  async #claimKey(txHash: string): Promise<string> {
    const salt = await this.#claimSalt();
    return `${this.#namespace}/tx-${sha256(concat([stringToBytes(CLAIM_DOMAIN), salt, stringToBytes(`${this.#namespace}\n${txHash}`)])).slice(2)}`;
  }

  /**
   * Claims `txHash` for `recordId` with compare-and-set: exactly one of two racing records wins. Returns true if the
   * hash is now (or already was) held by `recordId`, false if another record holds it or the claim cannot be read. The
   * claim value is sealed with an AAD that binds it to its key.
   */
  async #claimTx(txHash: string, recordId: string): Promise<boolean> {
    const key = await this.#claimKey(txHash);
    const aad = new TextEncoder().encode(`${CLAIM_DOMAIN}${key}`);
    if (await this.#kv.compareAndSet(key, undefined, await this.#sealer.seal(aad, hexToBytes(recordId)))) {
      await this.#assertSaltStill();
      return true;
    }
    const held = await this.#kv.get(key);
    if (held === undefined) return false; // vanished between the two calls: let the caller retry rather than assume
    let mine: boolean;
    try {
      mine = equalBytes(await this.#sealer.open(aad, held), hexToBytes(recordId));
    } catch {
      return false; // unreadable claim: keep it, refuse
    }
    if (mine) await this.#assertSaltStill();
    return mine;
  }

  /**
   * Closes the check-then-use window of the claim salt (audit FZ-01): the salt is resolved before the claim key is
   * written, so the salt key may have disappeared meanwhile and another tab may have created a new salt and claimed the
   * same hash under it. After the claim, the stored salt must still be the one this store claimed under; otherwise the
   * claim is refused (`P13_RECORD_CONFLICT`) before the record is written. The orphan claim key stays (claims are never
   * released; it only ever refuses).
   */
  async #assertSaltStill(): Promise<void> {
    const known = this.#salt;
    const stored = await this.#kv.get(this.#saltKey());
    check(known !== undefined && stored !== undefined, 'P13_RECORD_CONFLICT', 'claim salt changed');
    if (equalBytes(stored, known.env)) return;
    // Another envelope of the same salt (a tab that put it back) is still the same salt.
    let value: Uint8Array;
    try {
      value = await this.#sealer.open(new TextEncoder().encode(`${SALT_DOMAIN}${this.#saltKey()}`), stored);
    } catch {
      return fail('P13_RECORD_CONFLICT', 'claim salt changed');
    }
    check(equalBytes(value, known.value), 'P13_RECORD_CONFLICT', 'claim salt changed');
  }

  /** Stores a new record (revision 1, state `prepared`). @throws `P13_RECORD_CONFLICT` if the id exists. */
  public async create(input: ConfidentialRecordV1, guard?: CommitGuard): Promise<RecordSummary> {
    // Validate and store one decoded snapshot, never the caller's object (audit A4).
    const r = decodeRecord(encodeRecord(input));
    check(r.revision === 1 && r.state === 'prepared', 'P13_RECORD_INVALID', 'new records start prepared at revision 1');
    // A hash is recorded (and claimed) by update only.
    check(r.evidence?.txHash === undefined, 'P13_RECORD_INVALID', 'new records carry no transaction hash');
    // An id this session has already seen is never created again, even if its stored entry has disappeared: the
    // write would commit a revision 1 over a possible effect and then fail the watermark check.
    check(!this.#highWater.has(r.recordId), 'P13_RECORD_CONFLICT', 'record id already exists');
    // The database-wide count upper-bounds this namespace. Keep the exact check near the limit and for legacy ports.
    const total = await this.#kv.totalKeys?.();
    if (total === undefined || !Number.isSafeInteger(total) || total < 0 || total >= this.#maxRecords) {
      check((await this.#ownKeys()).length < this.#maxRecords, 'P13_RECORD_LIMIT', 'record cap reached');
    }
    const env = await this.#seal(r);
    guard?.();
    const ok = await this.#kv.compareAndSet(this.#key(r.recordId), undefined, env);
    check(ok, 'P13_RECORD_CONFLICT', 'record id already exists');
    // Committed: another operation of this store may already have observed a newer revision (audit FZ-02), so only
    // raise the watermark, never check it here.
    this.#remember(r, env);
    return summarize(r);
  }

  /** Loads and verifies a record; `undefined` if absent. */
  public async load(recordId: string): Promise<ConfidentialRecordV1 | undefined> {
    matchString(recordId, RECORD_ID_RE, 'P13_RECORD_INVALID');
    const env = await this.#kv.get(this.#key(recordId));
    if (env === undefined) return undefined;
    return (await this.#openStored(this.#key(recordId), recordId, env)).record;
  }

  /**
   * Applies `patch` if the stored revision equals `expectedRevision` and the lifecycle allows the transition.
   * `verified` / `reverted` need the matching evidence reason from `interpretEvidence` and a transaction hash (named in
   * the patch; a hash already on the record must be the one named). A hash is claimed for one record per namespace when
   * first recorded and again when a verdict is filed. The store persists state; it does not authorise settlement (the
   * gate does).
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
    const read = await this.#kv.get(key);
    check(read !== undefined, 'P13_RECORD_INVALID', 'record not found');
    // `env` is the envelope actually opened: it is the compare-and-set expectation below.
    const { record: cur, env } = await this.#openStored(key, recordId, read);
    if (cur.revision !== expectedRevision) fail('P13_RECORD_CONFLICT', 'record changed concurrently', true);
    assertTransition(cur.state, patch.state);
    if (patch.state === 'verified') check(patch.evidence?.reason === 'delivered', 'P13_TRANSITION', 'verified needs delivery evidence');
    if (patch.state === 'reverted') check(patch.evidence?.reason === 'reverted', 'P13_TRANSITION', 'reverted needs revert evidence');
    // Only a record that may have had an on-chain effect can record (and so permanently claim) a transaction hash:
    // unsent or cancelled local work must never squat the claim of the record that paid (audit SB-01).
    if (patch.evidence?.txHash !== undefined)
      check(mayHaveEffect(patch.state), 'P13_TRANSITION', 'a record without a possible effect cannot record a transaction');
    check(Number.isSafeInteger(patch.updatedAt) && patch.updatedAt >= cur.updatedAt, 'P13_RECORD_INVALID', 'time went backwards');
    // A recorded transaction hash is permanent: later evidence may never replace it, so the import rule (audit A1) can
    // treat any changed or missing hash as real divergence. Terminal evidence (verified/reverted) must name that hash
    // explicitly, so delivery observed on a replacement transaction is never recorded under the original hash; only
    // non-terminal evidence carries it forward.
    const knownTx = cur.evidence?.txHash;
    if (knownTx !== undefined && patch.evidence?.txHash !== undefined)
      check(patch.evidence.txHash === knownTx, 'P13_TRANSITION', 'evidence would replace the recorded transaction');
    if (knownTx !== undefined && (patch.state === 'verified' || patch.state === 'reverted'))
      check(patch.evidence?.txHash === knownTx, 'P13_TRANSITION', 'terminal evidence must name the recorded transaction');
    const evidence = patch.evidence === undefined || knownTx === undefined || patch.evidence.txHash !== undefined
      ? patch.evidence
      : { ...patch.evidence, txHash: knownTx };
    // A settled verdict needs a hash: nothing else can key the duplicate-settlement guard.
    const txHash = evidence?.txHash;
    if (settles(patch.state)) check(txHash !== undefined, 'P13_TRANSITION', 'a verdict needs a recorded transaction hash');
    // A reorg re-files a verified or reverted record as pending: the terminal reason (delivered / reverted) was a
    // verdict about the old chain view and must not survive as current evidence. Only the recorded hash is kept.
    const { evidence: curEvidence, ...curRest } = cur;
    const leavesTerminal = (cur.state === 'verified' || cur.state === 'reverted') && patch.state !== cur.state;
    const carried = leavesTerminal && evidence === undefined ? (knownTx !== undefined ? { txHash: knownTx } : undefined) : (evidence ?? curEvidence);
    const next: ConfidentialRecordV1 = {
      ...curRest,
      revision: cur.revision + 1,
      state: patch.state,
      updatedAt: patch.updatedAt,
      ...(carried !== undefined ? { evidence: carried } : {}),
    };
    const nextEnv = await this.#seal(next);
    guard?.();
    // Claim on first recording and on a verdict. A hash carried on other transitions (a reorg leaving a verdict) is not
    // re-claimed, so history recorded before claims existed is never blocked from rolling back.
    if (txHash !== undefined && (knownTx === undefined || settles(patch.state)))
      check(await this.#claimTx(txHash, recordId), 'P13_RECORD_CONFLICT', 'transaction already belongs to another record');
    const ok = await this.#kv.compareAndSet(key, env, nextEnv);
    if (!ok) fail('P13_RECORD_CONFLICT', 'record changed concurrently', true);
    // Committed: never report it as a rollback because this store already observed a newer revision (audit FZ-02).
    this.#remember(next, nextEnv);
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
        // A same-store write racing this read is re-read, not reported (audit FZ-03); a genuine rollback stays `corrupt`.
        const { record: r } = await this.#openStored(key, key.slice(this.#namespace.length + 1), env);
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
    const [page] = await this.#exportPages(MAX_BACKUP_RECORDS, false);
    return page;
  }

  /** Exports every stored envelope as backups of at most `pageSize` records, each importable on its own. */
  public async exportBackupPages(pageSize: number = MAX_BACKUP_RECORDS): Promise<readonly BackupV1[]> {
    intIn(pageSize, 1, MAX_BACKUP_RECORDS, 'P13_RECORD_LIMIT');
    return this.#exportPages(pageSize, true);
  }

  async #exportPages(pageSize: number, allowMorePages: boolean): Promise<[BackupV1, ...BackupV1[]]> {
    const keys = await this.#ownKeys();
    const page = (records: string[]): BackupV1 => ({ schema: 'ghostpay.confidential-backup/v1', namespace: this.#namespace, records });
    let records: string[] = [];
    const pages: [BackupV1, ...BackupV1[]] = [page(records)];
    for (const key of keys) {
      const env = await this.#kv.get(key);
      if (env === undefined) continue;
      if (records.length === pageSize) {
        check(allowMorePages, 'P13_RECORD_LIMIT', 'too many records for one backup; export pages');
        records = [];
        pages.push(page(records));
      }
      records.push(encodeBase64Url(env));
    }
    return pages;
  }

  /**
   * Restores a backup. Every envelope is opened and validated first (staged); if any fails, nothing is written.
   * A stored record is replaced only by a higher revision of the same plan that keeps its evidence: never by an older
   * or equal revision, another plan under the same id, a branch that drops a possible on-chain effect, or one that
   * loses a recorded transaction hash (audit A1). A record is also not imported when another record of this namespace
   * already holds its transaction hash (claimed here as for `update`). Such cases are counted as conflicts and the local
   * copy is kept. A verified or reverted record without a hash (written before verdicts needed one) is still imported:
   * it names no transaction, so it claims none.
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
    const present = new Set(await this.#ownKeys());
    const inserts = ids.filter((id) => !present.has(this.#key(id))).length;
    // Only growth is capped: an import that inserts nothing (e.g. newer revisions) stays allowed in an over-cap store.
    check(inserts === 0 || present.size + inserts <= this.#maxRecords, 'P13_RECORD_LIMIT', 'record cap would be exceeded');
    // Claims use this store's own salt (the backup carries none). Read or create it after every refusal check and before
    // the first record write, so an unreadable salt refuses the import instead of leaving it half done.
    if (staged.some((s) => s.record.evidence?.txHash !== undefined)) await this.#claimSalt();
    let inserted = 0;
    let replacedOlder = 0;
    let keptNewerOrEqual = 0;
    let conflicts = 0;
    for (const { env, record } of staged) {
      const key = this.#key(record.recordId);
      const incomingTx = record.evidence?.txHash;
      // A record that cannot have had an on-chain effect never records a transaction hash (audit SB-01): such a backup
      // entry (written before that rule) is a conflict and never claims its hash.
      if (incomingTx !== undefined && !mayHaveEffect(record.state)) {
        conflicts += 1;
        continue;
      }
      const stored = await this.#kv.get(key);
      if (stored === undefined) {
        // Storage disappearance must not erase what this session already learned about a possible effect: apply the
        // same rules as against a local copy, to the last envelope this session observed for the id.
        if (!(await this.#acceptsAfterLoss(record, env)) || (incomingTx !== undefined && !(await this.#claimTx(incomingTx, record.recordId)))) {
          conflicts += 1;
          continue;
        }
        if (await this.#kv.compareAndSet(key, undefined, env)) {
          this.#remember(record, env);
          inserted += 1;
        }
        else conflicts += 1;
        continue;
      }
      let current: ConfidentialRecordV1 | undefined;
      let existing = stored;
      try {
        // `existing` is the envelope actually opened (a same-store write racing this read is re-read once).
        ({ record: current, env: existing } = await this.#openStored(key, record.recordId, stored));
      } catch {
        current = undefined; // unreadable or rolled-back local copy: keep it, report a conflict, do not overwrite
      }
      if (current === undefined) {
        conflicts += 1;
      } else if (current.revision < record.revision) {
        const claimed = safeSuccessor(current, record) && (incomingTx === undefined || (await this.#claimTx(incomingTx, record.recordId)));
        if (claimed && (await this.#kv.compareAndSet(key, existing, env))) {
          this.#remember(record, env);
          replacedOlder += 1;
        }
        else conflicts += 1;
      } else if (current.revision === record.revision && !equalBytes(existing, env)) {
        conflicts += 1;
      } else {
        keptNewerOrEqual += 1;
      }
    }
    return { inserted, replacedOlder, keptNewerOrEqual, conflicts };
  }

  /** Import rules for a record whose stored entry is absent, checked against this session's last observation. */
  async #acceptsAfterLoss(record: ConfidentialRecordV1, env: Uint8Array): Promise<boolean> {
    const seen = this.#highWater.get(record.recordId);
    if (seen === undefined) return true;
    if (record.revision < seen.revision) return false;
    if (record.revision === seen.revision) return equalBytes(seen.env, env);
    let prior: ConfidentialRecordV1;
    try {
      prior = await this.#open(seen.env, record.recordId);
    } catch {
      return false;
    }
    return safeSuccessor(prior, record);
  }
}

/**
 * True if `next` may replace `current` (a lower revision): same plan, keeps a possible on-chain effect and keeps a
 * recorded transaction hash (audit A1).
 */
function safeSuccessor(current: ConfidentialRecordV1, next: ConfidentialRecordV1): boolean {
  const txHash = current.evidence?.txHash;
  return (
    sameLineage(current, next) &&
    (!mayHaveEffect(current.state) || mayHaveEffect(next.state)) &&
    (txHash === undefined || next.evidence?.txHash === txHash)
  );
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
    totalKeys: () => Promise.resolve(raw.size),
    keys: (prefix) => Promise.resolve([...raw.keys()].filter((k) => k.startsWith(prefix))),
  };
}
