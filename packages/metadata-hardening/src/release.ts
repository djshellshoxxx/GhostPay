import {
  assertTestnetChain,
  MetadataHardeningError,
  parseEndpoint,
  randomBelow,
  randomInt,
  requireInput,
  resolveRng,
  shuffle,
  type RandomSource,
} from './guard.js';
import { fail, hostIdentity, isRecord, requireArray, requireRecord } from './validate.js';

/** A sweep waiting to be released. */
export interface PendingSweep {
  readonly id: string;
  /** Signed-order deadline, unix seconds (a non-negative safe integer). */
  readonly deadlineSec: number;
}

const MAX_SWEEPS = 100_000;
const MAX_ID_LENGTH = 128;

function checkSweepId(id: unknown): asserts id is string {
  requireInput(typeof id === 'string' && id.length > 0 && id.length <= MAX_ID_LENGTH, 'bad sweep id');
}

/** One planned release. */
export type ReleaseDecision =
  | { readonly id: string; readonly status: 'scheduled'; readonly releaseAtMs: number; readonly rank: number }
  | { readonly id: string; readonly status: 'rejected'; readonly reason: 'DEADLINE_TOO_CLOSE' };

/** Options for {@link planRelease}. */
export interface ReleaseOptions {
  readonly chainId: number;
  /** Current time, unix milliseconds (a non-negative safe integer). */
  readonly nowMs: number;
  /** Operator `releaseWindowSec`, 1..3600. */
  readonly windowSec: number;
  /**
   * Order lifetime in seconds the relayer must still see when the sweep reaches it, 0..3600.
   * Default 30: the `apps/relayer` default `deadline.minSeconds`. The relayer refuses a sweep with
   * `deadline <= now + minSeconds` (`deadline_too_soon`); pass the value its `GET /v1/info`
   * reports (`feePolicy.deadlineWindowSeconds.min`), plus any allowance for network delay.
   */
  readonly marginSec?: number;
}

/** `apps/relayer` default `deadline.minSeconds` (`src/config.ts`): the shortest order lifetime it admits. */
const DEFAULT_MARGIN_SEC = 30;
const MAX_MARGIN_SEC = 3600;

/**
 * MH-REL-2: random release time (uniform in the window) and unbiased order per sweep.
 *
 * @remarks Timing only: still one tx per sweep, never a multicall (HY-CON-5). A sweep is
 * scheduled only when even the latest release, `now + window`, is earlier than
 * `deadline - marginSec`, so the relayer still sees more than `marginSec` seconds of order
 * lifetime. Any other sweep is rejected with `DEADLINE_TOO_CLOSE` rather than released late.
 * Ties are broken by a shuffle so the order is a uniform permutation. The plan is plain data:
 * keep it in memory only (PO-LOG-2).
 *
 * Hides: arrival time/order versus chain order against a party that sees both edges. Does NOT hide
 * content or the payer-knows-S1 link.
 *
 * @throws {MetadataHardeningError} `UNSUPPORTED_CHAIN`; `INVALID_INPUT` for a time that is not a
 * non-negative safe integer, a window or margin out of range, or a bad or duplicate sweep;
 * `LIMIT_EXCEEDED` past 100 000 sweeps.
 */
export function planRelease(sweeps: readonly PendingSweep[], opts: ReleaseOptions, rng?: RandomSource): ReleaseDecision[] {
  requireRecord(opts, 'options');
  // Each option and sweep field is read once: the values checked are the values planned with.
  const { chainId, nowMs, windowSec } = opts;
  const marginSec = opts.marginSec ?? DEFAULT_MARGIN_SEC;
  assertTestnetChain(chainId);
  requireInput(Number.isInteger(windowSec) && windowSec >= 1 && windowSec <= 3600, 'window out of range');
  requireInput(Number.isInteger(marginSec) && marginSec >= 0 && marginSec <= MAX_MARGIN_SEC, 'margin out of range');
  const windowMs = windowSec * 1000;
  // Whole milliseconds, and `now + window` still exact, so every release time is a safe integer.
  requireInput(Number.isSafeInteger(nowMs) && nowMs >= 0 && Number.isSafeInteger(nowMs + windowMs), 'now out of range');
  requireArray(sweeps, 'sweeps', MAX_SWEEPS);
  const checked: PendingSweep[] = [];
  const ids = new Set<string>();
  for (const s of sweeps) {
    requireRecord(s, 'sweep');
    const { id, deadlineSec } = s;
    checkSweepId(id);
    requireInput(!ids.has(id), 'duplicate sweep id');
    ids.add(id);
    requireInput(Number.isSafeInteger(deadlineSec) && deadlineSec >= 0, 'deadline out of range');
    checked.push({ id, deadlineSec });
  }
  // Exact (bigint): the latest release must come before `deadline - margin`.
  const latestMs = BigInt(nowMs + windowMs);
  const decisions: ReleaseDecision[] = [];
  const ok: { id: string; at: number }[] = [];
  for (const s of shuffle(checked, rng)) {
    if ((BigInt(s.deadlineSec) - BigInt(marginSec)) * 1000n <= latestMs) {
      decisions.push({ id: s.id, status: 'rejected', reason: 'DEADLINE_TOO_CLOSE' });
      continue;
    }
    ok.push({ id: s.id, at: nowMs + Number(randomBelow(BigInt(windowMs) + 1n, rng)) });
  }
  const sorted = ok.slice().sort((a, b) => a.at - b.at); // stable: ties keep shuffled order
  sorted.forEach((o, rank) => decisions.push({ id: o.id, status: 'scheduled', releaseAtMs: o.at, rank }));
  return decisions;
}

/** Default body buckets in bytes (spec MH-REL-3 example). */
export const DEFAULT_BODY_BUCKETS: readonly number[] = Object.freeze([1024, 2048, 4096]);
const MAX_BODY_BYTES = 16 * 1024;
const PAD_OVERHEAD = 9; // ,"pad":""
const MAX_BUCKETS = 16;
const enc = new TextEncoder();

/**
 * MH-REL-3: pads a JSON object so its serialised UTF-8 length is exactly a bucket size, by adding
 * a `pad` member of random lowercase hex.
 *
 * @remarks The relayer must accept `pad` only as bounded hex and discard it ({@link stripPad}).
 * Does NOT hide IP, timing or destination host. Gain is small (spec).
 *
 * @throws {MetadataHardeningError} `LIMIT_EXCEEDED` when the body exceeds the largest bucket;
 * `INVALID_INPUT` when `body` already has `pad`.
 */
export function padBody(
  body: Readonly<Record<string, unknown>>,
  buckets: readonly number[] = DEFAULT_BODY_BUCKETS,
  rng?: RandomSource,
): string {
  requireRecord(body, 'body');
  requireInput(!('pad' in body), 'body already has a pad member');
  requireArray(buckets, 'buckets', MAX_BUCKETS, 'INVALID_INPUT');
  requireInput(buckets.length > 0 && buckets.every((b) => Number.isInteger(b) && b > 0 && b <= MAX_BODY_BYTES), 'bad buckets');
  const base = serializeObject(body);
  const baseLen = enc.encode(base).length;
  const empty = base === '{}';
  const overhead = empty ? PAD_OVERHEAD - 1 : PAD_OVERHEAD;
  const target = buckets.slice().sort((a, b) => a - b).find((b) => b >= baseLen + overhead);
  if (target === undefined) throw new MetadataHardeningError('LIMIT_EXCEEDED', 'body exceeds the largest bucket');
  assertNoPadMember(base);
  const n = target - baseLen - overhead;
  const bytes = new Uint8Array(Math.ceil(n / 2));
  resolveRng(rng).getRandomValues(bytes);
  const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('').slice(0, n);
  return empty ? `{"pad":"${hex}"}` : `${base.slice(0, -1)},"pad":"${hex}"}`;
}

/**
 * `JSON.stringify` that cannot leak a `TypeError` (BigInt, cycles, throwing getters or `toJSON`)
 * and cannot return anything but a JSON object text (arrays, strings, `undefined` from `toJSON`).
 */
function serializeObject(body: Readonly<Record<string, unknown>>): string {
  let text: unknown;
  try {
    text = JSON.stringify(body);
  } catch {
    throw new MetadataHardeningError('INVALID_INPUT', 'body is not JSON-serializable');
  }
  if (typeof text !== 'string' || !text.startsWith('{') || !text.endsWith('}')) fail('body must serialize to a JSON object');
  return text;
}

/** A `toJSON` that injects its own `pad` would make the padded text carry two. Checked on the final text size only. */
function assertNoPadMember(base: string): void {
  const parsed = JSON.parse(base) as unknown;
  if (!isRecord(parsed) || Object.hasOwn(parsed, 'pad')) fail('body already has a pad member');
}

/**
 * MH-REL-3 R1: removes `pad` from a parsed body after checking it is bounded lowercase hex.
 *
 * @throws {MetadataHardeningError} `INVALID_INPUT` when `pad` is not a string of 0..16384 hex digits.
 */
export function stripPad(parsed: Readonly<Record<string, unknown>>): Record<string, unknown> {
  requireRecord(parsed, 'body');
  const { pad, ...rest } = parsed;
  if (pad === undefined) return rest;
  requireInput(typeof pad === 'string' && pad.length <= MAX_BODY_BYTES && /^[0-9a-f]*$/.test(pad), 'pad must be bounded hex');
  return rest;
}

const MAX_RELAYERS = 8;
/** Upper bound on simultaneously pinned sweeps (memory only; callers `release` finished ones). */
const MAX_PINS = 4096;

/**
 * MH-REL-4 R1: validates a relayer URL list (1..8 entries, https or loopback http, no credentials,
 * each on its own host).
 *
 * @remarks Hosts are compared by name, not by URL: two entries that differ only in case, one
 * trailing dot, scheme, port or path, or that are both loopback names, are one host and are
 * refused, so a failover always moves to another host. Syntactic only, without DNS: two names of
 * one operator still pass.
 *
 * @returns Normalised URLs.
 */
export function validateRelayerUrls(urls: readonly string[]): string[] {
  requireArray(urls, 'relayer list', MAX_RELAYERS, 'INVALID_INPUT');
  requireInput(urls.length >= 1, 'relayer list must have 1..8 entries');
  const out = urls.map((u) => parseEndpoint(u));
  requireInput(new Set(out.map((u) => hostIdentity(u))).size === out.length, 'relayer URLs must be on different hosts');
  return out;
}

/**
 * MH-REL-4: pins each sweep to one relayer chosen by CSPRNG, so quote and sweep always share it
 * (quote tokens are HMACs of one relayer's secret). Failover needs explicit user confirmation and
 * never silently resends a signed order.
 *
 * Does NOT hide a sweep from its chosen relayer; operators may collude.
 */
export class RelayerPinning {
  private readonly urls: readonly string[];
  private readonly pins = new Map<string, string>();
  private readonly rng: RandomSource | undefined;

  /** @param urls Relayer URLs (validated). @param rng Optional random source. */
  public constructor(urls: readonly string[], rng?: RandomSource) {
    this.urls = validateRelayerUrls(urls);
    this.rng = rng;
  }

  /** Relayer for `sweepId`; the same URL on every call for that id. */
  public assign(sweepId: string): string {
    checkSweepId(sweepId);
    const have = this.pins.get(sweepId);
    if (have !== undefined) return have;
    if (this.pins.size >= MAX_PINS) throw new MetadataHardeningError('LIMIT_EXCEEDED', 'too many pinned sweeps: release finished ones');
    const pick = this.urls[randomInt(this.urls.length, this.rng)] as string;
    this.pins.set(sweepId, pick);
    return pick;
  }

  /**
   * Re-pins to a different relayer only after the user confirmed.
   *
   * An id that was never assigned is pinned to a random relayer. Nothing changes when it throws.
   *
   * @throws {MetadataHardeningError} `POLICY_REJECTED` without `userConfirmed === true`, `CONFLICT` with one relayer.
   */
  public failover(sweepId: string, userConfirmed: boolean): string {
    if (userConfirmed !== true) throw new MetadataHardeningError('POLICY_REJECTED', 'failover needs user confirmation');
    checkSweepId(sweepId);
    // Every check runs before the pin table is touched: a failed failover leaves no trace.
    if (this.urls.length < 2) throw new MetadataHardeningError('CONFLICT', 'no other relayer configured');
    const cur = this.pins.get(sweepId);
    if (cur === undefined && this.pins.size >= MAX_PINS) {
      throw new MetadataHardeningError('LIMIT_EXCEEDED', 'too many pinned sweeps: release finished ones');
    }
    const others = this.urls.filter((u) => u !== cur);
    const pick = others[randomInt(others.length, this.rng)] as string;
    this.pins.set(sweepId, pick);
    return pick;
  }

  /** Forgets a finished sweep (memory only). */
  public release(sweepId: string): void {
    checkSweepId(sweepId);
    this.pins.delete(sweepId);
  }
}
