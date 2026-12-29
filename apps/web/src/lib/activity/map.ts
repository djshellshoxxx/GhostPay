/**
 * Maps existing authoritative records onto {@link ActivityRow}s. Presentation only: it never decides settlement or
 * finality, never reads a clock, storage or the network, and never throws on input.
 *
 * Inputs are `unknown`-grade. Every field is validated against the same rules as the source's own validators
 * (`validateReconciliationRecord` in ux-vault and `validAttempt` in the attempt journal: case-strict hex, plain objects,
 * no unknown keys, the status/source and lateAcceptedAt couplings, and the recomputed record id); a record
 * that fails comes back as `{ ok: false, reason, field?, id? }` (field names are fixed literals, never input text). The
 * caller keeps the untouched source record, and {@link partitionMapResults} keeps every rejection countable.
 *
 * What each source does and does not record (so nothing is invented):
 *  - ReconciliationRecord (incoming): amount in minor units, asset, block time (absent on legacy records), log index,
 *    invoice digest, scan evidence. No fee is paid by the receiver. Every record comes from a router scan of stealth
 *    announcements (`evidenceSource` is validated to be one of the two router-scan values), so privacy mode is `stealth`.
 *  - WalletAttempt (outgoing): key, chain, account, kind, call digest, hash, nonce, createdAt. NO amount, fee, recipient
 *    or block time. The call digest is a hash of the whole call: it is never decoded into an amount and never used as an
 *    invoice reference. The only time is the local `createdAt`.
 */
import type { WalletAttempt } from '../duplicateAttemptJournal';
import { registryAssetResolver, type AssetResolver } from './assets';
import { buildExactAmount, unknownAssetAmount } from './format';
import { parseScope, type NormalizedScope, type ScopeFailure } from './scope';
import { EVIDENCE_STATUS_TO_ACTIVITY, promoteFinalized, statusFromAttempt, statusFromEvidence } from './status';
import type { ActivityAmount, ActivityRow, ActivityStatusSource, ActivityTime, EvidenceStatus } from './types';

const MAX_MS = 8_640_000_000_000_000;
const MAX_BLOCK_SECONDS = BigInt(MAX_MS / 1000);
const MAX_UINT256 = (1n << 256n) - 1n;
const MAX_ID_LENGTH = 512;
const MAX_REPLACEMENTS = 8;
const HASH32 = /^0x[0-9a-f]{64}$/;
const HASH20 = /^0x[0-9a-f]{40}$/;
const KEY32 = /^[0-9a-f]{64}$/;
const DIGITS = /^(0|[1-9][0-9]{0,15})$/;
const AMOUNT = /^[1-9][0-9]{0,77}$/;
const ATTEMPT_ID = /^[0-9a-f-]{36}$/;
const ATTEMPT_KINDS: ReadonlySet<unknown> = new Set(['payment', 'approval', 'registry', 'transaction']);
const EVIDENCE_SOURCES: ReadonlySet<unknown> = new Set(['verified-router-scan', 'router-scan-candidate']);
const PROVENANCE: ReadonlySet<unknown> = new Set(['live-scan', 'imported-history']);

export interface MapContextOptions {
  /** `{ sellerKeyId?, account?, chainIds }`: what the rows are for. Records outside it are rejected as `out-of-scope`. */
  readonly scope: unknown;
  /** Defaults to the chain and token registry. */
  readonly assets?: AssetResolver;
  /**
   * A `Set<string>` of {@link finalityKey} values for transactions whose finality was verified elsewhere. Anything that
   * is not a Set is ignored (nothing is finalized). No current source record carries such a fact.
   */
  readonly verifiedFinalTx?: unknown;
}

export interface MapContext {
  readonly scope: NormalizedScope;
  readonly chains: ReadonlySet<number>;
  readonly assets: AssetResolver;
  readonly verifiedFinalTx: ReadonlySet<string>;
}

const MAX_FINAL_KEYS = 200_000;

/**
 * Own copy of the verified-finality keys, read with the intrinsic Set iterator: a subclass's `has`, a Proxy or a later
 * mutation by the caller cannot change what is finalized. Strings only. Anything unreadable finalizes nothing.
 */
function copyFinalSet(value: unknown): ReadonlySet<string> {
  const out = new Set<string>();
  if (!(value instanceof Set)) return out;
  try {
    for (const item of Set.prototype.values.call(value) as Iterable<unknown>) {
      if (out.size >= MAX_FINAL_KEYS) break;
      if (typeof item === 'string') out.add(item);
    }
  } catch {
    return new Set<string>();
  }
  return out;
}

export function createMapContext(options: MapContextOptions): { readonly ok: true; readonly ctx: MapContext } | { readonly ok: false; readonly reason: ScopeFailure } {
  const parsed = parseScope(options.scope);
  if (!parsed.ok) return { ok: false, reason: parsed.reason };
  return {
    ok: true,
    ctx: {
      scope: parsed.scope,
      chains: new Set(parsed.scope.chainIds),
      assets: options.assets ?? registryAssetResolver,
      verifiedFinalTx: copyFinalSet(options.verifiedFinalTx),
    },
  };
}

/** Key of the verified-finality input set: chain id and lowercase transaction hash. */
export function finalityKey(chainId: number, txRef: string): string {
  return `${String(chainId)}:${txRef.toLowerCase()}`;
}

export type MapFailureReason = 'not-an-object' | 'unreadable' | 'invalid-field' | 'out-of-scope';
export type MapResult =
  | { readonly ok: true; readonly row: ActivityRow }
  | { readonly ok: false; readonly reason: MapFailureReason; readonly field?: string; readonly id?: string };

function failure(reason: MapFailureReason, field?: string, id?: string): MapResult {
  return { ok: false, reason, ...(field === undefined ? {} : { field }), ...(id === undefined ? {} : { id }) };
}

type Fields = Readonly<Record<string, unknown>>;
type Check = (value: unknown, fields: Fields) => boolean;

/**
 * Own properties of a plain object only; a prototype-supplied field is not a field. Like the source validators, an
 * object with another prototype (a class instance, a Proxy-wrapped exotic) is not a record, and an unknown key marks the
 * record unsupported (reported as a fixed field literal, never as input text).
 */
function readFields(value: unknown, names: readonly string[]): { readonly fields: Fields; readonly unsupported: boolean } | { readonly reason: 'not-an-object' | 'unreadable' } {
  try {
    if (typeof value !== 'object' || value === null || Array.isArray(value)) return { reason: 'not-an-object' };
    const proto: unknown = Object.getPrototypeOf(value);
    if (proto !== Object.prototype && proto !== null) return { reason: 'not-an-object' };
    const known = new Set(names);
    const unsupported = Object.keys(value).some((key) => !known.has(key));
    const out: Record<string, unknown> = {};
    for (const name of names) out[name] = Object.hasOwn(value, name) ? (value as Record<string, unknown>)[name] : undefined;
    return { fields: out, unsupported };
  } catch {
    return { reason: 'unreadable' };
  }
}

const matches = (re: RegExp): Check => (v) => typeof v === 'string' && v.length <= 200 && re.test(v);
const optional = (check: Check): Check => (v, f) => v === undefined || check(v, f);
const chain: Check = (v) => typeof v === 'number' && Number.isSafeInteger(v) && v > 0;
const millis: Check = (v) => typeof v === 'number' && Number.isSafeInteger(v) && v > 0 && v <= MAX_MS;
const validId: Check = (v) => typeof v === 'string' && v.length > 0 && v.length <= MAX_ID_LENGTH;
const oneOf = (set: ReadonlySet<unknown>): Check => (v) => set.has(v);
const evidence: Check = (v) => statusFromEvidence(v) !== undefined;
const amount: Check = (v) => typeof v === 'string' && v.length <= 78 && AMOUNT.test(v) && BigInt(v) <= MAX_UINT256;

/** Validation order is the order a rejection is reported in. */
const RECORD_CHECKS: readonly (readonly [string, Check])[] = [
  ['version', (v) => v === 1],
  ['id', validId],
  ['sellerKeyId', matches(KEY32)],
  ['chainId', chain],
  ['transactionHash', matches(HASH32)],
  ['blockNumber', (v) => typeof v === 'string' && DIGITS.test(v)],
  ['blockHash', matches(HASH32)],
  ['blockTimestamp', optional((v) => typeof v === 'string' && DIGITS.test(v))],
  ['logIndex', (v) => typeof v === 'number' && Number.isSafeInteger(v) && v >= 0],
  ['stealthAddress', matches(HASH20)],
  ['asset', (v) => v === 'native' || matches(HASH20)(v, {})],
  ['amountMinorUnits', amount],
  ['viewTagMatched', (v) => typeof v === 'boolean'],
  ['invoiceDigest', optional(matches(HASH32))],
  ['recordedAt', millis],
  ['evidenceStatus', evidence],
  // Same coupling as the source: a verified record came from a verified scan, a pending one from a candidate.
  ['evidenceSource', (v, f) => oneOf(EVIDENCE_SOURCES)(v, f) && (f['evidenceStatus'] !== 'verified-at-scan' || v === 'verified-router-scan') &&
    (f['evidenceStatus'] !== 'pending-at-scan' || v === 'router-scan-candidate')],
  ['lateAcceptedAt', (v, f) => v === undefined || (f['invoiceDigest'] !== undefined && f['blockTimestamp'] !== undefined &&
    f['evidenceSource'] === 'verified-router-scan' && millis(v, f))],
  ['provenance', optional(oneOf(PROVENANCE))],
  // Last: the identity is recomputed from the evidence fields, which are all valid by now.
  ['id', (v, f) => v === `${f['sellerKeyId'] as string}:${String(f['chainId'])}:${f['transactionHash'] as string}:${f['stealthAddress'] as string}:${f['blockHash'] as string}:${String(f['logIndex'])}`],
];
const RECORD_FIELDS = [...new Set(RECORD_CHECKS.map(([name]) => name))];

const ATTEMPT_CHECKS: readonly (readonly [string, Check])[] = [
  ['id', (v) => typeof v === 'string' && ATTEMPT_ID.test(v)],
  ['key', matches(HASH32)],
  ['chainId', chain],
  ['account', matches(HASH20)],
  ['kind', oneOf(ATTEMPT_KINDS)],
  ['createdAt', millis],
  ['status', (v) => v === 'unknown' || v === 'submitted'],
  // Same coupling as the journal: a submitted attempt has a hash, an unknown one never does.
  ['hash', (v, f) => (f['status'] === 'submitted' ? matches(HASH32)(v, f) : v === undefined)],
  ['txDigest', optional(matches(HASH32))],
  // A nonce is only ever observed for a returned hash.
  ['nonce', (v, f) => v === undefined || (f['status'] === 'submitted' && typeof v === 'number' && Number.isSafeInteger(v) && v >= 0)],
  ['replacements', (v, f) => v === undefined || (f['nonce'] !== undefined && validReplacements(v, f['hash']))],
];
const ATTEMPT_FIELDS = ATTEMPT_CHECKS.map(([name]) => name);

function validReplacements(value: unknown, hash: unknown): boolean {
  if (!Array.isArray(value) || value.length === 0 || value.length > MAX_REPLACEMENTS) return false;
  const seen = new Set<string>();
  for (const item of value as unknown[]) {
    if (!matches(HASH32)(item, {})) return false;
    if (item === hash || seen.has(item as string)) return false;
    seen.add(item as string);
  }
  return true;
}

function firstInvalid(checks: readonly (readonly [string, Check])[], fields: Fields): string | undefined {
  return checks.find(([name, check]) => !check(fields[name], fields))?.[0];
}

function amountFor(ctx: MapContext, chainId: number, assetKey: string, minorUnits: bigint): ActivityAmount {
  try {
    const info = ctx.assets(chainId, assetKey) as { readonly symbol?: unknown; readonly decimals?: unknown } | undefined;
    const exact = typeof info === 'object' && info !== null ? buildExactAmount(minorUnits, info.decimals, info.symbol) : undefined;
    if (exact !== undefined) return { kind: 'exact', ...exact };
  } catch {
    // A resolver that throws knows nothing: the amount stays in raw base units.
  }
  return unknownAssetAmount(minorUnits);
}

/**
 * Block time when the source has one that fits a Date; the local record time (labelled as such) only when the source
 * has no block time at all (legacy records). A block time the source recorded but a Date cannot hold is `unknown`:
 * showing the device clock in its place would present a different fact as the chain's.
 */
function incomingTime(f: Fields): ActivityTime {
  const seconds = f['blockTimestamp'];
  if (seconds === undefined) return { kind: 'recorded', ms: f['recordedAt'] as number };
  return typeof seconds === 'string' && BigInt(seconds) <= MAX_BLOCK_SECONDS ? { kind: 'block', seconds: Number(seconds) } : { kind: 'unknown' };
}

/**
 * One incoming row from a `ReconciliationRecord` (a vault record's optional `provenance` is passed through). Never
 * throws; never alters `record`.
 */
export function rowFromReconciliationRecord(record: unknown, ctx: MapContext): MapResult {
  const read = readFields(record, RECORD_FIELDS);
  if (!('fields' in read)) return failure(read.reason);
  const f = read.fields;
  const id = validId(f['id'], f) ? (f['id'] as string) : undefined;
  if (read.unsupported) return failure('invalid-field', 'unsupported-fields', id);
  const bad = firstInvalid(RECORD_CHECKS, f);
  if (bad !== undefined) return failure('invalid-field', bad, id);
  const chainId = f['chainId'] as number;
  if (f['sellerKeyId'] !== ctx.scope.sellerKeyId || !ctx.chains.has(chainId)) return failure('out-of-scope', undefined, id);

  const evidenceStatus = f['evidenceStatus'] as EvidenceStatus;
  const provenance = f['provenance'] as 'live-scan' | 'imported-history' | undefined;
  const txRef = f['transactionHash'] as string;
  const assetKey = f['asset'] as string;
  const eligible = ctx.verifiedFinalTx.has(finalityKey(chainId, txRef)) && evidenceStatus === 'verified-at-scan' && f['evidenceSource'] === 'verified-router-scan' && provenance !== 'imported-history';
  const status = promoteFinalized(EVIDENCE_STATUS_TO_ACTIVITY[evidenceStatus], eligible);
  const statusSource: ActivityStatusSource = { kind: 'reconciliation-evidence', evidenceStatus, provenance, finalityAsserted: status === 'finalized' };
  const invoice = f['invoiceDigest'];
  return {
    ok: true,
    row: {
      id: `in:${id as string}`, sourceId: id as string, direction: 'incoming', kind: 'payment', chainId, assetKey,
      amount: amountFor(ctx, chainId, assetKey, BigInt(f['amountMinorUnits'] as string)),
      fee: { kind: 'not-applicable' }, status, statusSource, time: incomingTime(f), txRef,
      invoiceRef: invoice === undefined ? undefined : (invoice as string),
      ordinal: f['logIndex'] as number, privacyMode: 'stealth', verification: evidenceStatus, provenance, scopeKey: ctx.scope.key,
    },
  };
}

/**
 * One outgoing row from a journal `WalletAttempt` and, optionally, what the RPC said about it (`AttemptResolution`).
 * The amount is `unknown` and the fee `not-recorded` because the journal stores neither. Never throws; never alters
 * its inputs.
 */
export function rowFromWalletAttempt(attempt: unknown, resolution: unknown, ctx: MapContext): MapResult {
  const read = readFields(attempt, ATTEMPT_FIELDS);
  if (!('fields' in read)) return failure(read.reason);
  const f = read.fields;
  const id = typeof f['id'] === 'string' && ATTEMPT_ID.test(f['id']) ? f['id'] : undefined;
  if (read.unsupported) return failure('invalid-field', 'unsupported-fields', id);
  const bad = firstInvalid(ATTEMPT_CHECKS, f);
  if (bad !== undefined) return failure('invalid-field', bad, id);
  const chainId = f['chainId'] as number;
  if (f['account'] !== ctx.scope.account || !ctx.chains.has(chainId)) return failure('out-of-scope', undefined, id);

  const txRef = f['hash'] as string | undefined;
  const resolved = statusFromAttempt(txRef !== undefined, resolution);
  const eligible = txRef !== undefined && resolved.resolution === 'confirmed' && !resolved.reorged && ctx.verifiedFinalTx.has(finalityKey(chainId, txRef));
  const status = promoteFinalized(resolved.status, eligible);
  const nonce = f['nonce'] as number | undefined;
  return {
    ok: true,
    row: {
      id: `out:${id as string}`, sourceId: id as string, direction: 'outgoing', kind: f['kind'] as WalletAttempt['kind'], chainId,
      assetKey: undefined, amount: { kind: 'unknown' }, fee: { kind: 'not-recorded' }, status,
      statusSource: { kind: 'wallet-attempt', attemptStatus: f['status'] as 'unknown' | 'submitted', resolution: resolved.resolution, reorged: resolved.reorged, finalityAsserted: status === 'finalized' },
      time: { kind: 'recorded', ms: f['createdAt'] as number }, txRef, invoiceRef: undefined, ordinal: nonce,
      privacyMode: 'unknown', verification: 'none', provenance: undefined, scopeKey: ctx.scope.key,
    },
  };
}

export interface MapRejection {
  readonly reason: MapFailureReason;
  readonly field: string | undefined;
  readonly id: string | undefined;
}

/** Splits results into rows and rejections so a rejected source is counted and shown, never silently dropped. */
export function partitionMapResults(results: readonly MapResult[]): { readonly rows: readonly ActivityRow[]; readonly rejected: readonly MapRejection[] } {
  const rows: ActivityRow[] = [];
  const rejected: MapRejection[] = [];
  for (const result of results) {
    if (result.ok) rows.push(result.row);
    else rejected.push({ reason: result.reason, field: result.field, id: result.id });
  }
  return { rows, rejected };
}
