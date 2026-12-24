import { LruMap, type KeyHasher } from './limiter.js';

/** Failure-budget tunables. */
export interface AbuseOptions {
  /** Costly failures tolerated per owner within the window. */
  readonly ownerMax: number;
  /** Costly failures tolerated per destination within the window; 0 disables the destination key. */
  readonly destinationMax: number;
  readonly windowMs: number;
  readonly maxKeys: number;
}

/**
 * Per-owner and per-destination budgets of "costly failures" (a sweep that was mined and reverted, or whose
 * state changed between the two simulations, or whose owner could not cover the amount). Once a source has
 * used its budget, further sweeps from or to it are refused before any RPC or gas is spent. Owners are
 * free to mint, so the destination budget is the stronger key against a single beneficiary.
 *
 * @remarks Keys are salted hashes and all state is dropped when the salt rotates, consistent with the
 * privacy notice. Memory is bounded by an LRU.
 */
export class FailureBudgets {
  private readonly owners: LruMap<string, number[]>;
  private readonly destinations: LruMap<string, number[]>;

  public constructor(
    private readonly o: AbuseOptions,
    private readonly hasher: KeyHasher,
    private readonly now: () => number,
  ) {
    this.owners = new LruMap(o.maxKeys);
    this.destinations = new LruMap(o.maxKeys);
    hasher.onRotate(() => {
      this.owners.clear();
      this.destinations.clear();
    });
  }

  /**
   * @param owner Lowercase owner address.
   * @param destination Lowercase destination address.
   * @returns Whether new work for this pair is still allowed, else seconds until the oldest strike expires.
   */
  public check(owner: string, destination: string): { ok: true } | { ok: false; retryAfterSeconds: number } {
    const a = this.o.ownerMax <= 0 ? 0 : this.wait(this.owners, this.hasher.hash(`o:${owner}`), this.o.ownerMax);
    const b = this.o.destinationMax <= 0 ? 0 : this.wait(this.destinations, this.hasher.hash(`d:${destination}`), this.o.destinationMax);
    const w = Math.max(a, b);
    return w === 0 ? { ok: true } : { ok: false, retryAfterSeconds: w };
  }

  /** Records one costly failure against both keys. */
  public record(owner: string, destination: string): void {
    if (this.o.ownerMax > 0) this.add(this.owners, this.hasher.hash(`o:${owner}`), this.o.ownerMax);
    if (this.o.destinationMax > 0) this.add(this.destinations, this.hasher.hash(`d:${destination}`), this.o.destinationMax);
  }

  private wait(map: LruMap<string, number[]>, key: string, max: number): number {
    const live = map.peek(key);
    if (live === undefined) return 0;
    const t = this.now();
    let keep = 0;
    for (let i = 0; i < live.length; i += 1) {
      const x = live[i]!;
      if (t - x < this.o.windowMs) {
        live[keep] = x;
        keep += 1;
      }
    }
    live.length = keep;
    if (keep === 0) {
      map.delete(key);
      return 0;
    }
    const oldest = live[0];
    if (keep < max || oldest === undefined) return 0;
    return Math.max(1, Math.ceil((oldest + this.o.windowMs - t) / 1000));
  }

  private add(map: LruMap<string, number[]>, key: string, max: number): void {
    const t = this.now();
    const live = (map.get(key) ?? []).filter((x) => t - x < this.o.windowMs);
    live.push(t);
    while (live.length > max) live.shift();
    map.set(key, live);
  }
}
