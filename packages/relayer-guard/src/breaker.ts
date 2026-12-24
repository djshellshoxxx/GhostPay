import { BreakerOpenError, GuardError, monotonicNow, requireConfig, type Clock } from './errors.js';

/** Breaker state. */
export type BreakerState = 'closed' | 'open' | 'half_open';

/** Health derived from the state: `half_open` is never reported as `ok` (audit S3-05). */
export type BreakerHealth = 'ok' | 'degraded' | 'unhealthy';

/**
 * How one operation affects the breaker.
 *
 * - `success`: the downstream dependency worked (closes a half-open breaker).
 * - `failure`: an **operational** failure (RPC down, send failed, receipt timeout).
 * - `neutral`: the result says nothing about the dependency's health (user input error, simulation
 *   revert, nonce already used, budget or gas-price cap, a mined revert the user caused). Neutral
 *   outcomes are never counted and release a half-open probe slot.
 */
export type Outcome = 'success' | 'failure' | 'neutral';

/** Breaker tunables. All durations in milliseconds of the injected clock. */
export interface GuardedBreakerOptions {
  /** Outcomes remembered (sliding count window), >= minSamples. */
  readonly windowSize: number;
  /** Minimum counted outcomes before the failure ratio is evaluated, >= 1. */
  readonly minSamples: number;
  /** Failure ratio in (0, 1] at or above which the breaker opens. */
  readonly failureRatio: number;
  /** Time open before a probe is admitted, > 0. */
  readonly cooldownMs: number;
  /** A probe not settled within this time counts as a failure and re-opens the breaker, > 0. */
  readonly probeTimeoutMs: number;
  /** Neutral probe results tolerated in one half-open episode before requiring a validated caller (default 5). */
  readonly maxNeutralProbes?: number;
}

/** Admission hint used only while half-open; closed-state behavior remains unchanged. */
export interface AcquireOptions {
  /** Whether the request has passed cheap request/signature/quote/rate-limit validation. */
  readonly validated?: boolean;
}

const PROBE_RETRY_HINT_MS = 1_000;

function ownProp(obj: object, key: string): unknown {
  return Object.hasOwn(obj, key) ? (obj as Readonly<Record<string, unknown>>)[key] : undefined;
}

/** A single-use admission ticket. Exactly one {@link Permit.settle} call has an effect. */
export interface Permit {
  /** True when this permit is the half-open probe. */
  readonly probe: boolean;
  /** True once settled (or once superseded by a state change). */
  readonly settled: boolean;
  /**
   * Reports the outcome.
   *
   * @returns True if the outcome was applied; false for a repeated call or a stale permit (the
   *   breaker changed state since it was issued).
   */
  settle(outcome: Outcome): boolean;
}

/** Result passed to a {@link GuardedBreaker.run} classifier. */
export type RunResult<T> =
  { readonly ok: true; readonly value: T } | { readonly ok: false; readonly error: unknown };

/**
 * Count-window circuit breaker whose half-open probe can never wedge.
 *
 * Differences from `apps/relayer/src/breaker.ts` at commit ce9996b (audit S3-05/S3-06):
 * every admission is a {@link Permit} that must be settled; a `neutral` probe result frees the probe
 * slot instead of leaving the breaker half-open forever; an unsettled probe expires after
 * `probeTimeoutMs`; late settlements from an earlier state are ignored; {@link GuardedBreaker.health}
 * reports `half_open` as `degraded`.
 *
 * @security Availability control only. It decides whether the relayer spends gas, it never decides
 *   whether a sweep is valid. A caller that classifies attacker-caused reverts as `failure` re-opens
 *   breaker poisoning (S3-06); use {@link classifyRelayOutcome} or an equivalent table.
 */
export class GuardedBreaker {
  private readonly windowSize: number;
  private readonly minSamples: number;
  private readonly failureRatio: number;
  private readonly cooldownMs: number;
  private readonly probeTimeoutMs: number;
  private readonly maxNeutralProbes: number;
  private readonly now: Clock;
  private readonly outcomes: boolean[] = [];
  private current: BreakerState = 'closed';
  private openedAt = 0;
  private generation = 0;
  private probeIssuedAt: number | null = null;
  private neutralProbes = 0;

  /**
   * @param opts Tunables (validated; throws `GuardError` INVALID_CONFIG).
   * @param now Monotonic clock (default `performance.now`).
   */
  public constructor(opts: GuardedBreakerOptions, now: Clock = monotonicNow) {
    requireConfig(typeof now === 'function', 'clock must be a function');
    let windowSize: unknown;
    let minSamples: unknown;
    let failureRatio: unknown;
    let cooldownMs: unknown;
    let probeTimeoutMs: unknown;
    let maxNeutralProbesRaw: unknown;
    try {
      requireConfig(
        typeof opts === 'object' && opts !== null && !Array.isArray(opts) && !ArrayBuffer.isView(opts),
        'opts must be an object',
      );
      minSamples = ownProp(opts, 'minSamples');
      windowSize = ownProp(opts, 'windowSize');
      failureRatio = ownProp(opts, 'failureRatio');
      cooldownMs = ownProp(opts, 'cooldownMs');
      probeTimeoutMs = ownProp(opts, 'probeTimeoutMs');
      maxNeutralProbesRaw = ownProp(opts, 'maxNeutralProbes');
    } catch (e) {
      if (e instanceof GuardError) throw e;
      throw new GuardError('INVALID_CONFIG', 'invalid breaker options');
    }
    requireConfig(
      typeof minSamples === 'number' && Number.isInteger(minSamples) && minSamples >= 1,
      'minSamples must be an integer >= 1',
    );
    requireConfig(
      typeof windowSize === 'number' && Number.isInteger(windowSize) && windowSize >= (minSamples as number),
      'windowSize must be an integer >= minSamples',
    );
    requireConfig(
      typeof failureRatio === 'number' && Number.isFinite(failureRatio) && failureRatio > 0 && failureRatio <= 1,
      'failureRatio must be in (0, 1]',
    );
    requireConfig(
      typeof cooldownMs === 'number' && Number.isFinite(cooldownMs) && cooldownMs > 0,
      'cooldownMs must be > 0',
    );
    requireConfig(
      typeof probeTimeoutMs === 'number' && Number.isFinite(probeTimeoutMs) && probeTimeoutMs > 0,
      'probeTimeoutMs must be > 0',
    );
    const maxNeutralProbes = maxNeutralProbesRaw === undefined ? 5 : maxNeutralProbesRaw;
    requireConfig(
      typeof maxNeutralProbes === 'number' && Number.isInteger(maxNeutralProbes) && maxNeutralProbes >= 1,
      'maxNeutralProbes must be an integer >= 1',
    );
    this.minSamples = minSamples as number;
    this.windowSize = windowSize as number;
    this.failureRatio = failureRatio as number;
    this.cooldownMs = cooldownMs as number;
    this.probeTimeoutMs = probeTimeoutMs as number;
    this.maxNeutralProbes = maxNeutralProbes as number;
    this.now = now;
  }

  /** Current state after applying any due probe expiry. */
  public get state(): BreakerState {
    this.expireProbe();
    return this.current;
  }

  /** @returns `ok` (closed), `degraded` (half-open, or open with the cooldown elapsed), `unhealthy` (open, cooling down). */
  public health(): BreakerHealth {
    const s = this.state;
    if (s === 'closed') return 'ok';
    if (s === 'half_open') return 'degraded';
    return this.currentTime() - this.openedAt >= this.cooldownMs ? 'degraded' : 'unhealthy';
  }

  /** @returns Cooldown remaining, or a bounded retry hint while a half-open probe is in flight. */
  public retryAfterMs(): number {
    const s = this.state;
    if (s === 'half_open' && this.probeIssuedAt !== null) {
      const remaining = this.probeTimeoutMs - (this.currentTime() - this.probeIssuedAt);
      return Math.max(1, Math.min(PROBE_RETRY_HINT_MS, remaining));
    }
    if (s !== 'open') return 0;
    return Math.max(0, this.cooldownMs - (this.currentTime() - this.openedAt));
  }

  /**
   * Requests admission.
   *
   * @param opts In half-open state, unvalidated callers do not consume the probe; after repeated
   *   neutral outcomes only a caller explicitly marked validated may take the probe.
   * @returns A permit, or `null` when the breaker is cooling down, a probe is in flight, or a
   *   half-open caller is not eligible.
   */
  public tryAcquire(opts: AcquireOptions = {}): Permit | null {
    let validated: unknown;
    try {
      requireConfig(
        typeof opts === 'object' && opts !== null && !Array.isArray(opts) && !ArrayBuffer.isView(opts),
        'acquire options must be an object',
      );
      validated = ownProp(opts, 'validated');
    } catch (e) {
      if (e instanceof GuardError) throw e;
      throw new GuardError('INVALID_CONFIG', 'invalid acquire options');
    }
    requireConfig(validated === undefined || typeof validated === 'boolean', 'validated must be a boolean');

    const s = this.state;
    if (s === 'closed') return this.permit(false);
    if (s === 'open') {
      if (this.currentTime() - this.openedAt < this.cooldownMs) return null;
      this.transition('half_open');
    }
    if (this.probeIssuedAt !== null) return null;
    if (validated === false) return null;
    if (validated !== true && this.neutralProbes >= this.maxNeutralProbes) return null;
    this.probeIssuedAt = this.currentTime();
    return this.permit(true);
  }

  /**
   * Opens the breaker immediately (for example, hot-key balance below the floor).
   *
   * @security Call on operator-observed conditions only, never on request content.
   */
  public trip(): void {
    this.transition('open');
  }

  /** Closes the breaker and forgets history (operator action). */
  public reset(): void {
    this.transition('closed');
  }

  /**
   * Runs `fn` under a permit and settles it on every path, including a throwing classifier
   * (settled `neutral`).
   *
   * @param fn Operation.
   * @param classify Maps the result or thrown error to an {@link Outcome}.
   * @returns The value of `fn`.
   * @throws {BreakerOpenError} When no permit is available; otherwise whatever `fn` threw.
   */
  public async run<T>(fn: () => Promise<T>, classify: (r: RunResult<T>) => Outcome, opts?: AcquireOptions): Promise<T> {
    const permit = this.tryAcquire(opts);
    if (permit === null) throw new BreakerOpenError(this.retryAfterMs());
    try {
      let value: T;
      try {
        value = await fn();
      } catch (error) {
        permit.settle(classify({ ok: false, error }));
        throw error;
      }
      permit.settle(classify({ ok: true, value }));
      return value;
    } finally {
      if (!permit.settled) permit.settle('neutral');
    }
  }

  private currentTime(): number {
    const t = this.now();
    requireConfig(typeof t === 'number' && Number.isFinite(t), 'clock must return a finite number');
    return t;
  }

  private permit(probe: boolean): Permit {
    const gen = this.generation;
    let done = false;
    const stale = (): boolean => gen !== this.generation;
    const settle = (outcome: Outcome): boolean => {
      requireConfig(
        outcome === 'success' || outcome === 'failure' || outcome === 'neutral',
        'outcome must be success, failure, or neutral',
      );
      if (done) return false;
      done = true;
      this.expireProbe();
      if (stale()) return false;
      this.apply(probe, outcome);
      return true;
    };
    return {
      probe,
      get settled(): boolean {
        return done || stale();
      },
      settle,
    };
  }

  private apply(probe: boolean, outcome: Outcome): void {
    if (probe) {
      if (outcome === 'success') this.transition('closed');
      else if (outcome === 'failure') this.transition('open');
      else {
        this.probeIssuedAt = null;
        this.neutralProbes++;
      }
      return;
    }
    if (outcome === 'neutral') return;
    this.outcomes.push(outcome === 'success');
    if (this.outcomes.length > this.windowSize) this.outcomes.shift();
    if (outcome === 'failure' && this.outcomes.length >= this.minSamples) {
      const failures = this.outcomes.filter((ok) => !ok).length;
      if (failures / this.outcomes.length >= this.failureRatio) this.transition('open');
    }
  }

  private expireProbe(): void {
    const issued = this.probeIssuedAt;
    if (this.current === 'half_open' && issued !== null && this.currentTime() - issued >= this.probeTimeoutMs) {
      this.transition('open');
      // Expiry is evaluated lazily; the cooldown runs from the moment the probe expired, not from
      // the first later observation (found by the property test in breaker.test.ts).
      this.openedAt = issued + this.probeTimeoutMs;
    }
  }

  private transition(to: BreakerState): void {
    this.current = to;
    this.generation += 1;
    this.probeIssuedAt = null;
    this.neutralProbes = 0;
    this.outcomes.length = 0;
    if (to === 'open') this.openedAt = this.currentTime();
  }
}

/** Relay result classes known to {@link classifyRelayOutcome}. */
export type RelayResultClass =
  | 'confirmed'
  | 'rpc_error'
  | 'send_failed'
  | 'receipt_timeout'
  | 'mined_revert_unexplained'
  | 'simulation_reverted'
  | 'invalid_request'
  | 'nonce_used'
  | 'quote_invalid'
  | 'budget_exhausted'
  | 'gas_price_too_high'
  | 'gas_limit_too_high'
  | 'loss_budget_exhausted'
  | 'mined_revert_state_changed';

const OUTCOME_TABLE: Readonly<Record<RelayResultClass, Outcome>> = {
  confirmed: 'success',
  rpc_error: 'failure',
  send_failed: 'failure',
  receipt_timeout: 'failure',
  mined_revert_unexplained: 'failure',
  simulation_reverted: 'neutral',
  invalid_request: 'neutral',
  nonce_used: 'neutral',
  quote_invalid: 'neutral',
  budget_exhausted: 'neutral',
  gas_price_too_high: 'neutral',
  gas_limit_too_high: 'neutral',
  loss_budget_exhausted: 'neutral',
  mined_revert_state_changed: 'neutral',
};

/**
 * Default outcome table for a sweep relayer.
 *
 * `mined_revert_state_changed` is a mined revert whose re-simulation at the inclusion block shows the
 * owner's state changed after the relayer's simulation (front-run, S3-06): it is the attacker's doing,
 * so it is neutral for the breaker and must be charged to a {@link LossBudget} instead.
 *
 * @param c Result class.
 * @returns The breaker outcome.
 */
export function classifyRelayOutcome(c: RelayResultClass): Outcome {
  requireConfig(typeof c === 'string' && Object.hasOwn(OUTCOME_TABLE, c), 'unknown relay result class');
  return OUTCOME_TABLE[c];
}
