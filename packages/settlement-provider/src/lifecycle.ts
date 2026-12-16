import { fail } from './errors.js';
import { UINT256_MAX, assertChainAllowed, canonicalAddress } from './network.js';

/** Value-moving operations. Their transaction models differ per provider; see README "Provider models". */
export const OPERATIONS = Object.freeze(['deposit', 'private-transfer', 'withdrawal', 'exit-to-origin'] as const);
export type Operation = (typeof OPERATIONS)[number];
/** Who signs and pays for the outer chain transaction. */
export const SUBMISSION_MODES = Object.freeze(['self-submission', 'relayed-submission'] as const);
export type SubmissionMode = (typeof SUBMISSION_MODES)[number];

export const SETTLEMENT_STATES = Object.freeze([
  'draft', 'quoted', 'authorized', 'proving', 'proved', 'submitted', 'included', 'confirmed', 'failed', 'expired', 'abandoned',
] as const);
export type SettlementState = (typeof SETTLEMENT_STATES)[number];
export const TERMINAL_STATES: readonly SettlementState[] = Object.freeze(['confirmed', 'failed', 'expired', 'abandoned']);

/**
 * Legal transitions. Write-ahead rule: `submitted` MUST be persisted before any signed transaction or proof leaves
 * the device, so `authorized`/`proving`/`proved` mean nothing was sent. After `submitted` the state only changes on
 * chain evidence (`reconciled: true`), and it can never become `expired` or `abandoned`.
 */
const f = (...s: SettlementState[]): readonly SettlementState[] => Object.freeze(s);
export const TRANSITIONS: Readonly<Record<SettlementState, readonly SettlementState[]>> = Object.freeze({
  draft: f('quoted', 'abandoned'),
  quoted: f('authorized', 'expired', 'abandoned'),
  authorized: f('proving', 'submitted', 'failed', 'expired', 'abandoned'),
  proving: f('proved', 'failed', 'abandoned'),
  proved: f('submitted', 'expired', 'abandoned'),
  submitted: f('included', 'failed'),
  included: f('confirmed', 'submitted', 'failed'),
  confirmed: f(),
  failed: f(),
  expired: f(),
  abandoned: f(),
});
const ON_CHAIN_PENDING: readonly SettlementState[] = ['submitted', 'included'];

export interface SettlementIntent {
  readonly version: 1;
  /** 128-bit random id, 32 lowercase hex characters. */
  readonly id: string;
  readonly providerId: string;
  readonly operation: Operation;
  readonly submission: SubmissionMode;
  readonly chainId: number;
  /** Lowercase 0x address or `'native'`. */
  readonly asset: string;
  /** Gross base units leaving the sender. */
  readonly amount: bigint;
  /** Provider-format recipient reference (0x or 0zk address), `[A-Za-z0-9:._-]{1,256}`. */
  readonly recipient: string;
  readonly createdAt: number;
  readonly expiresAt: number;
}

export interface LifecycleRecord {
  readonly intentDigest: string;
  readonly state: SettlementState;
  /** True once the intent reached `submitted`; never reset. */
  readonly everSubmitted: boolean;
}

export type RandomFill = (bytes: Uint8Array) => Uint8Array;
const systemRandom: RandomFill = (b) => globalThis.crypto.getRandomValues(b);
const DIGEST = /^sha256:[0-9a-f]{64}$/;
const isTime = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v > 0;

/**
 * @param random Defaults to `crypto.getRandomValues`; tests inject a deterministic source.
 * @throws SettlementError RUNTIME_UNSUPPORTED when randomness is missing or obviously broken (short or all-zero).
 */
export function newIntentId(random: RandomFill = systemRandom): string {
  let bytes: Uint8Array;
  try {
    bytes = random(new Uint8Array(16));
  } catch {
    return fail('RUNTIME_UNSUPPORTED', 'secure randomness unavailable');
  }
  if (!(bytes instanceof Uint8Array) || bytes.length !== 16 || bytes.every((b) => b === 0)) fail('RUNTIME_UNSUPPORTED', 'secure randomness returned unusable output');
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
}

/** @throws SettlementError INVALID_INPUT, MAINNET_REFUSED, CHAIN_NOT_ALLOWED, ASSET_INVALID, AMOUNT_INVALID, AMOUNT_OUT_OF_BOUNDS. */
export function validateIntent(raw: unknown): SettlementIntent {
  if (typeof raw !== 'object' || raw === null) return fail('INVALID_INPUT', 'intent must be an object');
  const i = raw as Record<string, unknown>;
  if (i['version'] !== 1 || typeof i['id'] !== 'string' || !/^[0-9a-f]{32}$/.test(i['id'])) fail('INVALID_INPUT', 'intent version or id');
  if (typeof i['providerId'] !== 'string' || !/^[a-z0-9][a-z0-9-]{0,62}$/.test(i['providerId'])) fail('INVALID_INPUT', 'intent providerId');
  if (!OPERATIONS.includes(i['operation'] as Operation) || !SUBMISSION_MODES.includes(i['submission'] as SubmissionMode)) fail('INVALID_INPUT', 'intent operation or submission');
  const chainId = assertChainAllowed(i['chainId']);
  const asset = canonicalAddress(i['asset']);
  if (asset !== i['asset']) fail('INVALID_INPUT', 'intent asset must be canonical lowercase');
  const amount = i['amount'];
  if (typeof amount !== 'bigint') return fail('AMOUNT_INVALID', 'intent amount must be a bigint');
  if (amount <= 0n || amount > UINT256_MAX) fail('AMOUNT_OUT_OF_BOUNDS', 'intent amount out of range');
  if (typeof i['recipient'] !== 'string' || !/^[A-Za-z0-9:._-]{1,256}$/.test(i['recipient'])) fail('INVALID_INPUT', 'intent recipient');
  if (!isTime(i['createdAt']) || !isTime(i['expiresAt']) || i['expiresAt'] <= i['createdAt']) fail('INVALID_INPUT', 'intent times');
  return Object.freeze({
    version: 1, id: i['id'], providerId: i['providerId'], operation: i['operation'] as Operation, submission: i['submission'] as SubmissionMode,
    chainId, asset, amount, recipient: i['recipient'], createdAt: i['createdAt'], expiresAt: i['expiresAt'],
  });
}

/** New intent with a fresh random id. */
export function createIntent(fields: Omit<SettlementIntent, 'version' | 'id'>, random?: RandomFill): SettlementIntent {
  return validateIntent({ ...fields, version: 1, id: newIntentId(random) });
}

/**
 * Canonical encoding v1: UTF-8 of `JSON.stringify` of an array of strings in this fixed order:
 * `["ghostpay.settlement-intent/v1", id, providerId, operation, submission, chainId, asset, amount, recipient,
 * createdAt, expiresAt]`, numbers and bigints as base-10 integers. All fields are ASCII from restricted alphabets,
 * so no JSON escaping occurs and the encoding is unambiguous.
 */
export function encodeIntent(raw: SettlementIntent): Uint8Array {
  const i = validateIntent(raw);
  const fields = ['ghostpay.settlement-intent/v1', i.id, i.providerId, i.operation, i.submission, String(i.chainId), i.asset, i.amount.toString(), i.recipient, String(i.createdAt), String(i.expiresAt)];
  return new TextEncoder().encode(JSON.stringify(fields));
}

/** Structural subset of `SubtleCrypto` used here. */
export interface DigestPort {
  digest(algorithm: 'SHA-256', data: Uint8Array): Promise<ArrayBuffer>;
}

/**
 * @returns `sha256:` + 64 lowercase hex over {@link encodeIntent}.
 * @param subtle Defaults to `crypto.subtle`; `null` simulates a runtime without WebCrypto.
 * @throws SettlementError RUNTIME_UNSUPPORTED, plus {@link validateIntent} codes.
 */
export async function intentDigest(intent: SettlementIntent, subtle: DigestPort | null = (globalThis.crypto?.subtle as DigestPort | undefined) ?? null): Promise<string> {
  const bytes = encodeIntent(intent);
  if (subtle === null || typeof subtle.digest !== 'function') return fail('RUNTIME_UNSUPPORTED', 'crypto.subtle is unavailable');
  const out = new Uint8Array(await subtle.digest('SHA-256', bytes));
  return 'sha256:' + Array.from(out, (b) => b.toString(16).padStart(2, '0')).join('');
}

export const isTerminal = (s: SettlementState): boolean => TERMINAL_STATES.includes(s);

export function canTransition(from: SettlementState, to: SettlementState): boolean {
  return Object.hasOwn(TRANSITIONS, from) && TRANSITIONS[from].includes(to);
}

/** @throws SettlementError INVALID_INPUT for a malformed digest. */
export function startLifecycle(intentDigest: string): LifecycleRecord {
  if (typeof intentDigest !== 'string' || !DIGEST.test(intentDigest)) fail('INVALID_INPUT', 'intent digest must be sha256:<64 hex>');
  return Object.freeze({ intentDigest, state: 'draft', everSubmitted: false });
}

/**
 * @param opts.reconciled Caller read chain state for this intent (receipt, nullifier or commitment) and it supports `to`.
 * @throws SettlementError ILLEGAL_TRANSITION, RECONCILIATION_REQUIRED (leaving `submitted`/`included` without chain evidence).
 */
export function transition(r: LifecycleRecord, to: SettlementState, opts: { readonly reconciled?: boolean } = {}): LifecycleRecord {
  if (!canTransition(r.state, to)) fail('ILLEGAL_TRANSITION', `illegal transition ${String(r.state)} -> ${String(to)}`);
  if (ON_CHAIN_PENDING.includes(r.state) && opts.reconciled !== true) fail('RECONCILIATION_REQUIRED', `leaving ${r.state} needs chain reconciliation`);
  return Object.freeze({ intentDigest: r.intentDigest, state: to, everSubmitted: r.everSubmitted || to === 'submitted' });
}

export interface InterruptionClass {
  readonly action: 'discard' | 'resume-or-abandon' | 'reconcile-chain' | 'none';
  readonly mustReconcileBeforeRetry: boolean;
  readonly reason: string;
}

/** What to do with an intent found in `state` after a crash, reload or lost connection. Unknown states reconcile. */
export function classifyInterruption(state: SettlementState): InterruptionClass {
  if (state === 'draft' || state === 'quoted') return Object.freeze({ action: 'discard', mustReconcileBeforeRetry: false, reason: 'nothing was authorized' });
  if (state === 'authorized' || state === 'proving' || state === 'proved') {
    return Object.freeze({ action: 'resume-or-abandon', mustReconcileBeforeRetry: false, reason: 'write-ahead rule: nothing left the device' });
  }
  if (isTerminal(state)) return Object.freeze({ action: 'none', mustReconcileBeforeRetry: false, reason: 'terminal' });
  return Object.freeze({ action: 'reconcile-chain', mustReconcileBeforeRetry: true, reason: 'may be on chain: read chain state before any retry' });
}

/**
 * A retry is always a NEW intent (new id, new digest). Allowed only after `failed`, `expired` or `abandoned`.
 * @throws SettlementError RECONCILIATION_REQUIRED (submitted or included), ILLEGAL_TRANSITION (confirmed or in progress).
 */
export function assertRetryAllowed(r: LifecycleRecord): void {
  if (ON_CHAIN_PENDING.includes(r.state)) fail('RECONCILIATION_REQUIRED', 'reconcile chain state before retrying');
  if (r.state !== 'failed' && r.state !== 'expired' && r.state !== 'abandoned') fail('ILLEGAL_TRANSITION', `cannot retry from ${r.state}`);
}
