/**
 * In-memory bounded replay store and replay key derivation (DESIGN.md section 2, step 7).
 */
import { utf8ToBytes } from '@noble/hashes/utils.js';
import { hexToBytes } from '@noble/hashes/utils.js';
import { taggedSha256, toHex } from './encoding.js';
import type { HexString, ReplayStore } from './types.js';

export const REPLAY_TAG = 'GhostPay/sd/replay/v1\0';

/** sha256("GhostPay/sd/replay/v1\0" || statement || 0x00 || challenge || audience). */
export function replayKey(statement: string, challenge: HexString, audience: string): HexString {
  return toHex(
    taggedSha256(
      REPLAY_TAG,
      utf8ToBytes(statement),
      new Uint8Array([0]),
      hexToBytes(challenge.slice(2)),
      utf8ToBytes(audience),
    ),
  );
}

/**
 * Bounded single-process store. Prunes expired entries; never evicts an unexpired key:
 * when full after pruning it reports 'unavailable'. `consume` is synchronous inside, hence atomic.
 *
 * `clock` MUST return unix SECONDS (same unit as `expiresAtSec`). Fail closed: a clock that is not a safe
 * non-negative integer, or an entry with `expiresAtSec <= clock()` (e.g. a millisecond clock), yields 'unavailable'
 * and stores nothing, so a replay can never slip through on a mis-configured clock.
 */
export class MemoryReplayStore implements ReplayStore {
  private readonly entries = new Map<string, number>();

  public constructor(
    private readonly clock: () => number,
    private readonly maxEntries: number = 10_000,
  ) {
    if (!Number.isSafeInteger(maxEntries) || maxEntries < 1) throw new RangeError('maxEntries must be >= 1');
  }

  public get size(): number {
    return this.entries.size;
  }

  public consume(key: HexString, expiresAtSec: number): Promise<'consumed' | 'already-consumed' | 'unavailable'> {
    return Promise.resolve(this.consumeSync(key, expiresAtSec));
  }

  private consumeSync(key: HexString, expiresAtSec: number): 'consumed' | 'already-consumed' | 'unavailable' {
    let now: number;
    try {
      now = this.clock();
    } catch {
      return 'unavailable';
    }
    if (!Number.isSafeInteger(now) || now < 0) return 'unavailable';
    if (!Number.isSafeInteger(expiresAtSec) || expiresAtSec <= now) return 'unavailable';
    const existing = this.entries.get(key);
    if (existing !== undefined && existing > now) return 'already-consumed';
    if (existing !== undefined) this.entries.delete(key);
    if (this.entries.size >= this.maxEntries) this.prune(now);
    if (this.entries.size >= this.maxEntries) return 'unavailable';
    this.entries.set(key, expiresAtSec);
    return 'consumed';
  }

  private prune(now: number): void {
    for (const [k, exp] of this.entries) if (exp <= now) this.entries.delete(k);
  }
}
