/**
 * Smart-contract wallet compatibility: account classification, capability
 * matrix, payment-path decisions, and pending proposal resolution lifecycle.
 * Pure; all chain data (eth_getCode result, wallet profile table) is injected.
 *
 * UNVERIFIED: no real Safe / 4337 / EIP-7702 wallet was exercised. Flags come
 * from an injected table that the host app must maintain and test on devices.
 */
import {
  err,
  hasUnsafeDisplayChars,
  isBytes32,
  isRecord,
  isSafeNonNegativeInt,
  isSafePositiveInt,
  ok,
  type Result,
} from './hex.js';

/** Maximum accepted eth_getCode hex string length (256 KiB bytecode, >10x EIP-170). */
export const MAX_BYTECODE_HEX_CHARS = 2 + 256 * 1024 * 2;
/** Maximum wallet profiles allowed in a single compatibility matrix. */
export const MAX_MATRIX_PROFILES = 256;

const ZERO_DELEGATION_BODY = 'ef0100' + '00'.repeat(20);
const RDNS_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*$/i;

/** Result of classifying `eth_getCode`. */
export type AccountKind = 'eoa' | 'contract' | 'delegated-eoa' | 'invalid';

/**
 * Classify the bytecode returned by eth_getCode.
 * "0x" and "0x0" are EOAs (SMART-4). EIP-7702 delegation designators
 * (0xef0100 + non-zero 20-byte address) are EOAs that can still ecrecover.
 * Zero-address delegation (`0xef0100` + 20 zero bytes) and oversized or
 * malformed inputs are "invalid" (never silently an EOA).
 */
export function classifyAccount(code: unknown): AccountKind {
  if (typeof code !== 'string' || code.length > MAX_BYTECODE_HEX_CHARS || !/^0x[0-9a-fA-F]*$/.test(code))
    return 'invalid';
  const body = code.slice(2).toLowerCase();
  if (body === '' || body === '0') return 'eoa';
  if (body.length % 2 !== 0) return 'invalid';
  if (body.length === 46 && body.startsWith('ef0100')) {
    return body === ZERO_DELEGATION_BODY ? 'invalid' : 'delegated-eoa';
  }
  return 'contract';
}

/** True only for a deployed contract account (not 7702-delegated, not invalid). */
export function isContractAccount(code: unknown): boolean {
  return classifyAccount(code) === 'contract';
}

/** Tri-state capability flag; "unknown" is treated as "no" for decisions. */
export type Tri = boolean | 'unknown';

/** One row of the injected compatibility matrix. */
export interface WalletProfile {
  /** Stable id, lowercase [a-z0-9._-]. */
  readonly id: string;
  /** EIP-6963 rdns, if known (matched exactly, case-insensitive). */
  readonly rdns?: string;
  readonly name: string;
  readonly kind: 'eoa' | 'hardware-eoa' | 'contract' | 'unknown';
  /** Signs via EIP-1271 isValidSignature. */
  readonly eip1271: Tri;
  /** ERC-4337 account (user operations). */
  readonly eip4337: Tri;
  /** EIP-5792 wallet_sendCalls batching. */
  readonly eip5792: Tri;
  /** eth_signTypedData_v4 supported. */
  readonly typedDataV4: Tri;
  /** Transactions may need other parties before they are mined. */
  readonly asyncConfirmation: Tri;
}

const PROFILE_KINDS = new Set(['eoa', 'hardware-eoa', 'contract', 'unknown']);
const TRI_KEYS = ['eip1271', 'eip4337', 'eip5792', 'typedDataV4', 'asyncConfirmation'] as const;

/** Validate an injected matrix (shape, bounds, display hygiene, duplicate ids / rdns). */
export function validateMatrix(input: unknown): Result<readonly WalletProfile[]> {
  if (!Array.isArray(input)) return err('matrix must be an array');
  if (input.length > MAX_MATRIX_PROFILES) return err('matrix exceeds maximum profile count');
  const ids = new Set<string>();
  const rdnss = new Set<string>();
  const out: WalletProfile[] = [];
  for (const row of input as unknown[]) {
    if (!isRecord(row)) return err('profile must be an object');
    const { id, rdns, name, kind } = row;
    if (typeof id !== 'string' || !/^[a-z0-9._-]{1,64}$/.test(id)) return err('bad profile id');
    if (ids.has(id)) return err(`duplicate id ${id}`);
    ids.add(id);
    if (
      typeof name !== 'string' ||
      name.length === 0 ||
      name.length > 80 ||
      name.trim().length === 0 ||
      hasUnsafeDisplayChars(name)
    )
      return err(`bad name for ${id}`);
    if (typeof kind !== 'string' || !PROFILE_KINDS.has(kind)) return err(`bad kind for ${id}`);
    let rd: string | undefined;
    if (rdns !== undefined) {
      if (typeof rdns !== 'string' || rdns.length < 3 || rdns.length > 128 || !RDNS_RE.test(rdns))
        return err(`bad rdns for ${id}`);
      rd = rdns.toLowerCase();
      if (rdnss.has(rd)) return err(`duplicate rdns ${rd}`);
      rdnss.add(rd);
    }
    const tri: Record<string, Tri> = {};
    for (const k of TRI_KEYS) {
      const t = row[k];
      if (t !== true && t !== false && t !== 'unknown') return err(`bad flag ${k} for ${id}`);
      tri[k] = t;
    }
    out.push(
      Object.freeze({
        id,
        ...(rd !== undefined ? { rdns: rd } : {}),
        name,
        kind: kind as WalletProfile['kind'],
        eip1271: tri['eip1271'] as Tri,
        eip4337: tri['eip4337'] as Tri,
        eip5792: tri['eip5792'] as Tri,
        typedDataV4: tri['typedDataV4'] as Tri,
        asyncConfirmation: tri['asyncConfirmation'] as Tri,
      }),
    );
  }
  return ok(Object.freeze(out));
}

/** Look up a profile by rdns (exact, case-insensitive). Never fuzzy-matches names. */
export function lookupProfile(
  matrix: readonly WalletProfile[],
  rdns: string | undefined,
): WalletProfile | undefined {
  if (!Array.isArray(matrix) || typeof rdns !== 'string' || rdns.length === 0 || rdns.length > 256)
    return undefined;
  const k = rdns.toLowerCase();
  const list: readonly WalletProfile[] = matrix;
  return list.find((p) => typeof p.rdns === 'string' && p.rdns.toLowerCase() === k);
}

/** Payment path. */
export type PayPath = 'permit' | 'approve' | 'direct';

/**
 * Decide the payment path (SMART-1). Contract wallets never get "permit":
 * ERC-2612 verification in this app is ecrecover based. Native-asset payments
 * need no allowance ("direct").
 */
export function choosePath(info: { isContract: boolean; tokenPermit: boolean; native?: boolean }): PayPath {
  if (info.native === true) return 'direct';
  if (info.isContract) return 'approve';
  return info.tokenPermit ? 'permit' : 'approve';
}

/** How long to wait for a receipt. */
export interface PollPolicy {
  /** null = never fail on timeout (SMART-2). */
  readonly timeoutMs: number | null;
  readonly intervalMs: number;
  readonly label: 'awaiting-signers' | 'confirming';
  /** The user may always stop waiting (does not cancel the on-chain tx). */
  readonly cancellable: true;
}

/** Poll policy. `eoaTimeoutMs` must be a positive safe integer. */
export function pollPolicy(isContract: boolean, eoaTimeoutMs = 180_000): PollPolicy {
  if (!Number.isSafeInteger(eoaTimeoutMs) || eoaTimeoutMs <= 0)
    throw new RangeError('eoaTimeoutMs must be a positive integer');
  return Object.freeze(
    isContract
      ? { timeoutMs: null, intervalMs: 15_000, label: 'awaiting-signers', cancellable: true }
      : { timeoutMs: eoaTimeoutMs, intervalMs: 3_000, label: 'confirming', cancellable: true },
  );
}

/** What a multisig / 4337 wallet handed back after "sending". */
export type PendingRefKind = 'txHash' | 'safeTxHash' | 'userOpHash';
export interface PendingRef {
  readonly kind: PendingRefKind;
  readonly hash: string;
}

/**
 * Validate a submission reference. Only a "txHash" can be fed to the existing
 * receipt/verifySubmission check; the other kinds identify an off-chain
 * proposal and must first be resolved to a tx hash (SMART-3: never treat them
 * as proof of payment).
 */
export function parsePendingRef(kind: unknown, hash: unknown): Result<PendingRef> {
  if (kind !== 'txHash' && kind !== 'safeTxHash' && kind !== 'userOpHash')
    return err('invalid pending reference kind');
  if (!isBytes32(hash)) return err('hash must be 32 bytes');
  return ok(Object.freeze({ kind, hash: hash.toLowerCase() }));
}

/** True when the reference can be verified directly on chain. */
export const isVerifiable = (ref: PendingRef): boolean => ref.kind === 'txHash';

/** Immutable lifecycle state tracking an on-chain txHash or off-chain proposal (SMART-2 / SMART-3). */
export interface PendingWaitSession {
  readonly initialRef: PendingRef;
  /** Present only once the submission is backed by a verified 32-byte on-chain txHash. */
  readonly verifiableTxHash: string | null;
  readonly policy: PollPolicy;
  readonly createdAtMs: number;
  readonly resolvedAtMs: number | null;
  readonly status: WaitState;
}

const TERMINAL_WAIT_STATES = new Set<WaitState>(['confirmed', 'reverted', 'stopped', 'dropped', 'timed-out']);
const ALL_WAIT_STATES = new Set<WaitState>([
  'waiting',
  'awaiting-signers',
  'confirmed',
  'reverted',
  'stopped',
  'dropped',
  'timed-out',
]);

function isValidPollPolicy(policy: unknown): policy is PollPolicy {
  if (!isRecord(policy)) return false;
  const { timeoutMs, intervalMs, label, cancellable } = policy;
  if (timeoutMs !== null && !isSafePositiveInt(timeoutMs)) return false;
  if (!isSafePositiveInt(intervalMs)) return false;
  if (label !== 'awaiting-signers' && label !== 'confirming') return false;
  return cancellable === true;
}

function isValidPendingWaitSession(session: unknown): session is PendingWaitSession {
  if (!isRecord(session)) return false;
  const initRef = session['initialRef'];
  if (!isRecord(initRef) || !parsePendingRef(initRef['kind'], initRef['hash']).ok) return false;
  if (!isValidPollPolicy(session['policy'])) return false;
  const createdAtMs = session['createdAtMs'];
  if (!isSafeNonNegativeInt(createdAtMs)) return false;
  const status = session['status'];
  if (typeof status !== 'string' || !ALL_WAIT_STATES.has(status as WaitState)) return false;
  const vtx = session['verifiableTxHash'];
  if (vtx !== null && !isBytes32(vtx)) return false;
  const resAt = session['resolvedAtMs'];
  if ((vtx === null) !== (resAt === null)) return false;
  if (resAt !== null && (!isSafeNonNegativeInt(resAt) || resAt < createdAtMs))
    return false;
  return true;
}

/**
 * Start a tracked wait session for a `txHash`, `safeTxHash`, or `userOpHash`.
 * Off-chain proposal references remain unverifiable until explicitly resolved
 * to a 32-byte `txHash` via {@link resolvePendingProposal}.
 */
export function createPendingWait(input: {
  kind: unknown;
  hash: unknown;
  policy: PollPolicy;
  createdAtMs: number;
}): Result<PendingWaitSession> {
  if (!isRecord(input)) return err('bad pending wait input');
  const parsed = parsePendingRef(input.kind, input.hash);
  if (!parsed.ok) return parsed;
  if (!isValidPollPolicy(input.policy)) return err('invalid poll policy');
  if (!isSafeNonNegativeInt(input.createdAtMs)) return err('bad clock');
  const verifiable = parsed.value.kind === 'txHash';
  return ok(
    Object.freeze({
      initialRef: parsed.value,
      verifiableTxHash: verifiable ? parsed.value.hash : null,
      policy: Object.freeze({ ...input.policy }),
      createdAtMs: input.createdAtMs,
      resolvedAtMs: verifiable ? input.createdAtMs : null,
      status: !verifiable && input.policy.label === 'awaiting-signers' ? 'awaiting-signers' : 'waiting',
    }),
  );
}

/**
 * Bind an off-chain Safe / ERC-4337 proposal to its resolved on-chain `txHash`.
 * Transitions `'awaiting-signers'` to `'waiting'` (now waiting for on-chain receipt).
 * Rejects malformed/terminal sessions, invalid hashes, rolled-back clocks, and hash
 * equivocation (attempting to re-bind to a different `txHash`).
 */
export function resolvePendingProposal(
  session: PendingWaitSession,
  txHash: unknown,
  nowMs: number,
): Result<PendingWaitSession> {
  if (!isValidPendingWaitSession(session)) return err('invalid pending wait session');
  if (TERMINAL_WAIT_STATES.has(session.status)) return err('pending wait session already terminal');
  if (!isBytes32(txHash)) return err('hash must be 32 bytes');
  if (!isSafeNonNegativeInt(nowMs) || nowMs < session.createdAtMs) return err('bad clock');
  const normalized = txHash.toLowerCase();
  if (session.verifiableTxHash !== null) {
    if (session.verifiableTxHash.toLowerCase() === normalized) return ok(session);
    return err('pending proposal already resolved to a different txHash');
  }
  return ok(
    Object.freeze({
      ...session,
      verifiableTxHash: normalized,
      resolvedAtMs: nowMs,
      status: 'waiting',
    }),
  );
}

/**
 * Advance a pending wait session with a new observation.
 * Terminal states are sticky. Enforces SMART-3: a receipt observation (`success`
 * or `reverted`) is refused while `verifiableTxHash` is null or timestamped before
 * `resolvedAtMs`.
 */
export function advancePendingWait(
  session: PendingWaitSession,
  obs: WaitObservation,
  nowMs: number,
): Result<PendingWaitSession> {
  if (!isValidPendingWaitSession(session)) return err('invalid pending wait session');
  if (TERMINAL_WAIT_STATES.has(session.status)) return ok(session);
  if (
    !isRecord(obs) ||
    (obs.receipt !== 'none' && obs.receipt !== 'success' && obs.receipt !== 'reverted')
  ) {
    return err('invalid wait observation');
  }
  const clockValid = isSafeNonNegativeInt(nowMs) && nowMs >= session.createdAtMs;
  if (obs.receipt !== 'none') {
    if (session.verifiableTxHash === null) {
      return err('cannot finalize unresolved proposal without a verified txHash');
    }
    if (!clockValid || (session.resolvedAtMs !== null && nowMs < session.resolvedAtMs)) {
      return err('bad clock');
    }
  } else if (!clockValid && session.policy.timeoutMs === null && obs.dropped !== true && obs.userStopped !== true) {
    return err('bad clock');
  }
  const elapsedMs = clockValid ? nowMs - session.createdAtMs : NaN;
  const rawStatus = evaluateWait(session.policy, elapsedMs, obs);
  const status: WaitState =
    rawStatus === 'awaiting-signers' && session.verifiableTxHash !== null ? 'waiting' : rawStatus;
  return ok(Object.freeze({ ...session, status }));
}

/** Observation fed to {@link evaluateWait}. */
export interface WaitObservation {
  readonly receipt: 'none' | 'success' | 'reverted';
  /** User pressed "stop waiting". */
  readonly userStopped?: boolean;
  /** Wallet reported the proposal rejected / replaced. */
  readonly dropped?: boolean;
}
export type WaitState =
  'waiting' | 'awaiting-signers' | 'confirmed' | 'reverted' | 'stopped' | 'dropped' | 'timed-out';

/**
 * Pure wait-state transition for a pending payment.
 * Fails closed to `'timed-out'` when a finite timeout policy sees a corrupted,
 * negative, or non-finite elapsed duration.
 */
export function evaluateWait(policy: PollPolicy, elapsedMs: number, obs: WaitObservation): WaitState {
  if (obs.receipt === 'success') return 'confirmed';
  if (obs.receipt === 'reverted') return 'reverted';
  if (obs.dropped === true) return 'dropped';
  if (obs.userStopped === true) return 'stopped';
  if (policy.timeoutMs !== null) {
    if (typeof elapsedMs !== 'number' || !Number.isFinite(elapsedMs) || elapsedMs < 0 || elapsedMs >= policy.timeoutMs) {
      return 'timed-out';
    }
  }
  return policy.label === 'awaiting-signers' ? 'awaiting-signers' : 'waiting';
}

export type CompatWarning =
  | 'invalid-code'
  | 'profile-kind-mismatch'
  | 'unknown-wallet'
  | 'delegated-account'
  | 'no-typed-data'
  | 'two-transactions';

/** Full assessment shown before paying. */
export interface CompatReport {
  readonly accountKind: AccountKind;
  readonly path: PayPath;
  readonly poll: PollPolicy;
  readonly profile: WalletProfile | undefined;
  /** Wallet may offer one batched approve+pay (EIP-5792). Informational; UNVERIFIED. */
  readonly canBatch: boolean;
  readonly warnings: readonly CompatWarning[];
}

/**
 * Combine on-chain code (authoritative) with an injected profile (advisory).
 * Chain data wins on conflict; invalid code and counterfactual smart-contract
 * wallet profiles fall back to the safe "approve" path and unbounded polling.
 */
export function assessAccount(input: {
  code: unknown;
  rdns?: string;
  matrix: readonly WalletProfile[];
  token: { permit: boolean; native?: boolean };
}): CompatReport {
  const kind = classifyAccount(input.code);
  const profile = lookupProfile(input.matrix, input.rdns);
  const warnings: CompatWarning[] = [];
  const isContractCode = kind === 'contract' || kind === 'invalid';
  const isCounterfactualContract = profile?.kind === 'contract' || profile?.eip4337 === true;
  const treatAsContractForPath = isContractCode || isCounterfactualContract;
  const treatAsAsyncPoll = isContractCode || isCounterfactualContract || profile?.asyncConfirmation === true;

  if (kind === 'invalid') warnings.push('invalid-code');
  if (kind === 'delegated-eoa') warnings.push('delegated-account');
  if (profile === undefined) warnings.push('unknown-wallet');
  else {
    if (
      (profile.kind === 'contract') !== (kind === 'contract') &&
      kind !== 'invalid' &&
      profile.kind !== 'unknown'
    )
      warnings.push('profile-kind-mismatch');
    if (
      profile.typedDataV4 !== true &&
      input.token.permit &&
      input.token.native !== true &&
      !treatAsContractForPath
    )
      warnings.push('no-typed-data');
  }
  const permitOk = input.token.permit && (profile === undefined || profile.typedDataV4 === true);
  const path = choosePath({
    isContract: treatAsContractForPath,
    tokenPermit: permitOk,
    ...(input.token.native !== undefined ? { native: input.token.native } : {}),
  });
  if (path === 'approve') warnings.push('two-transactions');
  return Object.freeze({
    accountKind: kind,
    path,
    poll: pollPolicy(treatAsAsyncPoll),
    profile,
    canBatch: path === 'approve' && profile?.eip5792 === true,
    warnings: Object.freeze(warnings),
  });
}
