import { SettlementError, fail } from './errors.js';
import { SETTLEMENT_STATES, classifyInterruption, isTerminal, transition, type InterruptionClass, type SettlementState } from './lifecycle.js';

/**
 * One authorization record per intent digest. `payload` is opaque bytes the CALLER encrypts (for example with the
 * existing vault/session key); the journal never needs plaintext amounts, recipients, notes or proofs.
 */
export interface JournalRecord {
  readonly intentDigest: string;
  /** Starts at 1; every successful write increments it by one. */
  readonly version: number;
  readonly state: SettlementState;
  readonly everSubmitted: boolean;
  /** Set once, on a terminal state, by {@link SettlementGuard.release}. */
  readonly released: boolean;
  readonly payload: Uint8Array;
}

/**
 * Durable storage port. Implementations MUST make each method atomic across tabs and processes, e.g. one IndexedDB
 * `readwrite` transaction with `durability: 'strict'` (`add()` for putIfAbsent, read-compare-`put()` for
 * compareAndSet), serialized across tabs with a Web Lock as the existing wallet-attempt journal does.
 */
export interface IntentJournalPort {
  get(intentDigest: string): Promise<JournalRecord | undefined>;
  /** Resolves `false` when a record with this digest already exists. */
  putIfAbsent(record: JournalRecord): Promise<boolean>;
  /** Replaces the record only if its stored `version` equals `expectedVersion`. */
  compareAndSet(intentDigest: string, expectedVersion: number, next: JournalRecord): Promise<boolean>;
  list(): Promise<readonly JournalRecord[]>;
}

const copy = (r: JournalRecord): JournalRecord => Object.freeze({ ...r, payload: new Uint8Array(r.payload) });

/** Reference port for tests and conformance. Not durable: everything is lost on reload. */
export class InMemoryIntentJournal implements IntentJournalPort {
  private readonly records = new Map<string, JournalRecord>();

  public get(intentDigest: string): Promise<JournalRecord | undefined> {
    const r = this.records.get(intentDigest);
    return Promise.resolve(r === undefined ? undefined : copy(r));
  }

  public putIfAbsent(record: JournalRecord): Promise<boolean> {
    if (this.records.has(record.intentDigest)) return Promise.resolve(false);
    this.records.set(record.intentDigest, copy(record));
    return Promise.resolve(true);
  }

  public compareAndSet(intentDigest: string, expectedVersion: number, next: JournalRecord): Promise<boolean> {
    const cur = this.records.get(intentDigest);
    if (cur === undefined || cur.version !== expectedVersion) return Promise.resolve(false);
    this.records.set(intentDigest, copy(next));
    return Promise.resolve(true);
  }

  public list(): Promise<readonly JournalRecord[]> {
    return Promise.resolve([...this.records.values()].map(copy));
  }
}

const DIGEST = /^sha256:[0-9a-f]{64}$/;
const conflict = (): never => fail('JOURNAL_CONFLICT', 'journal record changed; reload before writing');

function checked(v: unknown, digest?: string): JournalRecord {
  const r = v as Partial<JournalRecord> | null;
  if (typeof r !== 'object' || r === null || typeof r.intentDigest !== 'string' || !DIGEST.test(r.intentDigest) || (digest !== undefined && r.intentDigest !== digest) ||
    !Number.isSafeInteger(r.version) || (r.version as number) < 1 || !SETTLEMENT_STATES.includes(r.state as SettlementState) ||
    typeof r.everSubmitted !== 'boolean' || typeof r.released !== 'boolean' || !(r.payload instanceof Uint8Array)) {
    return fail('INVALID_INPUT', 'journal returned a malformed record');
  }
  return r as JournalRecord;
}

async function port<T>(f: () => Promise<T>): Promise<T> {
  try {
    return await f();
  } catch (e) {
    if (e instanceof SettlementError) throw e;
    return fail('JOURNAL_UNAVAILABLE', 'intent journal unavailable; do not proceed');
  }
}

/**
 * Duplicate-submission guard over an {@link IntentJournalPort}.
 *
 * Crash safety: (1) `acquire` before any signing; (2) `advance(..., 'submitted')` must resolve BEFORE a signed
 * transaction or proof is handed to a wallet, RPC or broadcaster (write-ahead); (3) on start-up call {@link open} and
 * follow each record's interruption class; (4) a retry is a new intent with a new digest.
 */
export class SettlementGuard {
  public constructor(private readonly journal: IntentJournalPort) {}

  /**
   * Records the single authorization for `intentDigest` (state `authorized`).
   * @throws SettlementError DUPLICATE_AUTHORIZATION (any earlier record, released or not), INVALID_INPUT, JOURNAL_UNAVAILABLE.
   */
  public async acquire(intentDigest: string, payload: Uint8Array): Promise<JournalRecord> {
    if (typeof intentDigest !== 'string' || !DIGEST.test(intentDigest) || !(payload instanceof Uint8Array)) fail('INVALID_INPUT', 'acquire needs a digest and payload bytes');
    const rec: JournalRecord = { intentDigest, version: 1, state: 'authorized', everSubmitted: false, released: false, payload };
    if (!(await port(() => this.journal.putIfAbsent(rec)))) fail('DUPLICATE_AUTHORIZATION', 'this intent was already authorized');
    return copy(rec);
  }

  private async current(intentDigest: string): Promise<JournalRecord> {
    const cur = await port(() => this.journal.get(intentDigest));
    if (cur === undefined) return fail('INVALID_INPUT', 'no authorization recorded for this intent');
    return checked(cur, intentDigest);
  }

  private async write(prev: JournalRecord, next: JournalRecord): Promise<JournalRecord> {
    if (!(await port(() => this.journal.compareAndSet(prev.intentDigest, prev.version, next)))) conflict();
    return copy(next);
  }

  /**
   * Compare-and-set state change following the lifecycle table.
   * @throws SettlementError ILLEGAL_TRANSITION, RECONCILIATION_REQUIRED, JOURNAL_CONFLICT, INVALID_INPUT, JOURNAL_UNAVAILABLE.
   */
  public async advance(intentDigest: string, expectedVersion: number, to: SettlementState, payload: Uint8Array, opts: { readonly reconciled?: boolean } = {}): Promise<JournalRecord> {
    if (!(payload instanceof Uint8Array)) fail('INVALID_INPUT', 'payload must be bytes');
    const cur = await this.current(intentDigest);
    if (cur.released) fail('ILLEGAL_TRANSITION', 'record is released');
    if (cur.version !== expectedVersion) conflict();
    const next = transition(cur, to, opts);
    return this.write(cur, { ...cur, version: cur.version + 1, state: next.state, everSubmitted: next.everSubmitted, payload });
  }

  /**
   * Marks a terminal record released. The digest stays recorded, so it can never be authorized again.
   * @throws SettlementError RECONCILIATION_REQUIRED (submitted/included), ILLEGAL_TRANSITION (other non-terminal), JOURNAL_CONFLICT.
   */
  public async release(intentDigest: string, expectedVersion: number): Promise<JournalRecord> {
    const cur = await this.current(intentDigest);
    if (cur.released) return cur;
    if (cur.version !== expectedVersion) conflict();
    if (!isTerminal(cur.state)) {
      fail(classifyInterruption(cur.state).mustReconcileBeforeRetry ? 'RECONCILIATION_REQUIRED' : 'ILLEGAL_TRANSITION', `cannot release in state ${cur.state}`);
    }
    return this.write(cur, { ...cur, version: cur.version + 1, released: true });
  }

  /** Records needing attention after a restart (not yet released), each with its interruption class. */
  public async open(): Promise<readonly { readonly record: JournalRecord; readonly interruption: InterruptionClass }[]> {
    const all = await port(() => this.journal.list());
    if (!Array.isArray(all)) return fail('INVALID_INPUT', 'journal list malformed');
    return all.map((r) => checked(r)).filter((r) => !r.released).map((record) => ({ record, interruption: classifyInterruption(record.state) }));
  }
}
