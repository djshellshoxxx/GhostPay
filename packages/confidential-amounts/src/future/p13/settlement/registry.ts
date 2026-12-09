/**
 * GP-P13-CV local reservation and evidence registry (spec SETTLEMENT-VERIFICATION.md section 6).
 * One sealed document under one key records which invoice is reserved, being signed, submitted, bound to verified
 * evidence or released. Sealing with AAD = key keeps record ids, tx hashes and digests out of plaintext storage; compare-and-set
 * makes multi-entry updates atomic. This is local integrity only, not protocol replay protection. Dormant library code:
 * nothing here signs, submits or contacts a network. Digest forms: `invoiceDigest` is `keccak256:` + 64 lowercase hex (the P13
 * invoice digest), `statementDigest` and `evidenceKeyDigest` are `sha256:`; any other tag is refused. A document that fails to open, decode or validate is refused and
 * never repaired silently.
 *
 * What the registry does and does not promise about a broadcast hash:
 *  - the first hash reported for an entry is kept: an entry holds one tx, and a hash another entry already holds on the
 *    same chain is not stored twice;
 *  - `markSubmitted` writes `submitted` only for an entry in `signing` (or idempotently for one that holds the same hash).
 *    An entry in `locked`, or `released` without a tx, is moved to `manual-review` (storing the hash when no other entry
 *    holds it) and the call ends in `P13_RECORD_CONFLICT`. An entry already in review stores the hash only when it holds
 *    none and nobody else holds it, otherwise it gets no write; the call always ends in `P13_RECORD_CONFLICT`. Exceptions:
 *    `released` holding the same hash is `P13_TRANSITION` with no write; `signing` with a hash another entry holds is
 *    `P13_RECORD_CONFLICT` with no write and no move; an entry holding another tx is moved to review keeping its own tx;
 *    an unknown record id is `P13_TRANSITION` and the hash is not stored anywhere;
 *  - a cancelled signing attempt stays in the document as a released entry that keeps its `attempt` and holds no tx (a
 *    tombstone), so it is never pruned and a late hash for it lands in its own review entry.
 * Caller rule: call `markSigning` before the wallet is asked to sign. Record ids are random 128-bit values and are never
 * reused for another invoice. This is a rule for callers, not something the registry enforces: a late hash for a reused id
 * after the prune of an abandoned entry ends in `P13_RECORD_CONFLICT` in every state of the new reservation except
 * `signing` (a `locked` or tx-less entry goes to `manual-review` with it, an entry holding another tx goes to review
 * keeping its own). `markSigning` does not check which reservation it reaches, so a caller that signed and called
 * `markSigning` on a reused id (another tab abandoned and pruned its entry and reserved the id again in between) has its
 * hash recorded as `submitted` under the other invoice.
 */
import { canonicalize, parseStrictJson } from '@ghostpay/invoice-schema';
import { assertDigest, type Digest } from '../asset.js';
import type { RecordSealer } from '../cipher.js';
import { check, fail } from '../errors.js';
import { isP13State, type P13State } from '../lifecycle.js';
import { dataArray, intIn, matchString } from '../strict.js';
import { copyUint8, intrinsicUint8Length } from './bytes.js';
import { evidenceKeyDigest } from './evidence-key.js';
import { ownRecord } from './own-record.js';
import type { KvPort } from '../store.js';
import { LIMITS, type RegistryEntryV1, type RegistryPhase } from './model.js';

const SCHEMA = 'ghostpay.p13.settlement-registry/v1';
const NAMESPACE_RE = /^[a-z0-9][a-z0-9:_-]{0,127}$/;
const RECORD_ID_RE = /^[0-9a-f]{32}$/;
const TX_HASH_RE = /^0x[0-9a-f]{64}$/;
const ATTEMPT_RE = /^[0-9a-f]{32}$/;
const PHASES: readonly RegistryPhase[] = ['locked', 'signing', 'submitted', 'bound', 'released', 'manual-review'];
const ENTRY_KEYS = ['recordId', 'invoiceDigest', 'statementDigest', 'phase', 'chainId', 'txHash', 'evidenceKeyDigest', 'attempt'];
const BAD = 'P13_RECORD_INVALID' as const;
const ROLLBACK = 'P13_RECORD_ROLLBACK' as const;

/**
 * Single-write phase changes the operations perform. For an entry the reader holds strictly (see {@link checkDescends})
 * a newer document must be reachable from its last seen phase through these (transitively); anything else is a rollback
 * replayed past the old head (spec section 6). Which rows a reader checks: every row except `locked` (an entry last
 * seen `locked` without a tx or attempt is lenient) and, for `released`, only when the entry last seen there held a tx or
 * an attempt (a cancelled tombstone); an abandoned `released` entry (no tx, no attempt) is lenient too. `signing ->
 * released` is `cancelSigning` (the attempt is kept). The closure is coarse: `signing` reaches every phase but `locked` through
 * `submitted` either way, so the attempt and tx rules in {@link checkDescends} do the fine work. `locked -> manual-review` is a `markSubmitted` that found no
 * recorded signing attempt.
 */
const STEPS: Readonly<Record<RegistryPhase, readonly RegistryPhase[]>> = {
  locked: ['signing', 'released', 'manual-review'],
  signing: ['submitted', 'released'],
  submitted: ['bound', 'released', 'manual-review'],
  bound: ['submitted', 'released', 'manual-review'],
  released: ['bound', 'manual-review'],
  'manual-review': [],
};

/** Transitive closure of {@link STEPS}, each phase reaching itself. */
const REACH: Readonly<Record<RegistryPhase, ReadonlySet<RegistryPhase>>> = (() => {
  const out = {} as Record<RegistryPhase, ReadonlySet<RegistryPhase>>;
  for (const from of PHASES) {
    const seen = new Set<RegistryPhase>([from]);
    for (const p of seen) for (const q of STEPS[p]) seen.add(q);
    out[from] = seen;
  }
  return out;
})();

/** Why a bound or submitted entry is released. Both are driven by the caller's RPC chain view (RPC-trusted). */
export type ReleaseReason = 'reorged' | 'reverted';

/** Result of {@link compareWithRecord}. */
export type RegistryComparison = 'consistent' | 'record-behind' | 'manual-review';

/** Injected dependencies of {@link createSettlementRegistry}. */
export interface SettlementRegistryDeps {
  readonly kv: KvPort;
  readonly sealer: RecordSealer;
  /** Profile/network scope; same shape as the record store namespace. */
  readonly namespace: string;
}

/** Local settlement registry. Every operation is async and returns frozen entries. */
export interface SettlementRegistry {
  /**
   * New `locked` entry (writes). Idempotent for identical data, with no write and without resetting the entry's phase;
   * another live entry for the invoice, or the same record id with other data -> `P13_RECORD_CONFLICT`; a full document
   * -> `P13_RECORD_LIMIT`. Record ids must be random 128-bit values and never reused for another invoice.
   */
  reserve(recordId: string, invoiceDigest: Digest, statementDigest: Digest, chainId: number): Promise<RegistryEntryV1>;
  /** `locked -> released` (writes; nothing was signed). Idempotent without a write once released without a tx; a `signing` entry -> `P13_TRANSITION`. */
  abandon(recordId: string): Promise<RegistryEntryV1>;
  /**
   * `locked -> signing` (writes), called before the wallet is asked to sign. `attempt` is a caller-chosen 32-char lowercase
   * hex nonce stored in the entry; idempotent without a write for the same attempt, another attempt ->
   * `P13_RECORD_CONFLICT`; any other phase -> `P13_TRANSITION`.
   */
  markSigning(recordId: string, attempt: string): Promise<RegistryEntryV1>;
  /**
   * `signing -> released` with the matching attempt (writes), for a wallet that refused definitively. The attempt is kept
   * on the released entry (a tombstone: released, no tx, attempt non-null), which `prune` never removes. Repeating it with
   * the same attempt on that entry returns it without a write; another attempt on a signing or cancelled entry ->
   * `P13_RECORD_CONFLICT`; any other entry (abandoned, holding a tx, any other phase) -> `P13_TRANSITION`.
   */
  cancelSigning(recordId: string, attempt: string): Promise<RegistryEntryV1>;
  /**
   * Records the broadcast hash. Writes happen as follows:
   *  - `signing` -> `submitted` with the hash (clears the attempt), unless another entry holds `(chainId, txHash)`:
   *    `P13_RECORD_CONFLICT`, no write;
   *  - `locked` (`markSigning` was never called, or the entry is another reservation that reuses a pruned record id) and
   *    `released` without a tx (abandoned, or a cancelled attempt): the entry moves to `manual-review` storing the hash
   *    (and keeping its `chainId`) unless another entry already holds that hash, then `P13_RECORD_CONFLICT`;
   *  - `submitted`, `bound` or `released` holding another tx: the entry moves to `manual-review` and keeps its own tx (an
   *    entry holds one; the new hash is not stored), then `P13_RECORD_CONFLICT`;
   *  - `manual-review`: always `P13_RECORD_CONFLICT`. It stores the hash only when the entry holds none and no other
   *    entry holds it; the same hash again (a lost-acknowledgment retry) or another hash writes nothing.
   * No write: the same hash on `submitted` or `bound` is idempotent; on `released` it is `P13_TRANSITION` (the tx was
   * reverted); an unknown record id is `P13_TRANSITION`.
   * The signing attempt is readable, so it guards against mistakes, not against another tab. The registry keeps the first
   * hash reported for an entry, it cannot prove a hash is the one the wallet broadcast.
   */
  markSubmitted(recordId: string, txHash: string): Promise<RegistryEntryV1>;
  /**
   * `submitted -> bound` for the recorded `(chainId, txHash)` only, with `evidenceKeyDigest` equal to
   * `evidenceKeyDigest(chainId, txHash)` (else `P13_RECORD_CONFLICT`). Writes for `submitted -> bound`, for `released ->
   * bound` (a reverted tx re-included), and `released -> manual-review` when the invoice is held elsewhere (then
   * `P13_RECORD_CONFLICT`); idempotent without a write for `bound`; `locked` and `signing` -> `P13_TRANSITION`;
   * then another tx or chain, or an entry without a tx (abandoned, or a cancelled attempt), -> `P13_RECORD_CONFLICT`;
   * then a `manual-review` entry holding that tx -> `P13_RECORD_CONFLICT` without a write (the code the call that moved
   * it to review returned, so a repeat after a lost acknowledgment gets the same answer).
   */
  bindEvidence(recordId: string, chainId: number, txHash: string, evidenceKeyDigest: Digest): Promise<RegistryEntryV1>;
  /**
   * `reorged`: `bound -> submitted`; `reverted`: `submitted|bound -> released` (both write). For an entry that holds a tx,
   * `chainId` and `txHash` must equal the recorded ones (`P13_RECORD_CONFLICT`, entry unchanged). Repeats are idempotent
   * without a write. RPC-trusted: the caller's RPC chain view drives this, and the registry cannot check it against the
   * chain.
   */
  release(recordId: string, reason: ReleaseReason, chainId: number, txHash: string): Promise<RegistryEntryV1>;
  /**
   * Removes released entries that never held a tx and never held a signing attempt (abandoned before signing) and returns
   * the ones it removed (one write). Unknown record ids are ignored (already pruned), so a repeat after a lost
   * acknowledgment succeeds, writes nothing and returns nothing. Any known entry that is not such a released entry,
   * including a cancelled signing attempt (a late hash may still arrive for it), -> `P13_TRANSITION` and nothing is
   * removed. Entries that held a tx or a signing attempt are never pruned, so the entry cap is a lifetime bound for both.
   * A record id may be reserved again after its prune; readers that last saw it abandoned accept that (see the descent
   * rule).
   */
  prune(recordIds: readonly string[]): Promise<readonly RegistryEntryV1[]>;
  get(recordId: string): Promise<RegistryEntryV1 | undefined>;
  list(): Promise<readonly RegistryEntryV1[]>;
}

interface Doc {
  readonly generation: number;
  readonly entries: readonly RegistryEntryV1[];
}

interface Outcome<T = RegistryEntryV1> {
  readonly result: T;
  /** Entries to write (absent: nothing to write, `result` is returned). */
  readonly next?: readonly RegistryEntryV1[];
  /** After a successful write, fail with a conflict instead of returning `result`. */
  readonly conflict?: boolean;
}

const enc = new TextEncoder();

function freezeEntry(e: RegistryEntryV1): RegistryEntryV1 {
  return Object.freeze({ ...e });
}

const INVOICE_DIGEST_RE = /^keccak256:[0-9a-f]{64}$/;
const SHA256_DIGEST_RE = /^sha256:[0-9a-f]{64}$/;

/**
 * One spelling per digest: the invoice digest is P13's own keccak256 form, the statement and evidence-key digests are
 * sha256. The same 64 hex under the other tag is refused, so one invoice cannot hold two keys.
 */
function digestField(v: unknown, re: RegExp): Digest {
  try {
    return assertDigest(matchString(v, re, BAD));
  } catch {
    return fail(BAD, 'invalid digest');
  }
}

function toJson(e: RegistryEntryV1): Record<string, unknown> {
  return {
    recordId: e.recordId,
    invoiceDigest: e.invoiceDigest,
    statementDigest: e.statementDigest,
    phase: e.phase,
    chainId: e.chainId,
    txHash: e.txHash,
    evidenceKeyDigest: e.evidenceKeyDigest,
    attempt: e.attempt,
  };
}

function decodeEntry(v: unknown): RegistryEntryV1 {
  const r = ownRecord(v, ENTRY_KEYS, [], BAD);
  const phase = r['phase'];
  check(typeof phase === 'string' && (PHASES as readonly string[]).includes(phase), BAD, 'invalid phase');
  const txHash = r['txHash'] === null ? null : matchString(r['txHash'], TX_HASH_RE, BAD);
  const evidence = r['evidenceKeyDigest'] === null ? null : digestField(r['evidenceKeyDigest'], SHA256_DIGEST_RE);
  const attempt = r['attempt'] === null ? null : matchString(r['attempt'], ATTEMPT_RE, BAD);
  const entry: RegistryEntryV1 = {
    recordId: matchString(r['recordId'], RECORD_ID_RE, BAD),
    invoiceDigest: digestField(r['invoiceDigest'], INVOICE_DIGEST_RE),
    statementDigest: digestField(r['statementDigest'], SHA256_DIGEST_RE),
    phase: phase as RegistryPhase,
    chainId: intIn(r['chainId'], 1, Number.MAX_SAFE_INTEGER, BAD),
    txHash,
    evidenceKeyDigest: evidence,
    attempt,
  };
  // `released` may lack a tx (abandoned or cancelled); `manual-review` lacks one when the late hash it was given was
  // already held by another entry.
  check((entry.phase !== 'locked' && entry.phase !== 'signing') || entry.txHash === null, BAD, 'unsent entry has a tx');
  check((entry.phase !== 'submitted' && entry.phase !== 'bound') || entry.txHash !== null, BAD, 'submitted entry lacks a tx');
  // An attempt is held only while signing, or by a released entry without a tx (a cancelled attempt, the tombstone);
  // every write that leaves those states clears it.
  check(entry.phase !== 'signing' || attempt !== null, BAD, 'signing entry lacks its attempt');
  check(attempt === null || ((entry.phase === 'signing' || entry.phase === 'released') && entry.txHash === null), BAD, 'attempt does not match the entry');
  check(entry.phase === 'bound' || entry.evidenceKeyDigest === null, BAD, 'evidence on an unbound entry');
  check(
    entry.phase !== 'bound' || (entry.txHash !== null && entry.evidenceKeyDigest === evidenceKeyDigest(entry.chainId, entry.txHash)),
    BAD,
    'bound entry lacks its own evidence key',
  );
  return freezeEntry(entry);
}

/** Cross-entry invariants of a decoded, sorted entry list. Violations are refused, never repaired. */
function checkInvariants(entries: readonly RegistryEntryV1[]): void {
  const txs = new Set<string>();
  const live = new Set<string>();
  let previous = '';
  for (const e of entries) {
    check(e.recordId > previous, BAD, 'entries unsorted or duplicated');
    previous = e.recordId;
    if (e.txHash !== null) {
      const tx = `${String(e.chainId)}:${e.txHash}`;
      check(!txs.has(tx), BAD, 'duplicate transaction');
      txs.add(tx);
    }
    // `manual-review` is exempt: a released entry re-included on chain while another entry holds its invoice is moved
    // to review (spec rule), which legitimately leaves two claims on one invoice until a human resolves them.
    if (e.phase !== 'released' && e.phase !== 'manual-review') {
      check(!live.has(e.invoiceDigest), BAD, 'duplicate live invoice');
      live.add(e.invoiceDigest);
    }
  }
}

/**
 * An entry last seen `locked` or `released` with neither a tx nor a signing attempt was never signed: another writer may
 * have abandoned it, pruned it and reserved its record id again (by chance of the id, or by the same caller), so a reader
 * that only saw it in such a state requires nothing of it: it may vanish, come back with other digests, another chain or
 * any phase. Every other entry is held strictly: a `signing` entry and a cancelled tombstone (released, attempt kept) can
 * never be pruned, because a late hash may still arrive for them.
 */
function mayHaveBeenReleased(p: RegistryEntryV1): boolean {
  return p.txHash === null && p.attempt === null && (p.phase === 'locked' || p.phase === 'released');
}

/**
 * A newer document must follow from the last one this object saw by legitimate writes. Entries last seen without a tx or
 * attempt in `locked` or `released` ({@link mayHaveBeenReleased}) are not checked. Every other entry (it held a tx or a
 * signing attempt, is `signing`, `submitted` or `bound`, or is in `manual-review`) must not vanish, nothing it binds to
 * changes (chain, invoice, statement), a recorded tx never changes or disappears, phases only move along the allowed
 * steps, and a signing attempt only stays the same (`signing` or the released tombstone) or is cleared by a write that
 * records a tx or moves the entry to review (`signing -> submitted`, which may then be bound or released with that tx
 * by other writers, or `manual-review`); a `signing` or `released` entry that lost its attempt and holds no tx is the
 * old cancel and is refused. A cancelled tombstone is followed only by itself or by `manual-review`. A `manual-review` entry without a tx may gain the late tx a
 * broadcaster reported. A fresh object has seen nothing and cannot check (spec section 6). Records that held a tx or an
 * attempt are never pruned, so the strict part cannot be hit by a legitimate prune.
 */
function checkDescends(seen: readonly RegistryEntryV1[], next: readonly RegistryEntryV1[]): void {
  const byId = new Map(next.map((e) => [e.recordId, e]));
  for (const p of seen) {
    if (mayHaveBeenReleased(p)) continue;
    const n = byId.get(p.recordId);
    check(n !== undefined, ROLLBACK, 'registry entry disappeared');
    check(
      n.chainId === p.chainId && n.invoiceDigest === p.invoiceDigest && n.statementDigest === p.statementDigest,
      ROLLBACK,
      'registry entry changed',
    );
    check(REACH[p.phase].has(n.phase), ROLLBACK, 'registry entry moved backwards');
    check(p.txHash === null || n.txHash === p.txHash, ROLLBACK, 'registry entry tx changed');
    // Only `signing` and `released` can carry an attempt (decode invariant), and then it is the one last seen.
    check(p.attempt === null || n.attempt === null || n.attempt === p.attempt, ROLLBACK, 'registry entry attempt changed');
    // The attempt is cleared by every write that records a tx (`signing -> submitted`, then possibly `released` with that tx
    // or `bound`) or moves the entry to review. A `signing` or `released` entry without a tx that lost it is the old cancel.
    check(
      p.attempt === null || n.attempt !== null || n.txHash !== null || (n.phase !== 'signing' && n.phase !== 'released'),
      ROLLBACK,
      'registry entry attempt cleared',
    );
    // A cancelled tombstone (released, no tx) is followed only by itself or by `manual-review` (the late hash); a hash
    // reported for it never makes it `submitted`, `bound` or `released` with a tx.
    check(
      p.phase !== 'released' || p.txHash !== null || n.phase === 'manual-review' || (n.phase === 'released' && n.txHash === null),
      ROLLBACK,
      'registry entry moved backwards',
    );
  }
}

function decodeDoc(bytes: Uint8Array): Doc {
  let text: string;
  let raw: unknown;
  try {
    text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
    raw = parseStrictJson(text);
  } catch {
    return fail(BAD, 'registry is not strict JSON');
  }
  const r = ownRecord(raw, ['schema', 'generation', 'entries'], [], BAD);
  check(r['schema'] === SCHEMA, BAD, 'unknown registry schema');
  const generation = intIn(r['generation'], 1, Number.MAX_SAFE_INTEGER, BAD);
  check(Array.isArray(r['entries']), BAD, 'expected an array');
  check(r['entries'].length <= LIMITS.registryEntries, 'P13_RECORD_LIMIT', 'too many entries');
  const entries = dataArray(r['entries'], LIMITS.registryEntries, BAD).map(decodeEntry);
  // Decoded fields are strings and safe integers only, so canonicalization cannot throw here.
  const canonical = canonicalize({ schema: SCHEMA, generation, entries: entries.map(toJson) });
  check(canonical === text, BAD, 'registry is not canonical');
  checkInvariants(entries);
  return { generation, entries };
}

function equalBytes(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= (a[i] ?? 0) ^ (b[i] ?? 0);
  return diff === 0;
}

function validRecordId(v: unknown): string {
  return matchString(v, RECORD_ID_RE, BAD);
}

function validTx(v: unknown): string {
  return matchString(v, TX_HASH_RE, BAD);
}

function validChain(v: unknown): number {
  return intIn(v, 1, Number.MAX_SAFE_INTEGER, BAD);
}

function validAttempt(v: unknown): string {
  return matchString(v, ATTEMPT_RE, BAD);
}

function conflict(message: string): never {
  return fail('P13_RECORD_CONFLICT', message);
}

function transition(message: string): never {
  return fail('P13_TRANSITION', message);
}

/**
 * Creates a registry over one sealed document at key `p13-settle:<namespace>/registry`.
 * @throws {P13Error} `P13_RECORD_INVALID` for a malformed namespace or a `deps` that is not an object.
 */
export function createSettlementRegistry(deps: SettlementRegistryDeps): SettlementRegistry {
  check(typeof deps === 'object' && deps !== null, BAD, 'invalid registry dependencies');
  const { kv, sealer, namespace } = deps;
  check(typeof namespace === 'string' && NAMESPACE_RE.test(namespace), BAD, 'invalid namespace');
  const key = `p13-settle:${namespace}/registry`;
  const aad = enc.encode(`ghostpay.p13.settlement-registry/v1|${key}`);
  // Highest generation read or written by this object, with its bytes and entries: lower or divergent later reads are
  // rollbacks, and a newer one must descend from these entries.
  let highest = 0;
  let highestBytes: Uint8Array | undefined;
  let highestEntries: readonly RegistryEntryV1[] = [];

  function remember(generation: number, bytes: Uint8Array, entries: readonly RegistryEntryV1[]): void {
    if (generation > highest) {
      highest = generation;
      highestBytes = bytes;
      highestEntries = entries;
    }
  }

  async function read(): Promise<{ doc: Doc; bytes: Uint8Array | undefined }> {
    const stored = await kv.get(key);
    if (stored === undefined) {
      check(highest === 0, ROLLBACK, 'registry disappeared');
      return { doc: { generation: 0, entries: [] }, bytes: undefined };
    }
    // Refuse by the intrinsic length before any copy, so an oversize value costs nothing.
    const length = intrinsicUint8Length(stored);
    check(length >= 0, BAD, 'registry value is not bytes');
    check(length <= LIMITS.registrySealedBytes, 'P13_RECORD_LIMIT', 'registry too large');
    let bytes: Uint8Array;
    try {
      // Copied through the typed-array path (never the value's own iterator), so the copy is exactly `length` bytes.
      bytes = copyUint8(stored, 0, LIMITS.registrySealedBytes, 'P13_RECORD_LIMIT');
    } catch {
      // A buffer detached after the length read cannot be copied: it is an unreadable record, not an internal error.
      return fail('P13_RECORD_AUTH', 'record could not be opened');
    }
    const doc = decodeDoc(await sealer.open(aad, bytes));
    check(doc.generation >= highest, ROLLBACK, 'registry rolled back');
    check(doc.generation > highest || highestBytes === undefined || equalBytes(highestBytes, bytes), ROLLBACK, 'registry replaced');
    if (doc.generation > highest) checkDescends(highestEntries, doc.entries);
    remember(doc.generation, bytes, doc.entries);
    return { doc, bytes };
  }

  async function mutate<T = RegistryEntryV1>(plan: (entries: readonly RegistryEntryV1[]) => Outcome<T>): Promise<T> {
    for (let attempt = 0; attempt < LIMITS.registryCasRetries; attempt++) {
      const { doc, bytes } = await read();
      const out = plan(doc.entries);
      if (out.next === undefined) return out.result;
      check(out.next.length <= LIMITS.registryEntries, 'P13_RECORD_LIMIT', 'too many entries');
      check(doc.generation < Number.MAX_SAFE_INTEGER, 'P13_RECORD_LIMIT', 'registry generation exhausted');
      const generation = doc.generation + 1;
      const json = { schema: SCHEMA, generation, entries: out.next.map(toJson) };
      const sealed = Uint8Array.from(await sealer.seal(aad, enc.encode(canonicalize(json))));
      check(sealed.length <= LIMITS.registrySealedBytes, 'P13_RECORD_LIMIT', 'registry too large');
      const expected = bytes === undefined ? undefined : Uint8Array.from(bytes);
      if (await kv.compareAndSet(key, expected, Uint8Array.from(sealed))) {
        remember(generation, sealed, out.next);
        if (out.conflict === true) return conflict('transaction conflicts with the registry');
        return out.result;
      }
    }
    return fail('P13_RECORD_CONFLICT', 'registry is busy', true);
  }

  const find = (entries: readonly RegistryEntryV1[], recordId: string): RegistryEntryV1 | undefined =>
    entries.find((e) => e.recordId === recordId);

  const replace = (entries: readonly RegistryEntryV1[], next: RegistryEntryV1): RegistryEntryV1[] =>
    entries.map((e) => (e.recordId === next.recordId ? next : e));

  const required = (entries: readonly RegistryEntryV1[], recordId: string): RegistryEntryV1 =>
    find(entries, recordId) ?? transition('unknown record');

  const change = (entries: readonly RegistryEntryV1[], e: RegistryEntryV1, patch: Partial<RegistryEntryV1>): Outcome => {
    const result = freezeEntry({ ...e, ...patch });
    return { result, next: replace(entries, result) };
  };

  /** Writes `manual-review` (and the late `txHash`, when given), then fails with a conflict. */
  const toReview = (entries: readonly RegistryEntryV1[], e: RegistryEntryV1, txHash?: string): Outcome => ({
    ...change(entries, e, { phase: 'manual-review', evidenceKeyDigest: null, attempt: null, ...(txHash !== undefined ? { txHash } : {}) }),
    conflict: true,
  });

  const txTaken = (entries: readonly RegistryEntryV1[], self: string, chainId: number, txHash: string): boolean =>
    entries.some((x) => x.recordId !== self && x.chainId === chainId && x.txHash === txHash);

  const invoiceLiveElsewhere = (entries: readonly RegistryEntryV1[], e: RegistryEntryV1): boolean =>
    entries.some((x) => x.recordId !== e.recordId && x.invoiceDigest === e.invoiceDigest && x.phase !== 'released');

  return {
    async reserve(recordId, invoiceDigest, statementDigest, chainId) {
      const id = validRecordId(recordId);
      const invoice = digestField(invoiceDigest, INVOICE_DIGEST_RE);
      const statement = digestField(statementDigest, SHA256_DIGEST_RE);
      const chain = validChain(chainId);
      return mutate((entries) => {
        const existing = find(entries, id);
        if (existing !== undefined) {
          const same = existing.invoiceDigest === invoice && existing.statementDigest === statement && existing.chainId === chain;
          return same ? { result: existing } : conflict('record already reserved with other data');
        }
        check(
          !entries.some((x) => x.invoiceDigest === invoice && x.phase !== 'released'),
          'P13_RECORD_CONFLICT',
          'invoice already reserved',
        );
        const result = freezeEntry({
          recordId: id,
          invoiceDigest: invoice,
          statementDigest: statement,
          phase: 'locked',
          chainId: chain,
          txHash: null,
          evidenceKeyDigest: null,
          attempt: null,
        });
        return { result, next: [...entries, result].sort((a, b) => (a.recordId < b.recordId ? -1 : 1)) };
      });
    },

    async abandon(recordId) {
      const id = validRecordId(recordId);
      return mutate((entries) => {
        const e = required(entries, id);
        if (e.phase === 'released' && e.txHash === null) return { result: e };
        check(e.phase === 'locked', 'P13_TRANSITION', 'only a locked entry can be abandoned');
        return change(entries, e, { phase: 'released' });
      });
    },

    async markSigning(recordId, attemptNonce) {
      const id = validRecordId(recordId);
      const attempt = validAttempt(attemptNonce);
      return mutate((entries) => {
        const e = required(entries, id);
        if (e.phase === 'signing') return e.attempt === attempt ? { result: e } : conflict('entry is signing under another attempt');
        check(e.phase === 'locked', 'P13_TRANSITION', 'only a locked entry can start signing');
        return change(entries, e, { phase: 'signing', attempt });
      });
    },

    async cancelSigning(recordId, attemptNonce) {
      const id = validRecordId(recordId);
      const attempt = validAttempt(attemptNonce);
      return mutate((entries) => {
        const e = required(entries, id);
        // A repeat after the release landed (crash or lost acknowledgment) converges. The cancelled attempt is kept on the
        // released entry; a released entry without an attempt was abandoned, so there is nothing to repeat.
        if (e.phase === 'released' && e.attempt !== null) {
          return e.attempt === attempt ? { result: e } : conflict('entry was cancelled under another attempt');
        }
        check(e.phase === 'signing', 'P13_TRANSITION', 'entry is not signing');
        check(e.attempt === attempt, 'P13_RECORD_CONFLICT', 'entry is signing under another attempt');
        return change(entries, e, { phase: 'released' });
      });
    },

    async markSubmitted(recordId, txHash) {
      const id = validRecordId(recordId);
      const tx = validTx(txHash);
      return mutate((entries) => {
        const e = required(entries, id);
        if (e.phase === 'manual-review') {
          // Never a write that reports success: the same hash again (a lost-acknowledgment retry) or another hash conflicts
          // exactly as the first call did. The hash is stored only when the entry holds none and nobody else holds it.
          if (e.txHash !== null || txTaken(entries, id, e.chainId, tx)) return conflict('entry needs manual review');
          return toReview(entries, e, tx);
        }
        if (e.phase === 'signing') {
          check(!txTaken(entries, id, e.chainId, tx), 'P13_RECORD_CONFLICT', 'transaction already recorded');
          return change(entries, e, { phase: 'submitted', txHash: tx, attempt: null });
        }
        if (e.txHash === tx) {
          check(e.phase !== 'released', 'P13_TRANSITION', 'transaction was released');
          return { result: e };
        }
        // A `locked` entry (no signing attempt was recorded, or another reservation reuses a pruned record id) and a released
        // entry without a tx (abandoned or cancelled, then the broadcast hash arrived) keep the hash in review; an entry that
        // holds another tx keeps its own.
        return toReview(entries, e, e.txHash === null && !txTaken(entries, id, e.chainId, tx) ? tx : undefined);
      });
    },

    async bindEvidence(recordId, chainId, txHash, evidenceKey) {
      const id = validRecordId(recordId);
      const chain = validChain(chainId);
      const tx = validTx(txHash);
      const evidence = digestField(evidenceKey, SHA256_DIGEST_RE);
      return mutate((entries) => {
        const e = required(entries, id);
        check(e.phase !== 'locked' && e.phase !== 'signing', 'P13_TRANSITION', 'nothing was submitted');
        check(e.txHash === tx && e.chainId === chain, 'P13_RECORD_CONFLICT', 'evidence is for another transaction');
        check(evidence === evidenceKeyDigest(chain, tx), 'P13_RECORD_CONFLICT', 'evidence key does not name the transaction');
        // P13_RECORD_CONFLICT, as the call that moved it to review returned: a lost-ack repeat gets the same code.
        check(e.phase !== 'manual-review', 'P13_RECORD_CONFLICT', 'entry needs manual review');
        if (e.phase === 'bound') return { result: e };
        if (e.phase === 'released' && invoiceLiveElsewhere(entries, e)) return toReview(entries, e);
        return change(entries, e, { phase: 'bound', evidenceKeyDigest: evidence });
      });
    },

    async release(recordId, reason, chainId, txHash) {
      const id = validRecordId(recordId);
      check(reason === 'reorged' || reason === 'reverted', BAD, 'invalid release reason');
      const chain = validChain(chainId);
      const tx = validTx(txHash);
      return mutate((entries) => {
        const e = required(entries, id);
        // An entry that holds a tx is released only for that tx on that chain; one without a tx has nothing to release.
        if (e.txHash !== null) check(e.chainId === chain && e.txHash === tx, 'P13_RECORD_CONFLICT', 'release is for another transaction');
        if (reason === 'reorged') {
          if (e.phase === 'submitted') return { result: e };
          check(e.phase === 'bound', 'P13_TRANSITION', 'entry is not bound');
          return change(entries, e, { phase: 'submitted', evidenceKeyDigest: null });
        }
        if (e.phase === 'released' && e.txHash !== null) return { result: e };
        check(e.phase === 'submitted' || e.phase === 'bound', 'P13_TRANSITION', 'entry has no submitted transaction');
        return change(entries, e, { phase: 'released', evidenceKeyDigest: null });
      });
    },

    async prune(recordIds) {
      const ids = [...new Set(dataArray(recordIds, LIMITS.registryEntries, BAD).map(validRecordId))].sort();
      return mutate<readonly RegistryEntryV1[]>((entries) => {
        // Unknown ids are ignored: a repeat after a lost acknowledgment finds them already gone.
        const wanted = new Set(ids);
        const removed = entries.filter((e) => wanted.has(e.recordId));
        check(
          removed.every((e) => e.phase === 'released' && e.txHash === null && e.attempt === null),
          'P13_TRANSITION',
          'only an entry abandoned before signing can be pruned',
        );
        if (removed.length === 0) return { result: Object.freeze([]) };
        const drop = new Set(removed.map((e) => e.recordId));
        return { result: Object.freeze(removed), next: entries.filter((e) => !drop.has(e.recordId)) };
      });
    },

    async get(recordId) {
      const id = validRecordId(recordId);
      return find((await read()).doc.entries, id);
    },

    async list() {
      return Object.freeze([...(await read()).doc.entries]);
    },
  };
}

/**
 * Compares a registry entry with the P13 record state after a reload (registry is written first, record second, so a
 * record may lag but must never run ahead). Pure; nothing is repaired automatically. A `released` entry holding a tx is
 * consistent only with `reverted`; one without a tx (abandoned or tombstone) only with `cancelled`, is behind
 * `authorized` and `reviewed`, and is `manual-review` against every state that names a broadcast.
 * @throws {P13Error} `P13_RECORD_INVALID` for an entry that fails the stored-entry decode (not an own-data object with
 * the exact keys, unknown phase, missing or malformed tx, a locked or signing entry with a tx) or a record state that
 * is not a P13 state. An accessor or Proxy trap on the entry runs, and an exception it throws propagates unchanged.
 */
export function compareWithRecord(entry: RegistryEntryV1, recordState: P13State): RegistryComparison {
  // A hand-built or stale-shape argument is decoded like a stored entry first, so a malformed one is a P13Error.
  const e = decodeEntry(entry);
  check(isP13State(recordState), BAD, 'invalid record state');
  const table: Readonly<Record<RegistryPhase, { consistent: readonly P13State[]; behind: readonly P13State[] }>> = {
    locked: { consistent: ['authorized'], behind: ['reviewed'] },
    signing: { consistent: ['authorized'], behind: ['reviewed'] },
    // verified -> submitted is a lifecycle edge (reorg), so a record that still says verified is behind a reorged entry.
    submitted: { consistent: ['submitted', 'unknown'], behind: ['authorized', 'verified'] },
    // released -> bound (a reverted tx re-included) leaves the record at reverted until it writes submitted, then verified.
    bound: { consistent: ['verified'], behind: ['reverted', 'submitted', 'unknown'] },
    // Released holding a tx: a broadcast happened, so the record was authorized before signing and cannot be cancelled
    // (the lifecycle has no edge to it). `release(reverted)` also runs from bound, where the record still says verified
    // and needs two writes (verified -> submitted -> reverted), so verified is behind too.
    released: { consistent: ['reverted'], behind: ['submitted', 'unknown', 'authorized', 'verified'] },
    'manual-review': { consistent: [], behind: [] },
  };
  if (e.phase === 'manual-review') return 'manual-review';
  // A released entry that never recorded a tx (abandoned or tombstone) cannot match a record that proves a broadcast.
  const row =
    e.phase === 'released' && e.txHash === null
      ? { consistent: ['cancelled'] as readonly P13State[], behind: ['authorized', 'reviewed'] as readonly P13State[] }
      : table[e.phase];
  if (row.consistent.includes(recordState)) return 'consistent';
  return row.behind.includes(recordState) ? 'record-behind' : 'manual-review';
}
