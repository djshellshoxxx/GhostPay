import { SettlementError, type JournalRecord, type PreparedOperation, type SettlementGuard, type SettlementIntent } from '@ghostpay/settlement-provider';
import {
  RailgunRuntimeError, RailgunSettlementError, isRecoveryError, railgunRequestErrorView, settlementErrorView,
  type AuthorizedSubmission, type BucketBalances, type ChainReader, type InvoiceFacts, type LocalEngineState, type RailgunErrorReason, type RailgunRecoveryBindings, type RailgunRequestErrorView, type RailgunSettlementProvider, type ReconcileResult,
  type RestoreInputs, type RestorePhase, type RestoreReport, type RuntimeClient, type RuntimeClientErrorCode, type SettlementErrorView, type SignedRailgunRequest, type VerifiedBackupConfirmation,
  type VerifiedRailgunInventory,
} from '@ghostpay/settlement-railgun';
import type { WalletInfo, WalletSession } from '../../../lib/wallet';
import type { LocalConfig } from '../config/local-config';
import {
  ACTION_PHASES, type ActionName, type ActionResult, type ComposeCheck, type ComposeInput, type ComposeOperation, type FlowEvent, type InputProblem, type LockReason, type PayRequestSnapshot, type Phase,
  type RailgunControllerDeps, type Refusal, type ReviewSnapshot, type SepoliaSnapshot, type ViewSnapshot,
} from '../contract';
import { RailgunVaultError, type AppVault, type VaultError } from '../storage';
import { reduce } from './machine';
import type { SubmissionRecord } from './records';
import type { Sendable } from './submit';

/** Ends an action with a result that is not an error of the app. */
export class Refused extends Error {
  public override readonly name = 'Refused';
  public constructor(public readonly refusal: Refusal) {
    super(refusal.why);
  }
}
export const refuse = (refusal: Refusal): never => { throw new Refused(refusal); };
export const badInput = (code: InputProblem): never => refuse({ ok: false, why: 'input', code });
/** The run was ended (lock, cancel, dispose). Whatever comes back later changes nothing. */
class Stopped extends Error {}

/** For a cause that no package has a text for. */
export class ShownError extends Error {
  public override readonly name = 'ShownError';
  public constructor(public readonly view: SettlementErrorView) {
    super(view.title);
  }
}

const RUNTIME_REASON: Partial<Record<RuntimeClientErrorCode, RailgunErrorReason>> = {
  rpc: 'RPC_UNAVAILABLE', 'sync-incomplete': 'SYNC_FAILED', timeout: 'PORT_TIMEOUT', aborted: 'ABORTED', stopped: 'ABORTED', 'insufficient-balance': 'INSUFFICIENT_BALANCE', 'prove-failed': 'PROOF_GENERATION_FAILED',
};
export const runtimeFailed = (): RailgunSettlementError => new RailgunSettlementError('WALLET_UNAVAILABLE', 'runtime');
export const hasCode = (e: unknown, ...codes: readonly RuntimeClientErrorCode[]): boolean => e instanceof RailgunRuntimeError && codes.includes(e.code);
/** The start checks refuse a browser without `crypto.subtle`. So here only one checksum was not finished, and trying again helps (LAP-1). */
const causeOf = (e: unknown): unknown => (isRecoveryError(e, 'DIGEST_UNAVAILABLE') ? new RailgunVaultError('unavailable') : e);
/** Fixed text only: the message of an error is never shown. */
export function errorView(error: unknown): SettlementErrorView | RailgunRequestErrorView {
  const e = causeOf(error);
  if (e instanceof ShownError) return e.view;
  if (e instanceof RailgunRuntimeError) return settlementErrorView(new RailgunSettlementError(RUNTIME_REASON[e.code] ?? 'WALLET_UNAVAILABLE', 'runtime'));
  if (e instanceof RailgunVaultError) return settlementErrorView(new SettlementError(e.code === 'conflict' ? 'JOURNAL_CONFLICT' : 'JOURNAL_UNAVAILABLE', 'vault'));
  return railgunRequestErrorView(e) ?? settlementErrorView(e);
}

/** What one action does. It starts inside the call of the action. */
export interface Run {
  readonly signal: AbortSignal;
  /** Waits for `p`. Throws when the action was ended meanwhile. */
  readonly of: <T>(p: Promise<T>) => Promise<T>;
  readonly check: () => void;
}
interface ActiveRun extends Run {
  readonly name: ActionName;
  readonly end: (why: Refusal) => void;
  /** Settles when the action itself is over, also after it was ended. */
  inner: Promise<unknown>;
}

/** A payment request that was opened together with its invoice. */
export interface OpenedRequest { readonly signed: SignedRailgunRequest; readonly facts: InvoiceFacts; readonly view: PayRequestSnapshot }
/** What the user composes. It lives from `compose` until the payment is over. */
export interface Draft {
  readonly op: ComposeOperation;
  readonly from: 'form' | 'request';
  readonly request: OpenedRequest | null;
  input: ComposeInput | null;
  check: ComposeCheck | null;
  /** The provider found the same payment in the record. */
  repeat: boolean;
  quoted: { readonly intent: SettlementIntent; readonly prepared: PreparedOperation; readonly review: ReviewSnapshot } | null;
}
/** The last restore of this session. */
export interface Restored {
  readonly report: RestoreReport;
  readonly inputs: RestoreInputs;
  /** Head when the loss was found, and the newest one. */
  readonly foundAt: number;
  head: number;
  lastError: unknown;
}

/** An unlocked vault and everything that is known from it. Dropped as a whole by a lock. */
export interface Open {
  readonly vault: AppVault;
  readonly client: RuntimeClient;
  readonly reader: ChainReader;
  readonly guard: SettlementGuard;
  readonly config: LocalConfig;
  /** Ends with the session. */
  readonly life: AbortSignal;
  readonly close: () => void;
  /** Runs one job after the other: everything that writes the payment record. */
  readonly serial: <T>(job: () => Promise<T>) => Promise<T>;
  address: string | null;
  exportedSequence: number | null;
  inventory: VerifiedRailgunInventory | null;
  confirmation: VerifiedBackupConfirmation | null;
  provider: RailgunSettlementProvider | null;
  restorePhase: RestorePhase | null;
  /** False after the approval ended or the local config changed. */
  approved: boolean;
  /** Words of a new wallet, until the user has typed them once. */
  seed: Uint8Array | null;
  wordsLeft: number;
  /** The store of the runtime holds the wallet of this vault. */
  loaded: boolean;
  /** What the store of the runtime held when it was started, also when it is not the wallet of this vault. */
  holds: 'wallet' | 'empty' | null;
  /** More than 0 while the flow stops or starts the runtime itself. */
  quiet: number;
  /** The runtime failed and the flow has dealt with it. */
  ended: boolean;
  local: LocalEngineState | null;
  /** Head of the chain when the running restore started. */
  scanHead: number;
  balances: ReadonlyMap<string, BucketBalances>;
  refreshing: boolean;
  /** Something changed since the last scan. */
  stale: boolean;
  bindings: RailgunRecoveryBindings | null;
  records: readonly JournalRecord[];
  submissions: Map<string, SubmissionRecord | null>;
  checks: Map<string, ReconcileResult>;
  restored: Restored | null;
  /** Payments that the user gave up in this unlock although they may be paid. */
  givenUp: readonly string[];
  payer: { readonly session: WalletSession; readonly stop: () => void } | null;
  draft: Draft | null;
  /** Digest of the payment on the screen. */
  current: string | null;
  /** Why the runtime made no proof in the last `authorize`. */
  proofError: unknown;
  /** What `authorize` returned, for this account, and the request that it pays. Only in memory. */
  authorized: { readonly signed: AuthorizedSubmission; readonly from: string; readonly request: OpenedRequest | null } | null;
  sendable: Sendable | null;
  /** The step that the wallet did not send, and its payment. */
  unsent: { readonly id: string; readonly index: number; readonly refused: boolean } | null;
}

/** Phases without an open vault: a lock changes nothing there. */
const CLOSED: readonly Phase['k'][] = ['checking', 'unsupported', 'unavailable', 'elsewhere', 'no-vault', 'locked', 'wiping', 'wipe-failed'];

/** The state that the snapshot is made of, the one running action, and the end of a session. */
export class Core {
  public phase: Phase = { k: 'checking' };
  public error: ViewSnapshot['error'] = null;
  public providers: ViewSnapshot['providers'] = [];
  public config: LocalConfig | null = null;
  /** Whether the start checks found a vault. For the phases in which one of them stopped the view. */
  public stored = false;
  public sepolia: SepoliaSnapshot;
  public found: readonly WalletInfo[] = [];
  public connecting = false;
  public open: Open | null = null;
  /** Where `back` leads from a review that was opened from more than one phase. */
  public backTo: Phase | null = null;
  public disposed = false;
  private run: ActiveRun | null = null;
  /** See {@link beside}. */
  private side: ActiveRun | null = null;
  private snapshot: ViewSnapshot | null = null;
  private told = true;
  private trailing: Promise<unknown> = Promise.resolve();
  private readonly listeners = new Set<() => void>();
  private readonly timers = new Set<() => void>();

  public constructor(
    public readonly deps: RailgunControllerDeps, private readonly idle: SepoliaSnapshot, private readonly derive: (c: Core) => ViewSnapshot, private readonly entered: () => void,
  ) {
    this.sepolia = idle;
  }

  public get busy(): ActionName | null { return this.run?.name ?? null; }
  public getSnapshot(): ViewSnapshot { return this.snapshot ??= this.derive(this); }
  public subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }
  /** The next snapshot is a new one. Listeners hear of it a moment later, once for all changes of one step. */
  public changed(): void {
    this.snapshot = null;
    if (!this.told) return;
    this.told = false;
    queueMicrotask(() => {
      this.told = true;
      if (this.disposed) return;
      this.checkStore(); // so that nobody sees a wallet whose database is gone
      for (const listener of [...this.listeners]) listener();
    });
  }
  public send(e: FlowEvent): void {
    const from = this.phase;
    const next = reduce(from, e);
    if (next === from) return;
    this.phase = next;
    this.changed();
    if (next.k !== from.k) this.entered();
  }
  /** Shows an error that no action returns. */
  public show(e: unknown): ReturnType<typeof errorView> {
    const view = errorView(e);
    this.error = view;
    this.changed();
    return view;
  }
  /** Runs `job` later, unless the session or the view ends first. @returns cancel. */
  public after(ms: number, job: () => void): () => void {
    const stop = this.deps.clock.after(ms, () => { this.timers.delete(stop); job(); });
    this.timers.add(stop);
    return () => { this.timers.delete(stop); stop(); };
  }
  /** Like {@link after}, for a job of which only one may wait: a new start cancels the one before. */
  public single(ms: number, job: () => void): { readonly start: () => void } {
    let cancel = (): void => undefined;
    return { start: () => { cancel(); cancel = this.after(ms, job); } };
  }

  /** Why the action may not start now, or null. */
  public guard(name: ActionName): Refusal | null {
    if (this.disposed) return { ok: false, why: 'disposed' };
    if (!ACTION_PHASES[name].includes(this.phase.k)) return { ok: false, why: 'not-allowed' };
    return this.run === null || (name === 'cancelWork' && this.run.name !== name) ? null : { ok: false, why: 'busy' };
  }
  /** An action without I/O. */
  public now(name: ActionName, job: () => void): ActionResult {
    const no = this.guard(name);
    if (no !== null) return no;
    this.error = null;
    this.changed();
    try {
      job();
      return { ok: true, value: null };
    } catch (e) {
      return this.refusal(e);
    }
  }
  public async act<T>(name: ActionName, job: (r: Run) => Promise<T>): Promise<ActionResult<T>> {
    return this.guard(name) ?? this.start(name, job);
  }
  /**
   * For work that touches neither the vault nor a payment. It starts only while no action runs, and then nobody waits for it: other
   * actions start and end next to it, and a lock ends it without waiting (V3-FLOW-9). One at a time.
   */
  public async beside<T>(name: ActionName, job: (r: Run) => Promise<T>): Promise<ActionResult<T>> {
    return this.guard(name) ?? (this.side === null ? this.launch('side', name, job) : { ok: false, why: 'busy' });
  }
  /** Runs `job` as the one running action, without the check of {@link guard}. */
  public start<T>(name: ActionName, job: (r: Run) => Promise<T>): Promise<ActionResult<T>> { return this.launch('run', name, job); }
  private async launch<T>(as: 'run' | 'side', name: ActionName, job: (r: Run) => Promise<T>): Promise<ActionResult<T>> {
    let dead: Refusal | null = null;
    let settle: (why: Refusal) => void = () => undefined;
    const gone = new Promise<Refusal>((resolve) => { settle = resolve; });
    const abort = new AbortController();
    const check = (): void => { if (dead !== null) throw new Stopped(); };
    const run: ActiveRun = {
      name, signal: abort.signal, check, inner: gone,
      of: async (p) => { try { return await p; } finally { check(); } },
      end: (why) => {
        dead ??= why;
        abort.abort();
        settle(dead);
        if (this[as] === run) this[as] = null;
        this.changed();
      },
    };
    this[as] = run;
    this.error = null;
    this.changed();
    const inner = job(run).then((value): ActionResult<T> => ({ ok: true, value }), (e: unknown): Refusal => dead ?? this.refusal(e, as));
    run.inner = inner;
    const result = await Promise.race([inner, gone]);
    if (this[as] === run) {
      this[as] = null;
      this.changed();
    }
    return dead ?? result;
  }
  private refusal(error: unknown, as: 'run' | 'side' = 'run'): Refusal {
    const e = causeOf(error);
    if (e instanceof Refused) {
      if (e.refusal.why === 'error') {
        this.error = e.refusal.view;
        this.changed();
      }
      return e.refusal;
    }
    if (e instanceof RailgunVaultError) {
      this.changed(); // the state of the store may be another one now
      return { ok: false, why: 'vault', code: e.code };
    }
    // The error of an action that ran next to it matters more.
    return { ok: false, why: 'error', view: as === 'side' && this.error !== null ? errorView(e) : this.show(e) };
  }
  /** Ends the running action with `why`. @returns when it is really over. */
  public cut(why: Refusal): Promise<unknown> {
    const { run } = this;
    run?.end(why);
    return run?.inner ?? Promise.resolve();
  }

  /** The open vault. It is there in every phase in which an action asks for it. */
  public get session(): Open { return this.open ?? refuse({ ok: false, why: 'locked' }); }
  /** Whether `o` is still the open vault. */
  public alive(o: Open): boolean { return this.open === o; }

  /** Drops the open vault, every secret and everything that waits. The runtime is left to the caller. */
  public drop(): Open | null {
    const o = this.open;
    this.open = null;
    for (const stop of [...this.timers]) stop();
    this.timers.clear();
    o?.close();
    o?.seed?.fill(0);
    o?.payer?.stop();
    o?.vault.lock();
    return o;
  }
  /** Ends the session, now. The worker ends a little later: see {@link settled}. */
  public close(why: Refusal): void {
    const slow = this.run?.name === 'connectPayer'; // waits for a wallet window, not for the vault
    const run = this.cut(why);
    this.side?.end(why);
    const o = this.drop();
    this.error = null;
    this.backTo = null;
    this.connecting = false;
    this.sepolia = this.idle;
    this.trailing = Promise.allSettled([this.trailing, o?.client.stop(), slow ? null : run]);
    this.changed();
  }
  /** Resolves when the worker and the last action of the session before are gone. */
  public settled(): Promise<unknown> { return this.trailing; }
  public lock(error: VaultError | LockReason | null, why: Refusal = { ok: false, why: 'locked' }): void {
    if (this.disposed || CLOSED.includes(this.phase.k)) return;
    const failed = this.phase.k === 'failed';
    this.close(why);
    this.send({ t: 'lock', error: failed ? 'runtime-stopped' : error });
  }
  /**
   * The browser took the database away, or somebody else wrote to it: only a new unlock can go on (V3-FLOW-7). The vault does not tell by
   * itself, so this is asked with every change, when the page comes back, and every few seconds. A full or failing disk is no reason:
   * everything can still be read then.
   */
  public checkStore(): void {
    const code = this.open?.vault.failed() ?? null;
    // While a vault is opened or made, that action cleans up itself.
    if ((code === 'unavailable' || code === 'conflict') && this.phase.k !== 'unlocking') this.lock(code, { ok: false, why: 'vault', code });
  }
  /** The runtime failed: nothing goes on in this session. */
  public fail(): void {
    const view = settlementErrorView(runtimeFailed());
    this.close({ ok: false, why: 'error', view });
    this.error = view;
    this.send({ t: 'fatal', view });
  }
}
