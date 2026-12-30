import { GuardError, monotonicNow, requireConfig, type Clock } from './errors.js';
import { groupOfBucketKey } from './ip.js';

/** Key used for every request that arrives while the table is full of active entries. */
export const OVERFLOW_KEY = '\u0000overflow';

const MAX_KEY_LENGTH = 256;
const MAX_LOSS_SOURCES = 256;

/** How many of the oldest entries {@link BoundedTable} inspects for an idle one per insert (audit L-8). */
const EVICT_SCAN = 8;

/** Default bound of the per-group overflow table (audit M-3). */
const DEFAULT_OVERFLOW_GROUPS = 1024;

function ownProp(obj: object, key: string): unknown {
  return Object.hasOwn(obj, key) ? (obj as Readonly<Record<string, unknown>>)[key] : undefined;
}

function readStringKey(value: unknown, label: string): string {
  requireConfig(
    typeof value === 'string' && value.length >= 1 && value.length <= MAX_KEY_LENGTH,
    `${label} must be 1..256 characters`,
  );
  return value as string;
}

/**
 * Recency-ordered bounded map that never evicts an entry the caller still considers live. When full, it evicts
 * the least recently used idle entry among the {@link EVICT_SCAN} oldest, so one live entry at the front does not
 * pin eviction while idle ones sit right behind it, and an insert does constant work.
 * @internal
 */
class BoundedTable<V, C> {
  private readonly map = new Map<string, V>();
  private readonly groups = new Map<string, number>();
  private readonly keyGroups = new Map<string, string>();

  public constructor(
    private readonly max: number,
    private readonly idle: (v: V, ctx: C) => boolean,
  ) {}

  public get size(): number {
    return this.map.size;
  }

  public get(key: string): V | undefined {
    const v = this.map.get(key);
    if (v !== undefined) {
      this.map.delete(key);
      this.map.set(key, v);
    }
    return v;
  }

  /** Reads without refreshing the entry's recency (a read-only probe is not a use). */
  public peek(key: string): V | undefined {
    return this.map.get(key);
  }

  public groupSize(group: string): number {
    return this.groups.get(group) ?? 0;
  }

  /**
   * @param keep Keys the caller still holds (for example resolved earlier in the same operation); never chosen,
   *   though they count towards the scan.
   * @returns The key of the oldest idle entry among the {@link EVICT_SCAN} oldest, if any.
   */
  private evictable(ctx: C, keep?: ReadonlySet<string>): string | undefined {
    let n = 0;
    for (const [k, v] of this.map) {
      if (n++ >= EVICT_SCAN) break;
      if (keep?.has(k) !== true && this.idle(v, ctx)) return k;
    }
    return undefined;
  }

  /** @returns Whether {@link insert} with the same `keep` would succeed now. */
  public canInsert(ctx: C, keep?: ReadonlySet<string>): boolean {
    return this.map.size < this.max || this.evictable(ctx, keep) !== undefined;
  }

  /**
   * Inserts `key`, evicting an idle entry (not in `keep`) among the oldest ones if full.
   * @returns false if there was no room.
   */
  public insert(key: string, v: V, group: string, ctx: C, keep?: ReadonlySet<string>): boolean {
    if (this.map.size >= this.max) {
      const victim = this.evictable(ctx, keep);
      if (victim === undefined) return false;
      this.remove(victim);
    }
    this.map.set(key, v);
    this.keyGroups.set(key, group);
    this.groups.set(group, (this.groups.get(group) ?? 0) + 1);
    return true;
  }

  public remove(key: string): void {
    if (!this.map.delete(key)) return;
    const group = this.keyGroups.get(key) ?? '';
    this.keyGroups.delete(key);
    const n = this.groups.get(group) ?? 0;
    if (n <= 1) this.groups.delete(group);
    else this.groups.set(group, n - 1);
  }
}

/** Token-bucket tunables. */
export interface TokenBucketOptions {
  /** Refill rate in tokens per second, > 0. */
  readonly ratePerSecond: number;
  /** Bucket capacity (and initial content), >= 1. */
  readonly burst: number;
  /** Most distinct keys held, >= 1. */
  readonly maxKeys: number;
  /**
   * Capacity of each overflow bucket (per group and shared) used while a key has no slot of its own
   * (default `burst`).
   */
  readonly overflowBurst?: number;
  /** Maximum tracked keys per abuse group (default `max(1, ceil(maxKeys / 8))`). */
  readonly maxPerGroup?: number;
  /**
   * Most per-group overflow buckets held, integer >= 0 (default 1024). A newcomer without a slot of its own is
   * charged to its abuse group's overflow bucket; only when this table is also full of live (not refilled) buckets
   * does it share the one global overflow bucket. 0 keeps the single global bucket (audit M-3).
   */
  readonly maxOverflowGroups?: number;
  /** Derives an abuse group from a key. Pass a privacy-preserving group explicitly to `take` when keys are hashed. */
  readonly groupOf?: (key: string) => string;
}

/** Counters of a {@link TokenBucketLimiter} for alerting; never a key, group or address. */
export interface LimiterStats {
  /** Requests charged to any overflow bucket since construction. A sustained rate means a flood or a small table. */
  readonly overflowHits: number;
  /** Of those, requests charged to the shared last-resort bucket (the overflow table was full too). */
  readonly sharedOverflowHits: number;
  /** Tracked keys (excluding overflow). */
  readonly tableSize: number;
  /** Per-group overflow buckets currently held. */
  readonly overflowGroups: number;
}

/** Result of a limiter probe. */
export interface TakeResult {
  readonly ok: boolean;
  /** Milliseconds until `cost` tokens are available (0 when `ok`). */
  readonly retryAfterMs: number;
  /** True when the request was charged to an overflow bucket (its group's own or the shared one). */
  readonly overflow: boolean;
}

interface Bucket {
  tokens: number;
  last: number;
}

/**
 * Token-bucket rate limiter with bounded memory that cannot be reset by key flooding.
 *
 * Differences from `apps/relayer/src/limiter.ts` (haiku audit L6): elapsed time is clamped at 0 and
 * the default clock is monotonic, so a clock step never removes tokens; when the table is full, only
 * an idle (fully refilled) bucket is evicted, which loses nothing, and otherwise the newcomer is charged to its
 * abuse group's overflow bucket, so an attacker with many keys cannot evict and thereby refill a victim's
 * drained bucket, and an attacker who fills the table does not drain the overflow of other groups (M-3).
 *
 * Memory: at most `maxKeys` key buckets (with their group counters), `maxOverflowGroups` group overflow
 * buckets and one shared overflow bucket; keys and groups are at most 256 characters.
 *
 * @security Keys should come from {@link bucketKey} (or an owner/destination address), optionally
 *   hashed. The limiter stores keys as given.
 */
export class TokenBucketLimiter {
  private readonly ratePerSecond: number;
  private readonly burst: number;
  private readonly groupOf: (key: string) => string;
  private readonly now: Clock;
  private readonly table: BoundedTable<Bucket, number>;
  private readonly overflowBucket: Bucket;
  private readonly overflowBurst: number;
  private readonly overflowTable: BoundedTable<Bucket, number>;
  private readonly maxPerGroup: number;
  private overflowHits = 0;
  private sharedOverflowHits = 0;

  /**
   * @param opts Tunables (validated).
   * @param now Monotonic clock in ms.
   */
  public constructor(opts: TokenBucketOptions, now: Clock = monotonicNow) {
    requireConfig(typeof now === 'function', 'clock must be a function');
    let ratePerSecond: unknown;
    let burst: unknown;
    let maxKeys: unknown;
    let overflowBurstRaw: unknown;
    let maxPerGroupRaw: unknown;
    let maxOverflowGroupsRaw: unknown;
    let groupOfRaw: unknown;
    try {
      requireConfig(
        typeof opts === 'object' && opts !== null && !Array.isArray(opts) && !ArrayBuffer.isView(opts),
        'opts must be an object',
      );
      ratePerSecond = ownProp(opts, 'ratePerSecond');
      burst = ownProp(opts, 'burst');
      maxKeys = ownProp(opts, 'maxKeys');
      overflowBurstRaw = ownProp(opts, 'overflowBurst');
      maxPerGroupRaw = ownProp(opts, 'maxPerGroup');
      maxOverflowGroupsRaw = ownProp(opts, 'maxOverflowGroups');
      groupOfRaw = ownProp(opts, 'groupOf');
    } catch (e) {
      if (e instanceof GuardError) throw e;
      throw new GuardError('INVALID_CONFIG', 'invalid token bucket options');
    }
    requireConfig(
      typeof ratePerSecond === 'number' && Number.isFinite(ratePerSecond) && ratePerSecond > 0,
      'ratePerSecond must be > 0',
    );
    requireConfig(typeof burst === 'number' && Number.isFinite(burst) && burst >= 1, 'burst must be >= 1');
    requireConfig(
      typeof maxKeys === 'number' && Number.isInteger(maxKeys) && maxKeys >= 1,
      'maxKeys must be an integer >= 1',
    );
    const overflowBurst = overflowBurstRaw === undefined ? (burst as number) : overflowBurstRaw;
    requireConfig(
      typeof overflowBurst === 'number' && Number.isFinite(overflowBurst) && overflowBurst >= 1,
      'overflowBurst must be >= 1',
    );
    const maxPerGroup =
      maxPerGroupRaw === undefined ? Math.max(1, Math.ceil((maxKeys as number) / 8)) : maxPerGroupRaw;
    const maxOverflowGroups = maxOverflowGroupsRaw === undefined ? DEFAULT_OVERFLOW_GROUPS : maxOverflowGroupsRaw;
    requireConfig(
      typeof maxPerGroup === 'number' && Number.isInteger(maxPerGroup) && maxPerGroup >= 1,
      'maxPerGroup must be an integer >= 1',
    );
    requireConfig(
      typeof maxOverflowGroups === 'number' && Number.isInteger(maxOverflowGroups) && maxOverflowGroups >= 0,
      'maxOverflowGroups must be an integer >= 0',
    );
    requireConfig(
      groupOfRaw === undefined || typeof groupOfRaw === 'function',
      'groupOf must be a function',
    );

    this.ratePerSecond = ratePerSecond as number;
    this.burst = burst as number;
    this.overflowBurst = overflowBurst as number;
    this.maxPerGroup = maxPerGroup as number;
    this.groupOf = groupOfRaw === undefined ? groupOfBucketKey : (groupOfRaw as (key: string) => string);
    this.now = now;
    this.table = new BoundedTable<Bucket, number>(
      maxKeys as number,
      (b, t) => this.refilled(b, this.burst, t) >= this.burst,
    );
    this.overflowTable = new BoundedTable<Bucket, number>(
      maxOverflowGroups as number,
      (b, t) => this.refilled(b, this.overflowBurst, t) >= this.overflowBurst,
    );
    this.overflowBucket = { tokens: this.overflowBurst, last: this.currentTime() };
  }

  /** Number of tracked keys (excluding overflow). */
  public get size(): number {
    return this.table.size;
  }

  /** Cheap counters for alerting on overflow (contain no key, group or address). */
  public stats(): LimiterStats {
    return {
      overflowHits: this.overflowHits,
      sharedOverflowHits: this.sharedOverflowHits,
      tableSize: this.table.size,
      overflowGroups: this.overflowTable.size,
    };
  }

  /**
   * Consumes `cost` tokens for `key` if available.
   *
   * @param key Bucket key.
   * @param cost Tokens, >= 0 (default 1). A cost above the capacity can never succeed.
   */
  public take(key: string, cost = 1, abuseGroup?: string): TakeResult {
    const safeKey = readStringKey(key, 'key');
    requireConfig(typeof cost === 'number' && Number.isFinite(cost) && cost >= 0, 'cost must be >= 0');
    requireConfig(abuseGroup === undefined || typeof abuseGroup === 'string', 'group must be a string');
    const groupRaw: unknown = abuseGroup ?? this.groupOf(safeKey);
    const group = readStringKey(groupRaw, 'group');
    const now = this.currentTime();
    let bucket = this.table.get(safeKey);
    let overflow = false;
    let cap = this.burst;
    if (bucket === undefined) {
      const fresh = { tokens: this.burst, last: now };
      if (this.table.groupSize(group) < this.maxPerGroup && this.table.insert(safeKey, fresh, group, now))
        bucket = fresh;
      else {
        bucket = this.overflowFor(group, now);
        overflow = true;
        this.overflowHits++;
        if (bucket === this.overflowBucket) this.sharedOverflowHits++;
        cap = this.overflowBurst;
      }
    }
    bucket.tokens = this.refilled(bucket, cap, now);
    bucket.last = Math.max(bucket.last, now);
    if (bucket.tokens >= cost) {
      bucket.tokens -= cost;
      return { ok: true, retryAfterMs: 0, overflow };
    }
    const retryAfterMs =
      cost > cap
        ? Number.POSITIVE_INFINITY
        : Math.ceil(((cost - bucket.tokens) / this.ratePerSecond) * 1000);
    return { ok: false, retryAfterMs, overflow };
  }

  /** The overflow bucket of `group`: its own while the overflow table has room, else the shared last resort. */
  private overflowFor(group: string, now: number): Bucket {
    const own = this.overflowTable.get(group);
    if (own !== undefined) return own;
    const fresh = { tokens: this.overflowBurst, last: now };
    return this.overflowTable.insert(group, fresh, '', now) ? fresh : this.overflowBucket;
  }

  private currentTime(): number {
    const t = this.now();
    requireConfig(typeof t === 'number' && Number.isFinite(t), 'clock must return a finite number');
    return t;
  }

  private refilled(b: Bucket, cap: number, now = this.currentTime()): number {
    const elapsed = Math.max(0, now - b.last);
    return Math.min(cap, b.tokens + (elapsed / 1000) * this.ratePerSecond);
  }
}

/** Loss-budget tunables (amounts in wei or any integer unit). */
export interface LossBudgetOptions {
  /** Fixed accounting window, ms > 0. */
  readonly windowMs: number;
  /** Most unreimbursed loss charged to one key (and to one abuse group) per window. */
  readonly perKeyLimit: bigint;
  /** Most unreimbursed loss across all keys per window, charged once per reservation or charge. */
  readonly globalLimit: bigint;
  /** Most distinct keys held, and separately most distinct groups held, >= 1. */
  readonly maxKeys: number;
  /** Maximum tracked keys per abuse group (default `max(1, ceil(maxKeys / 8))`). */
  readonly maxPerGroup?: number;
  /**
   * Part of `globalLimit` only clean sources may use: a reservation or charge any of whose key or group entries
   * already lost money in the current window is admitted only up to `globalLimit - cleanReserve`, so sources that
   * keep losing cannot exhaust the global budget for everyone (default 0, at most `globalLimit`).
   */
  readonly cleanReserve?: bigint;
}

/** One source of a loss: a key, the abuse group it shares a limit with, and its overflow class. */
export interface LossSource {
  readonly key: string;
  /** Abuse group (default: the key itself). */
  readonly group?: string;
  /**
   * Overflow class (default `''`). While a table is full of live entries, newcomers share one overflow entry per
   * class, so sources of different classes (for example a destination and a client network) never share one.
   */
  readonly kind?: string;
}

interface ValidatedLossSource {
  readonly key: string;
  readonly group: string;
  readonly kind: string;
}

interface Spend {
  window: number;
  /** Reserved and charged in `window`. */
  spent: bigint;
  /** Settled or charged loss in `window`; non-zero makes the source unclean (see `cleanReserve`). */
  lost: bigint;
}

interface Resolved {
  /** Distinct key and group entries, the first source's key entry first. */
  readonly entries: readonly Spend[];
  readonly overflow: boolean;
  /** Removes the entries this resolution inserted. */
  readonly undo: () => void;
}

/** Most distinct {@link LossSource.kind} values (each holds one key and one group overflow entry). */
const MAX_LOSS_KINDS = 8;

function readSources(sources: readonly LossSource[]): readonly ValidatedLossSource[] {
  const out: ValidatedLossSource[] = [];
  try {
    requireConfig(Array.isArray(sources), 'sources must be a non-empty array');
    const len = sources.length;
    requireConfig(
      Number.isInteger(len) && len >= 1 && len <= MAX_LOSS_SOURCES,
      'sources must be a non-empty array',
    );
    for (let i = 0; i < len; i++) {
      if (!Object.hasOwn(sources, i)) throw new GuardError('INVALID_CONFIG', 'sparse sources array');
      const raw: unknown = sources[i];
      requireConfig(
        typeof raw === 'object' && raw !== null && !Array.isArray(raw) && !ArrayBuffer.isView(raw),
        'source must be an object',
      );
      const src = raw as object;
      const key = readStringKey(ownProp(src, 'key'), 'key');
      const groupRaw = ownProp(src, 'group');
      const group = groupRaw === undefined ? key : readStringKey(groupRaw, 'group');
      const kindRaw = ownProp(src, 'kind');
      const kind = kindRaw === undefined ? '' : kindRaw;
      requireConfig(typeof kind === 'string' && kind.length <= MAX_KEY_LENGTH, 'kind must be <= 256 characters');
      out.push({ key, group, kind: kind as string });
    }
  } catch (e) {
    if (e instanceof GuardError) throw e;
    throw new GuardError('INVALID_CONFIG', 'invalid loss sources');
  }
  return out;
}

/**
 * Caps gas the relayer paid without being reimbursed (reverted or front-run sweeps, S3-06), per
 * source key, per abuse group and globally, in fixed windows.
 *
 * Use: before sending, `allows(key)` / `allowsAll(sources)`; reserve the worst case with `reserve` /
 * `reserveAll` and settle the actual loss (zero for a reimbursed sweep); or record a loss directly with
 * `charge(key, gasCostWei)`. A reservation for several sources (one sweep keyed by destination and by client
 * network) charges each key and group once and the global limit once (audit L5-02).
 *
 * @security Key it on something costlier to mint than a fresh owner address: the client network
 *   bucket ({@link bucketKey}) and, separately, the destination. Per-owner keys alone are free to
 *   mint (S3-06). Keys and groups live in bounded tables that evict only entries from an earlier window, so they
 *   overflow only while full of live entries (L5-04); newcomers then share one overflow entry per
 *   {@link LossSource.kind}, and the reservation reports it.
 */
export class LossBudget {
  private readonly windowMs: number;
  private readonly perKeyLimit: bigint;
  private readonly globalLimit: bigint;
  private readonly now: Clock;
  private readonly keys: BoundedTable<Spend, number>;
  private readonly groups: BoundedTable<Spend, number>;
  private readonly overflowKeys = new Map<string, Spend>();
  private readonly overflowGroups = new Map<string, Spend>();
  private readonly global: Spend = { window: -1, spent: 0n, lost: 0n };
  private readonly maxPerGroup: number;
  private readonly cleanReserve: bigint;

  /**
   * @param opts Tunables (validated).
   * @param now Monotonic clock in ms.
   */
  public constructor(opts: LossBudgetOptions, now: Clock = monotonicNow) {
    requireConfig(typeof now === 'function', 'clock must be a function');
    let windowMs: unknown;
    let perKeyLimit: unknown;
    let globalLimit: unknown;
    let maxKeys: unknown;
    let maxPerGroupRaw: unknown;
    let cleanReserveRaw: unknown;
    try {
      requireConfig(
        typeof opts === 'object' && opts !== null && !Array.isArray(opts) && !ArrayBuffer.isView(opts),
        'opts must be an object',
      );
      windowMs = ownProp(opts, 'windowMs');
      perKeyLimit = ownProp(opts, 'perKeyLimit');
      globalLimit = ownProp(opts, 'globalLimit');
      maxKeys = ownProp(opts, 'maxKeys');
      maxPerGroupRaw = ownProp(opts, 'maxPerGroup');
      cleanReserveRaw = ownProp(opts, 'cleanReserve');
    } catch (e) {
      if (e instanceof GuardError) throw e;
      throw new GuardError('INVALID_CONFIG', 'invalid loss budget options');
    }
    requireConfig(
      typeof windowMs === 'number' && Number.isFinite(windowMs) && windowMs > 0,
      'windowMs must be > 0',
    );
    requireConfig(
      typeof perKeyLimit === 'bigint' && perKeyLimit >= 0n && typeof globalLimit === 'bigint' && globalLimit >= 0n,
      'limits must be >= 0',
    );
    requireConfig(
      typeof maxKeys === 'number' && Number.isInteger(maxKeys) && maxKeys >= 1,
      'maxKeys must be an integer >= 1',
    );
    const maxPerGroup =
      maxPerGroupRaw === undefined ? Math.max(1, Math.ceil((maxKeys as number) / 8)) : maxPerGroupRaw;
    requireConfig(
      typeof maxPerGroup === 'number' && Number.isInteger(maxPerGroup) && maxPerGroup >= 1,
      'maxPerGroup must be an integer >= 1',
    );
    const cleanReserve = cleanReserveRaw === undefined ? 0n : cleanReserveRaw;
    requireConfig(
      typeof cleanReserve === 'bigint' && cleanReserve >= 0n && cleanReserve <= (globalLimit as bigint),
      'cleanReserve must be in 0..globalLimit',
    );
    this.windowMs = windowMs as number;
    this.perKeyLimit = perKeyLimit as bigint;
    this.globalLimit = globalLimit as bigint;
    this.maxPerGroup = maxPerGroup as number;
    this.cleanReserve = cleanReserve as bigint;
    this.now = now;
    const idle = (e: Spend, w: number): boolean => e.window !== w;
    this.keys = new BoundedTable<Spend, number>(maxKeys as number, idle);
    this.groups = new BoundedTable<Spend, number>(maxKeys as number, idle);
  }

  /** @returns Whether one more unreimbursed spend is allowed for `key` (every limit strictly unspent). */
  public allows(key: string, group = key): boolean {
    const safeKey = readStringKey(key, 'key');
    const safeGroup = readStringKey(group, 'group');
    return this.allowsAll([{ key: safeKey, group: safeGroup }]);
  }

  /** @returns Whether one more unreimbursed spend is allowed for a loss attributed to all of `sources`. */
  public allowsAll(sources: readonly LossSource[]): boolean {
    const safeSources = readSources(sources);
    const w = this.windowIndex();
    return this.admits(this.resolve(safeSources, false, w), 1n, w);
  }

  /**
   * Records an unreimbursed loss.
   *
   * @param key Source key.
   * @param amount Loss, >= 0.
   * @returns The key's total in the current window after charging.
   */
  public charge(key: string, amount: bigint, group = key): bigint {
    const safeKey = readStringKey(key, 'key');
    const safeGroup = readStringKey(group, 'group');
    requireConfig(typeof amount === 'bigint' && amount >= 0n, 'amount must be >= 0');
    const w = this.windowIndex();
    const r = this.resolve([{ key: safeKey, group: safeGroup, kind: '' }], true, w);
    this.add(r, amount, amount, w);
    return (r.entries[0] as Spend).spent;
  }

  /** Atomically reserves a worst-case loss estimate so concurrent sends cannot overspend the budget. */
  public reserve(key: string, estimate: bigint, group = key): LossReservation | null {
    const safeKey = readStringKey(key, 'key');
    const safeGroup = readStringKey(group, 'group');
    return this.reserveAll([{ key: safeKey, group: safeGroup }], estimate);
  }

  /**
   * Atomically reserves a worst-case loss attributed to all of `sources` (for example a sweep's destination and
   * client network): every key and group limit must admit it, and the global limit is charged once.
   *
   * @returns The reservation, or `null` when any limit would be exceeded (nothing reserved).
   */
  public reserveAll(sources: readonly LossSource[], estimate: bigint): LossReservation | null {
    requireConfig(typeof estimate === 'bigint' && estimate >= 0n, 'estimate must be >= 0');
    const safeSources = readSources(sources);
    const window = this.windowIndex();
    // Admit against the entries the reservation really gets: with one free slot left, a second new key spills into
    // an overflow entry that a read-only probe would not have charged.
    const held = this.resolve(safeSources, true, window);
    if (!this.admits(held, estimate, window)) {
      held.undo();
      return null;
    }
    this.add(held, estimate, 0n, window);
    let settled = false;
    const settle = (actual: bigint): boolean => {
      requireConfig(typeof actual === 'bigint' && actual >= 0n, 'actual must be >= 0');
      if (settled) return false;
      settled = true;
      const w = this.windowIndex();
      // A late settlement is a loss of the current window, charged once like any other.
      if (w === window) this.add(held, actual - estimate, actual, w);
      else this.add(this.resolve(safeSources, true, w), actual, actual, w);
      return true;
    };
    const release = (): boolean => {
      if (settled) return false;
      settled = true;
      const w = this.windowIndex();
      if (w === window) this.add(held, -estimate, 0n, w);
      return true;
    };
    return {
      window,
      estimate,
      overflow: held.overflow,
      get settled() {
        return settled;
      },
      settle,
      release,
    };
  }

  /** Finds (or with `create`, inserts) the distinct entries of `sources`; a read-only probe changes nothing. */
  private resolve(sources: readonly ValidatedLossSource[], create: boolean, w: number): Resolved {
    const entries = new Set<Spend>();
    const inserted: (() => void)[] = [];
    // Keys this resolution already holds per table: a stale hit is idle, and evicting it for a later source would
    // charge an orphaned entry and reset that key's spend (review R1).
    const heldKeys = new Set<string>();
    const heldGroups = new Set<string>();
    let overflow = false;
    const undo = (): void => {
      for (const remove of inserted) remove();
    };
    // A probe must enforce the same kind limit, including distinct new kinds
    // in one call, without consuming any persistent overflow slots.
    const keySpills = create ? this.overflowKeys : new Map(this.overflowKeys);
    const groupSpills = create ? this.overflowGroups : new Map(this.overflowGroups);
    const spillOf = (spills: Map<string, Spend>, kind: string): Spend => {
      const existing = spills.get(kind);
      if (existing !== undefined) return existing;
      requireConfig(spills.size < MAX_LOSS_KINDS, 'at most 8 loss source kinds');
      const fresh = { window: -1, spent: 0n, lost: 0n };
      spills.set(kind, fresh);
      if (create) inserted.push(() => spills.delete(kind));
      return fresh;
    };
    const pick = (
      table: BoundedTable<Spend, number>,
      key: string,
      group: string,
      spills: Map<string, Spend>,
      kind: string,
      partition: boolean,
      held: Set<string>,
    ): Spend => {
      const hit = create ? table.get(key) : table.peek(key);
      if (hit !== undefined) {
        held.add(key);
        return hit;
      }
      if ((!partition || table.groupSize(group) < this.maxPerGroup) && table.canInsert(w, held)) {
        const fresh = { window: w, spent: 0n, lost: 0n };
        held.add(key);
        if (create) {
          table.insert(key, fresh, group, w, held);
          inserted.push(() => table.remove(key));
        }
        return fresh;
      }
      overflow = true;
      return spillOf(spills, kind);
    };
    try {
      for (const src of sources) {
        entries.add(pick(this.keys, src.key, src.group, keySpills, src.kind, true, heldKeys));
        entries.add(pick(this.groups, src.group, '', groupSpills, src.kind, false, heldGroups));
      }
    } catch (e) {
      undo();
      throw e;
    }
    return {
      entries: [...entries],
      overflow,
      undo,
    };
  }

  private admits(r: Resolved, amount: bigint, w: number): boolean {
    let clean = true;
    for (const e of r.entries) {
      const spent = e.window === w ? e.spent : 0n;
      const lost = e.window === w ? e.lost : 0n;
      if (amount > this.perKeyLimit - spent) return false;
      if (lost > 0n) clean = false;
    }
    const globalSpent = this.global.window === w ? this.global.spent : 0n;
    const cap = clean ? this.globalLimit : this.globalLimit - this.cleanReserve;
    return amount <= cap - globalSpent;
  }

  /** Adds `delta` to every entry and once to the global total; `lost` marks settled or charged loss. */
  private add(r: Resolved, delta: bigint, lost: bigint, w: number): void {
    for (const e of [...r.entries, this.global]) {
      if (e.window !== w) {
        e.window = w;
        e.spent = 0n;
        e.lost = 0n;
      }
      e.spent += delta;
      e.lost += lost;
    }
  }

  private windowIndex(): number {
    const t = this.now();
    requireConfig(typeof t === 'number' && Number.isFinite(t), 'clock must return a finite number');
    const w = Math.floor(Math.max(0, t) / this.windowMs);
    requireConfig(Number.isFinite(w), 'window out of range');
    return w;
  }
}

/** A single-use loss reservation. `release()` is shorthand for settling zero loss. */
export interface LossReservation {
  readonly window: number;
  readonly estimate: bigint;
  /** True when a key or group of the reservation was charged to a shared overflow entry (tables full). */
  readonly overflow: boolean;
  readonly settled: boolean;
  settle(actual: bigint): boolean;
  release(): boolean;
}
