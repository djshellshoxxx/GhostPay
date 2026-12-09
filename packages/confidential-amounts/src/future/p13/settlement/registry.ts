/**
 * GP-P13-CV local reservation and evidence registry (spec SETTLEMENT-VERIFICATION.md section 6).
 * One sealed document under one key records which invoice is reserved, submitted, bound to verified evidence or
 * released. Sealing with AAD = key keeps record ids, tx hashes and digests out of plaintext storage; compare-and-set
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
import { ownRecord } from './own-record.js';
import type { KvPort } from '../store.js';
import { LIMITS, type RegistryEntryV1, type RegistryPhase } from './model.js';

const SCHEMA = 'ghostpay.p13.settlement-registry/v1';
const NAMESPACE_RE = /^[a-z0-9][a-z0-9:_-]{0,127}$/;
const RECORD_ID_RE = /^[0-9a-f]{32}$/;
const TX_HASH_RE = /^0x[0-9a-f]{64}$/;
const PHASES: readonly RegistryPhase[] = ['locked', 'submitted', 'bound', 'released', 'manual-review'];
const ENTRY_KEYS = ['recordId', 'invoiceDigest', 'statementDigest', 'phase', 'chainId', 'txHash', 'evidenceKeyDigest'];
const BAD = 'P13_RECORD_INVALID' as const;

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
  /** `locked -> released` (nothing was submitted). */
  abandon(recordId: string): Promise<RegistryEntryV1>;
  /** `locked -> submitted`; a different hash for a submitted entry moves it to `manual-review` and conflicts. */
  markSubmitted(recordId: string, txHash: string): Promise<RegistryEntryV1>;
  /** `submitted -> bound` for the recorded `(chainId, txHash)` only. */
  bindEvidence(recordId: string, chainId: number, txHash: string, evidenceKeyDigest: Digest): Promise<RegistryEntryV1>;
  /**
   * `reorged`: `bound -> submitted`; `reverted`: `submitted|bound -> released`. RPC-trusted: the caller's RPC chain
   * view drives this, and the registry cannot check it against the chain.
   */
  release(recordId: string, reason: ReleaseReason): Promise<RegistryEntryV1>;
  get(recordId: string): Promise<RegistryEntryV1 | undefined>;
  list(): Promise<readonly RegistryEntryV1[]>;
}

interface Doc {
  readonly generation: number;
  readonly entries: readonly RegistryEntryV1[];
}

interface Outcome {
  readonly result: RegistryEntryV1;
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
  };
}

function decodeEntry(v: unknown): RegistryEntryV1 {
  const r = ownRecord(v, ENTRY_KEYS, [], BAD);
  const phase = r['phase'];
  check(typeof phase === 'string' && (PHASES as readonly string[]).includes(phase), BAD, 'invalid phase');
  const txHash = r['txHash'] === null ? null : matchString(r['txHash'], TX_HASH_RE, BAD);
  const evidence = r['evidenceKeyDigest'] === null ? null : digestField(r['evidenceKeyDigest']);
  const entry: RegistryEntryV1 = {
    recordId: matchString(r['recordId'], RECORD_ID_RE, BAD),
    invoiceDigest: digestField(r['invoiceDigest']),
    statementDigest: digestField(r['statementDigest']),
    phase: phase as RegistryPhase,
    chainId: intIn(r['chainId'], 1, Number.MAX_SAFE_INTEGER, BAD),
    txHash,
    evidenceKeyDigest: evidence,
  };
  check(entry.phase !== 'locked' || entry.txHash === null, BAD, 'locked entry has a tx');
  check(entry.phase !== 'bound' || (entry.txHash !== null && entry.evidenceKeyDigest !== null), BAD, 'bound entry lacks evidence');
  check(entry.phase === 'bound' || entry.evidenceKeyDigest === null, BAD, 'evidence on an unbound entry');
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
  // Highest generation read or written by this object, with its bytes: lower or divergent later reads are rollbacks.
  let highest = 0;
  let highestBytes: Uint8Array | undefined;

  function remember(generation: number, bytes: Uint8Array): void {
    if (generation > highest) {
      highest = generation;
      highestBytes = bytes;
    }
  }

  async function read(): Promise<{ doc: Doc; bytes: Uint8Array | undefined }> {
    const stored = await kv.get(key);
    if (stored === undefined) {
      check(highest === 0, 'P13_RECORD_ROLLBACK', 'registry disappeared');
      return { doc: { generation: 0, entries: [] }, bytes: undefined };
    }
    const bytes = Uint8Array.from(stored);
    check(bytes.length <= LIMITS.registrySealedBytes, 'P13_RECORD_LIMIT', 'registry too large');
    const doc = decodeDoc(await sealer.open(aad, bytes));
    check(doc.generation >= highest, 'P13_RECORD_ROLLBACK', 'registry rolled back');
    check(doc.generation > highest || highestBytes === undefined || equalBytes(highestBytes, bytes), 'P13_RECORD_ROLLBACK', 'registry replaced');
    remember(doc.generation, bytes);
    return { doc, bytes };
  }

  async function mutate(plan: (entries: readonly RegistryEntryV1[]) => Outcome): Promise<RegistryEntryV1> {
    for (let attempt = 0; attempt < LIMITS.registryCasRetries; attempt++) {
      const { doc, bytes } = await read();
      const out = plan(doc.entries);
      if (out.next === undefined) return out.result;
      check(out.next.length <= LIMITS.registryEntries, 'P13_RECORD_LIMIT', 'too many entries');
      const generation = doc.generation + 1;
      const json = { schema: SCHEMA, generation, entries: out.next.map(toJson) };
      const sealed = Uint8Array.from(await sealer.seal(aad, enc.encode(canonicalize(json))));
      check(sealed.length <= LIMITS.registrySealedBytes, 'P13_RECORD_LIMIT', 'registry too large');
      const expected = bytes === undefined ? undefined : Uint8Array.from(bytes);
      if (await kv.compareAndSet(key, expected, Uint8Array.from(sealed))) {
        remember(generation, sealed);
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

    async markSubmitted(recordId, txHash) {
      const id = validRecordId(recordId);
      const tx = validTx(txHash);
      return mutate((entries) => {
        const e = required(entries, id);
        if (e.phase === 'manual-review') return transition('entry needs manual review');
        if (e.phase === 'locked') {
          check(!txTaken(entries, id, e.chainId, tx), 'P13_RECORD_CONFLICT', 'transaction already recorded');
          return change(entries, e, { phase: 'submitted', txHash: tx });
        }
        if (e.txHash === tx) {
          check(e.phase !== 'released', 'P13_TRANSITION', 'transaction was released');
          return { result: e };
        }
        return toReview(entries, e);
      });
    },

    async bindEvidence(recordId, chainId, txHash, evidenceKeyDigest) {
      const id = validRecordId(recordId);
      const chain = validChain(chainId);
      const tx = validTx(txHash);
      const evidence = digestField(evidenceKeyDigest);
      return mutate((entries) => {
        const e = required(entries, id);
        check(e.phase !== 'locked', 'P13_TRANSITION', 'nothing was submitted');
        check(e.txHash === tx && e.chainId === chain, 'P13_RECORD_CONFLICT', 'evidence is for another transaction');
        check(e.phase !== 'manual-review', 'P13_TRANSITION', 'entry needs manual review');
        if (e.phase === 'bound') {
          return e.evidenceKeyDigest === evidence ? { result: e } : conflict('entry bound to other evidence');
        }
        if (e.phase === 'released' && invoiceLiveElsewhere(entries, e)) return toReview(entries, e);
        return change(entries, e, { phase: 'bound', evidenceKeyDigest: evidence });
      });
    },

    async release(recordId, reason) {
      const id = validRecordId(recordId);
      check(reason === 'reorged' || reason === 'reverted', BAD, 'invalid release reason');
      return mutate((entries) => {
        const e = required(entries, id);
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
