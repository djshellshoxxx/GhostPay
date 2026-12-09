/**
 * GP-P13-CV local reservation and evidence registry (spec SETTLEMENT-VERIFICATION.md section 6).
 * One sealed document under one key records which invoice is reserved, being signed, submitted, bound to verified
 * evidence or released. Sealing with AAD = key keeps record ids, tx hashes and digests out of plaintext storage; compare-and-set
 * makes multi-entry updates atomic. This is local integrity only, not protocol replay protection. Dormant library code:
 * nothing here signs, submits or contacts a network. A document that fails to open, decode or validate is refused and
 * never repaired silently.
 */
import { canonicalize, parseStrictJson } from '@ghostpay/invoice-schema';
import { assertDigest, type Digest } from '../asset.js';
import type { RecordSealer } from '../cipher.js';
import { check, fail } from '../errors.js';
import type { P13State } from '../lifecycle.js';
import { dataArray, intIn, matchString } from '../strict.js';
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
const TYPED_ARRAY_PROTO: object = Object.getPrototypeOf(Uint8Array.prototype) as object;

/**
 * Single-write phase changes the operations perform. A document newer than the last one an object saw must be reachable
 * from it through these (transitively); anything else is a rollback replayed past the old head (spec section 6).
 */
const STEPS: Readonly<Record<RegistryPhase, readonly RegistryPhase[]>> = {
  locked: ['signing', 'submitted', 'released'],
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
  /** New `locked` entry; idempotent for identical data; another live entry for the invoice or a different record -> conflict. */
  reserve(recordId: string, invoiceDigest: Digest, statementDigest: Digest, chainId: number): Promise<RegistryEntryV1>;
  /** `locked -> released` (nothing was signed). A `signing` entry cannot be abandoned (`P13_TRANSITION`). */
  abandon(recordId: string): Promise<RegistryEntryV1>;
  /**
   * `locked -> signing`, called before the wallet is asked to sign. `attempt` is a caller-chosen 32-char lowercase hex
   * nonce stored in the entry; idempotent for the same attempt, another attempt -> `P13_RECORD_CONFLICT`.
   */
  markSigning(recordId: string, attempt: string): Promise<RegistryEntryV1>;
  /**
   * `signing -> released` with the matching attempt, for a wallet that refused definitively; idempotent once the entry
   * is released without a tx. Any other phase -> `P13_TRANSITION`; another attempt -> `P13_RECORD_CONFLICT`.
   */
  cancelSigning(recordId: string, attempt: string): Promise<RegistryEntryV1>;
  /** `locked|signing -> submitted`; a different hash for a submitted entry moves it to `manual-review` and conflicts. */
  markSubmitted(recordId: string, txHash: string): Promise<RegistryEntryV1>;
  /**
   * `submitted -> bound` for the recorded `(chainId, txHash)` only, with `evidenceKeyDigest` equal to
   * `evidenceKeyDigest(chainId, txHash)` (else `P13_RECORD_CONFLICT`).
   */
  bindEvidence(recordId: string, chainId: number, txHash: string, evidenceKeyDigest: Digest): Promise<RegistryEntryV1>;
  /**
   * `reorged`: `bound -> submitted`; `reverted`: `submitted|bound -> released`. For an entry that holds a tx,
   * `chainId` and `txHash` must equal the recorded ones (`P13_RECORD_CONFLICT`, entry unchanged). RPC-trusted: the
   * caller's RPC chain view drives this, and the registry cannot check it against the chain.
   */
  release(recordId: string, reason: ReleaseReason, chainId: number, txHash: string): Promise<RegistryEntryV1>;
  /**
   * Removes released entries that never held a tx (never broadcast) and returns them. Any other entry or an unknown
   * record -> `P13_TRANSITION` and nothing is removed. Entries that held a tx are never pruned (their hash stays on
   * record), so the entry cap is a lifetime bound for those.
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

function digestField(v: unknown): Digest {
  try {
    return assertDigest(v);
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
  const evidence = r['evidenceKeyDigest'] === null ? null : digestField(r['evidenceKeyDigest']);
  const attempt = r['attempt'] === null ? null : matchString(r['attempt'], ATTEMPT_RE, BAD);
  const entry: RegistryEntryV1 = {
    recordId: matchString(r['recordId'], RECORD_ID_RE, BAD),
    invoiceDigest: digestField(r['invoiceDigest']),
    statementDigest: digestField(r['statementDigest']),
    phase: phase as RegistryPhase,
    chainId: intIn(r['chainId'], 1, Number.MAX_SAFE_INTEGER, BAD),
    txHash,
    evidenceKeyDigest: evidence,
    attempt,
  };
  // `released` and `manual-review` may lack a tx (abandoned, cancelled, or abandoned then reported with a late hash).
  check((entry.phase !== 'locked' && entry.phase !== 'signing') || entry.txHash === null, BAD, 'unsent entry has a tx');
  check((entry.phase !== 'submitted' && entry.phase !== 'bound') || entry.txHash !== null, BAD, 'submitted entry lacks a tx');
  check(entry.phase === 'signing' ? attempt !== null : attempt === null, BAD, 'attempt does not match the phase');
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
 * A newer document must follow from the last one this object saw by legitimate writes: no entry vanishes (unless it was
 * released and never submitted, so it may have been pruned), nothing it binds to changes, a recorded tx never changes,
 * and phases only move along the allowed steps. A fresh object has seen nothing and cannot check (spec section 6).
 * Known false alarm, fail closed: an object whose last view of an entry was live (say `locked`) and that reads only after
 * another writer abandoned and pruned it sees a vanished entry and refuses; a fresh object (reload) reads fine. Likewise a
 * pruned record id that is reserved again looks like a backwards step to a stale view; record ids are random 128-bit.
 */
function checkDescends(seen: readonly RegistryEntryV1[], next: readonly RegistryEntryV1[]): void {
  const byId = new Map(next.map((e) => [e.recordId, e]));
  for (const p of seen) {
    const n = byId.get(p.recordId);
    if (n === undefined) {
      check(p.phase === 'released' && p.txHash === null, ROLLBACK, 'registry entry disappeared');
      continue;
    }
    check(
      n.chainId === p.chainId && n.invoiceDigest === p.invoiceDigest && n.statementDigest === p.statementDigest,
      ROLLBACK,
      'registry entry changed',
    );
    check(REACH[p.phase].has(n.phase), ROLLBACK, 'registry entry moved backwards');
    const mayGainTx = p.phase === 'locked' || p.phase === 'signing';
    check(p.txHash === null ? n.txHash === null || mayGainTx : n.txHash === p.txHash, ROLLBACK, 'registry entry tx changed');
    check(p.phase !== 'signing' || n.phase !== 'signing' || n.attempt === p.attempt, ROLLBACK, 'signing attempt changed');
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

/** Length of a stored value read from the intrinsic slot, so a hostile subclass cannot lie about it or be iterated. */
function storedLength(v: unknown): number {
  // The intrinsic toStringTag getter is undefined for anything that is not a typed array (no throw).
  check(Reflect.get(TYPED_ARRAY_PROTO, Symbol.toStringTag, v) === 'Uint8Array', BAD, 'registry value is not bytes');
  return Reflect.get(TYPED_ARRAY_PROTO, 'length', v) as number;
}

function conflict(message: string): never {
  return fail('P13_RECORD_CONFLICT', message);
}

function transition(message: string): never {
  return fail('P13_TRANSITION', message);
}

/**
 * Creates a registry over one sealed document at key `p13-settle:<namespace>/registry`.
 * @throws {P13Error} `P13_RECORD_INVALID` for a malformed namespace.
 */
export function createSettlementRegistry(deps: SettlementRegistryDeps): SettlementRegistry {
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
    const length = storedLength(stored);
    check(length <= LIMITS.registrySealedBytes, 'P13_RECORD_LIMIT', 'registry too large');
    // Copy through the intrinsic path (never the value's own iterator), so the copy is exactly `length` bytes.
    const bytes = new Uint8Array(length);
    try {
      bytes.set(stored);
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

  const toReview = (entries: readonly RegistryEntryV1[], e: RegistryEntryV1): Outcome => ({
    ...change(entries, e, { phase: 'manual-review', evidenceKeyDigest: null }),
    conflict: true,
  });

  const txTaken = (entries: readonly RegistryEntryV1[], self: string, chainId: number, txHash: string): boolean =>
    entries.some((x) => x.recordId !== self && x.chainId === chainId && x.txHash === txHash);

  const invoiceLiveElsewhere = (entries: readonly RegistryEntryV1[], e: RegistryEntryV1): boolean =>
    entries.some((x) => x.recordId !== e.recordId && x.invoiceDigest === e.invoiceDigest && x.phase !== 'released');

  return {
    async reserve(recordId, invoiceDigest, statementDigest, chainId) {
      const id = validRecordId(recordId);
      const invoice = digestField(invoiceDigest);
      const statement = digestField(statementDigest);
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
        // A repeat after the release landed (crash or lost acknowledgment) converges, like a repeated abandon.
        if (e.phase === 'released' && e.txHash === null) return { result: e };
        check(e.phase === 'signing', 'P13_TRANSITION', 'entry is not signing');
        check(e.attempt === attempt, 'P13_RECORD_CONFLICT', 'entry is signing under another attempt');
        return change(entries, e, { phase: 'released', attempt: null });
      });
    },

    async markSubmitted(recordId, txHash) {
      const id = validRecordId(recordId);
      const tx = validTx(txHash);
      return mutate((entries) => {
        const e = required(entries, id);
        if (e.phase === 'manual-review') return transition('entry needs manual review');
        if (e.phase === 'locked' || e.phase === 'signing') {
          check(!txTaken(entries, id, e.chainId, tx), 'P13_RECORD_CONFLICT', 'transaction already recorded');
          return change(entries, e, { phase: 'submitted', txHash: tx, attempt: null });
        }
        if (e.txHash === tx) {
          check(e.phase !== 'released', 'P13_TRANSITION', 'transaction was released');
          return { result: e };
        }
        return toReview(entries, e);
      });
    },

    async bindEvidence(recordId, chainId, txHash, evidenceKey) {
      const id = validRecordId(recordId);
      const chain = validChain(chainId);
      const tx = validTx(txHash);
      const evidence = digestField(evidenceKey);
      return mutate((entries) => {
        const e = required(entries, id);
        check(e.phase !== 'locked' && e.phase !== 'signing', 'P13_TRANSITION', 'nothing was submitted');
        check(e.txHash === tx && e.chainId === chain, 'P13_RECORD_CONFLICT', 'evidence is for another transaction');
        check(evidence === evidenceKeyDigest(chain, tx), 'P13_RECORD_CONFLICT', 'evidence key does not name the transaction');
        check(e.phase !== 'manual-review', 'P13_TRANSITION', 'entry needs manual review');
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
        const removed = ids.map((id) => required(entries, id));
        check(
          removed.every((e) => e.phase === 'released' && e.txHash === null),
          'P13_TRANSITION',
          'only a released entry that was never submitted can be pruned',
        );
        if (removed.length === 0) return { result: Object.freeze([]) };
        const drop = new Set(ids);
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
 * record may lag but must never run ahead). Pure; nothing is repaired automatically.
 */
export function compareWithRecord(entry: RegistryEntryV1, recordState: P13State): RegistryComparison {
  const table: Readonly<Record<RegistryPhase, { consistent: readonly P13State[]; behind: readonly P13State[] }>> = {
    locked: { consistent: ['authorized'], behind: ['reviewed'] },
    signing: { consistent: ['authorized'], behind: ['reviewed'] },
    submitted: { consistent: ['submitted', 'unknown'], behind: ['authorized'] },
    bound: { consistent: ['verified'], behind: ['submitted', 'unknown'] },
    released: { consistent: ['reverted', 'cancelled'], behind: ['submitted', 'unknown', 'authorized', 'reviewed'] },
    'manual-review': { consistent: [], behind: [] },
  };
  const row = table[entry.phase];
  if (entry.phase === 'manual-review') return 'manual-review';
  if (row.consistent.includes(recordState)) return 'consistent';
  return row.behind.includes(recordState) ? 'record-behind' : 'manual-review';
}
