import { fail } from './errors.js';
import type { SyncedPool } from './sync.js';

/** Crowd estimate label; thresholds are cosmetic and MUST be shown with the raw count. */
export type CrowdLabel = 'none' | 'tiny' | 'small' | 'larger';

/** Options for {@link estimatePoolCrowd}. */
export interface CrowdOptions {
  /** Seconds per block of the chain (default 12). */
  readonly blockTimeSec?: number;
  /** ASP labels the withdrawal proves membership in: deposits outside this set cannot be its source. */
  readonly labels?: readonly bigint[];
}

/**
 * Counts deposits that could plausibly be the source of a withdrawal of `value` in the last
 * `windowSec` seconds: `deposit.value >= value`, label not ragequit (a ragequit ends the label's note chain) and,
 * when `opts.labels` is given, label in that ASP set (GPZK-09: both were counted before, inflating the crowd).
 *
 * @remarks This is a mechanism estimate, not an anonymity measure (N1, N3). A testnet pool with a few
 * users is effectively no crowd.
 */
export function estimatePoolCrowd(
  synced: SyncedPool,
  value: bigint,
  windowSec: number,
  opts: CrowdOptions = {},
): { deposits: number; label: CrowdLabel } {
  const bt = opts.blockTimeSec ?? 12;
  if (!Number.isFinite(windowSec) || !Number.isFinite(bt) || bt <= 0) {
    fail('INVALID_INPUT', 'invalid crowd window');
  }
  const blocks = Math.ceil(windowSec / bt);
  if (!Number.isFinite(blocks)) fail('INVALID_INPUT', 'invalid crowd window');
  const windowBlocks = BigInt(Math.max(0, blocks));
  const from = synced.lastBlock - windowBlocks;
  const ended = new Set(synced.ragequits.map((r) => r.label));
  const inSet = opts.labels === undefined ? undefined : new Set(opts.labels);
  const deposits = synced.deposits.filter((d) => d.value >= value && d.blockNumber > from && !ended.has(d.label) && (inSet === undefined || inSet.has(d.label))).length;
  const label: CrowdLabel = deposits === 0 ? 'none' : deposits < 10 ? 'tiny' : deposits < 50 ? 'small' : 'larger';
  return { deposits, label };
}
