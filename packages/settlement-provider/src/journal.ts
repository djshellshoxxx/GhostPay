import { SettlementError, fail, type SettlementErrorCode } from './errors.js';
import {
  ON_CHAIN_PENDING_STATES, PRE_SUBMISSION_STATES, SETTLEMENT_STATES, classifyInterruption, classifyRecord, isTerminal, lifecycleInvariantViolation,
  reconciliationPath, transition, type InterruptionClass, type SettlementState, type TransitionOptions,
} from './lifecycle.js';

/** Record version and state a payload was written (sealed) with. */
export interface SealedFor {
  readonly version: number;
  readonly state: SettlementState;
}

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
  /** Keyed payment-content tag (`intentContentKey`), stored only when `acquire` was given one (R1, W6-09). */
  readonly contentKey?: string;
  /**
   * R2 (REG-04/04b): present only when a later write (`advanceTo`, `release`) kept the payload bytes: the version and
   * state they were sealed for. A caller whose seal binds version and state opens with {@link payloadContext}. A port
   * must store this field like every other one.
   */
  readonly sealedFor?: SealedFor;
}

/** The context the payload of `r` was sealed for: `sealedFor` when the payload was kept, else the record's own version and state. */
export function payloadContext(r: Pick<JournalRecord, 'intentDigest' | 'version' | 'state' | 'sealedFor'>): { readonly intentDigest: string; readonly version: number; readonly state: SettlementState } {
  const { intentDigest, version, state, sealedFor } = r;
  return Object.freeze({ intentDigest, version: sealedFor?.version ?? version, state: sealedFor?.state ?? state });
}

/** Options of {@link SettlementGuard.acquire} (R1, W6-09). Without options `acquire` behaves as before. */
export interface AcquireOptions {
  /**
   * Keyed payment-content tag from `intentContentKey`. Refuses DUPLICATE_AUTHORIZATION while another unreleased record
   * with the same tag is in progress, may be on chain, or is confirmed (see {@link repeatAcknowledged}): a double click
   * or naive retry of the same payment collides although each intent has a new random id. Stored in clear in the record,
   * so it MUST be keyed.
   */
  readonly contentKey?: string;
  /**
   * Refuses while any other unreleased record is in progress (DUPLICATE_AUTHORIZATION) or may be on chain
   * (RECONCILIATION_REQUIRED), deposits included. One journal should serve one wallet.
   */
  readonly exclusive?: boolean;
  /**
   * R2 (REG-09): the user was told that this same payment is already confirmed and asked to pay it again. Confirmed
   * records with the same tag then no longer refuse; records in progress or possibly on chain still do.
   */
  readonly repeatAcknowledged?: boolean;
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

const CONTENT_KEY = /^[a-z0-9-]{1,32}:[0-9a-f]{32,128}$/;

/** `sealedFor` names an earlier version of the same record (R2, REG-04). */
function validSealedFor(v: unknown, version: unknown): boolean {
  if (v === undefined) return true;
  if (typeof v !== 'object' || v === null) return false;
  const { version: at, state } = v as Record<string, unknown>;
  return typeof at === 'number' && Number.isSafeInteger(at) && at >= 1 && at < Number(version) && SETTLEMENT_STATES.includes(state as SettlementState);
}
const sameBytes = (a: Uint8Array, b: Uint8Array): boolean => a.length === b.length && a.every((x, k) => x === b[k]);
/** `cur` moved to its next version with the payload bytes kept: it stays bound to the context it was sealed for. */
const keepPayload = (cur: JournalRecord): Pick<JournalRecord, 'payload' | 'sealedFor'> => ({ payload: cur.payload, sealedFor: cur.sealedFor ?? { version: cur.version, state: cur.state } });

/** Shape plus the lifecycle invariants (R1, W6-13): a lost update or corrupted record fails closed instead of hiding. */
function checked(v: unknown, digest?: string): JournalRecord {
  const r = v as Partial<JournalRecord> | null;
  if (typeof r !== 'object' || r === null || typeof r.intentDigest !== 'string' || !DIGEST.test(r.intentDigest) || (digest !== undefined && r.intentDigest !== digest) ||
    !Number.isSafeInteger(r.version) || (r.version as number) < 1 || !SETTLEMENT_STATES.includes(r.state as SettlementState) ||
    typeof r.everSubmitted !== 'boolean' || typeof r.released !== 'boolean' || !(r.payload instanceof Uint8Array) ||
    (r.contentKey !== undefined && (typeof r.contentKey !== 'string' || !CONTENT_KEY.test(r.contentKey))) || !validSealedFor(r.sealedFor, r.version)) {
    return fail('INVALID_INPUT', 'journal returned a malformed record');
  }
  const broken = lifecycleInvariantViolation(r as JournalRecord);
  if (broken !== null) fail('INVALID_INPUT', `journal returned an inconsistent record (${broken}); reconcile chain state before any retry`);
  return r as JournalRecord;
}

const BLOCKED_TEXT: Readonly<Partial<Record<SettlementErrorCode, string>>> = {
  DUPLICATE_AUTHORIZATION: 'another authorization for this payment, or another intent in progress, already exists; finish, abandon or release it first',
  RECONCILIATION_REQUIRED: 'an earlier intent may still be on chain; reconcile it before authorizing another',
};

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
   *
   * With {@link AcquireOptions} it also refuses while a conflicting record exists. The check runs before the insert
   * and again after it; if a conflicting record appeared in between (another tab), this record is moved to `abandoned`
   * and the call refuses, so at most one of two racing tabs proceeds (both may refuse). This relies on the port's
   * documented atomic, linearizable methods; serialize authorization with a Web Lock for a stricter guarantee.
   * @throws SettlementError DUPLICATE_AUTHORIZATION (any earlier record with this digest, released or not; or a content
   *   or exclusivity conflict), RECONCILIATION_REQUIRED (exclusive: an earlier intent may be on chain), INVALID_INPUT,
   *   JOURNAL_UNAVAILABLE.
   */
  public async acquire(intentDigest: string, payload: Uint8Array, opts: AcquireOptions = {}): Promise<JournalRecord> {
    if (typeof intentDigest !== 'string' || !DIGEST.test(intentDigest) || !(payload instanceof Uint8Array)) fail('INVALID_INPUT', 'acquire needs a digest and payload bytes');
    if (typeof opts !== 'object' || opts === null) return fail('INVALID_INPUT', 'acquire options must be an object');
    const { contentKey, exclusive, repeatAcknowledged } = opts;
    if ((contentKey !== undefined && (typeof contentKey !== 'string' || !CONTENT_KEY.test(contentKey))) || (exclusive !== undefined && typeof exclusive !== 'boolean') ||
      (repeatAcknowledged !== undefined && typeof repeatAcknowledged !== 'boolean')) {
      fail('INVALID_INPUT', 'acquire options: contentKey must be a keyed tag, exclusive and repeatAcknowledged booleans');
    }
    const o: AcquireOptions = { ...(contentKey === undefined ? {} : { contentKey }), exclusive: exclusive === true, repeatAcknowledged: repeatAcknowledged === true };
    const guarded = o.exclusive === true || o.contentKey !== undefined;
    if (guarded) this.refuseIf(await this.blocker(intentDigest, o));
    const rec: JournalRecord = { intentDigest, version: 1, state: 'authorized', everSubmitted: false, released: false, payload, ...(o.contentKey === undefined ? {} : { contentKey: o.contentKey }) };
    if (!(await port(() => this.journal.putIfAbsent(rec)))) fail('DUPLICATE_AUTHORIZATION', 'this intent was already authorized');
    if (guarded) {
      const late = await this.blocker(intentDigest, o).catch((e: unknown) => (e instanceof SettlementError ? e.code : 'JOURNAL_UNAVAILABLE'));
      if (late !== null) {
        await this.write(rec, { ...rec, ...keepPayload(rec), version: 2, state: 'abandoned' }).catch(() => undefined);
        this.refuseIf(late);
      }
    }
    return copy(rec);
  }

  private refuseIf(code: SettlementErrorCode | null): void {
    if (code !== null) fail(code, BLOCKED_TEXT[code] ?? 'journal check failed; do not proceed');
  }

  /** First conflict with `o` among the other unreleased records, or null. */
  private async blocker(own: string, o: AcquireOptions): Promise<SettlementErrorCode | null> {
    for (const { record: r } of await this.open()) {
      if (r.intentDigest === own) continue;
      const pending = ON_CHAIN_PENDING_STATES.includes(r.state);
      const inProgress = PRE_SUBMISSION_STATES.includes(r.state);
      if (o.exclusive === true && pending) return 'RECONCILIATION_REQUIRED';
      if (o.exclusive === true && inProgress) return 'DUPLICATE_AUTHORIZATION';
      if (o.contentKey !== undefined && r.contentKey === o.contentKey && (pending || inProgress || (r.state === 'confirmed' && o.repeatAcknowledged !== true))) return 'DUPLICATE_AUTHORIZATION';
    }
    return null;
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
   * Compare-and-set state change following the lifecycle table. A new payload must be sealed for version
   * `expectedVersion + 1` and state `to`; the stored payload bytes may be passed again unchanged, and the record then
   * keeps the context they were sealed for (`sealedFor`; R2, REG-04).
   * @param opts `reconciled` (chain evidence) and, for `submitted -> abandoned`, `abandonEvidence` (R1, W6-04).
   * @throws SettlementError ILLEGAL_TRANSITION, RECONCILIATION_REQUIRED, CONSENT_REQUIRED, JOURNAL_CONFLICT, INVALID_INPUT,
   *   JOURNAL_UNAVAILABLE.
   */
  public async advance(intentDigest: string, expectedVersion: number, to: SettlementState, payload: Uint8Array, opts: TransitionOptions = {}): Promise<JournalRecord> {
    if (!(payload instanceof Uint8Array)) fail('INVALID_INPUT', 'payload must be bytes');
    const cur = await this.current(intentDigest);
    if (cur.released) fail('ILLEGAL_TRANSITION', 'record is released');
    if (cur.version !== expectedVersion) conflict();
    const next = transition(cur, to, opts);
    return this.write(cur, {
      intentDigest: cur.intentDigest, version: cur.version + 1, state: next.state, everSubmitted: next.everSubmitted, released: cur.released,
      ...(cur.contentKey === undefined ? {} : { contentKey: cur.contentKey }), ...(sameBytes(payload, cur.payload) ? keepPayload(cur) : { payload }),
    });
  }

  /**
   * Applies a reconciliation outcome (R1, RG-REC-05): steps through `reconciliationPath(record, to)` with
   * {@link advance}, each step a compare-and-set, for example `submitted -> included -> confirmed` for a recovery
   * `recommendedState` of `confirmed`. Already in `to`: returns the record unchanged (no write). If a later step loses
   * a race, the record stays at the last written (legal) state and JOURNAL_CONFLICT is thrown. `payload` is normally the
   * record's own payload; it stays readable at every step through `sealedFor` (R2, REG-04).
   * @throws SettlementError ILLEGAL_TRANSITION (no legal path), plus {@link advance} codes.
   */
  public async advanceTo(intentDigest: string, expectedVersion: number, to: SettlementState, payload: Uint8Array, opts: TransitionOptions = {}): Promise<JournalRecord> {
    if (!(payload instanceof Uint8Array)) fail('INVALID_INPUT', 'payload must be bytes');
    let cur = await this.current(intentDigest);
    if (cur.released) fail('ILLEGAL_TRANSITION', 'record is released');
    if (cur.version !== expectedVersion) conflict();
    const path = reconciliationPath(cur, to);
    if (path === null) return fail('ILLEGAL_TRANSITION', `no legal path ${cur.state} -> ${String(to)}`);
    for (const step of path) cur = await this.advance(intentDigest, cur.version, step, payload, opts);
    return copy(cur);
  }

  /**
   * AB2-NEW-03: writes a new payload without a state change, for a record that may still be on chain (`submitted`,
   * `included`, or abandoned after submission): its payload does not open any more, or newer evidence of the same
   * transaction replaces it. `payload` must be sealed for version `expectedVersion + 1` and the record's own state. The old
   * bytes are lost: the caller must have shown that they do not open, and that the new ones are evidence of this intent.
   * @throws SettlementError ILLEGAL_TRANSITION (any other record), JOURNAL_CONFLICT, INVALID_INPUT, JOURNAL_UNAVAILABLE.
   */
  public async replacePayload(intentDigest: string, expectedVersion: number, payload: Uint8Array): Promise<JournalRecord> {
    if (!(payload instanceof Uint8Array)) fail('INVALID_INPUT', 'payload must be bytes');
    const cur = await this.current(intentDigest);
    if (cur.version !== expectedVersion) conflict();
    if (!ON_CHAIN_PENDING_STATES.includes(cur.state) && !(cur.state === 'abandoned' && cur.everSubmitted)) fail('ILLEGAL_TRANSITION', `no payload can be replaced in state ${cur.state}`);
    return this.write(cur, {
      intentDigest: cur.intentDigest, version: cur.version + 1, state: cur.state, everSubmitted: cur.everSubmitted, released: cur.released, payload,
      ...(cur.contentKey === undefined ? {} : { contentKey: cur.contentKey }),
    });
  }

  /**
   * Marks a terminal record released. The digest stays recorded, so it can never be authorized again. An intent
   * abandoned after submission is never released: it stays watched until chain evidence moves it to `included` or
   * `failed` (R1, W6-04).
   * @throws SettlementError RECONCILIATION_REQUIRED (submitted/included/watched abandoned), ILLEGAL_TRANSITION (other
   *   non-terminal), JOURNAL_CONFLICT.
   */
  public async release(intentDigest: string, expectedVersion: number): Promise<JournalRecord> {
    const cur = await this.current(intentDigest);
    if (cur.released) return cur;
    if (cur.version !== expectedVersion) conflict();
    if (!isTerminal(cur.state)) {
      fail(classifyInterruption(cur.state).mustReconcileBeforeRetry ? 'RECONCILIATION_REQUIRED' : 'ILLEGAL_TRANSITION', `cannot release in state ${cur.state}`);
    }
    if (cur.state === 'abandoned' && cur.everSubmitted) fail('RECONCILIATION_REQUIRED', 'abandoned after submission: keep reconciling for late inclusion until it is included or failed');
    return this.write(cur, { ...cur, ...keepPayload(cur), version: cur.version + 1, released: true });
  }

  /**
   * Records needing attention after a restart (not yet released), each with its interruption class
   * (`classifyRecord`: an intent abandoned after submission is `watch-late-inclusion`).
   * @throws SettlementError INVALID_INPUT for any malformed or inconsistent record (fail closed), JOURNAL_UNAVAILABLE.
   */
  public async open(): Promise<readonly { readonly record: JournalRecord; readonly interruption: InterruptionClass }[]> {
    return (await this.records()).filter((r) => !r.released).map((record) => ({ record, interruption: classifyRecord(record) }));
  }

  /**
   * Every record, released ones included, each checked like {@link open} (R1-INT): the validated journal view and
   * record count the RAILGUN recovery module needs (`IntentJournalPort.list()` with the lifecycle invariants applied).
   * @throws SettlementError INVALID_INPUT for any malformed or inconsistent record (fail closed), JOURNAL_UNAVAILABLE.
   */
  public async records(): Promise<readonly JournalRecord[]> {
    const all = await port(() => this.journal.list());
    if (!Array.isArray(all)) return fail('INVALID_INPUT', 'journal list malformed');
    return Object.freeze(all.map((r) => copy(checked(r))));
  }
}
