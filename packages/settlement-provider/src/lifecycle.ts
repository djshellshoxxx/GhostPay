import { fail } from './errors.js';
import { LOCAL_CHAIN_ID, UINT256_MAX, assertChainAllowed, canonicalAddress } from './network.js';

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
 * chain evidence (`reconciled: true`) and can never become `expired`. `submitted -> abandoned` additionally needs
 * {@link AbandonEvidence} (R1, W6-04). An intent abandoned AFTER submission (`everSubmitted`) is watched: chain evidence
 * can still move it to `included` (late inclusion) or `failed`; an intent abandoned before submission is final.
 * {@link transition} enforces these conditions; this table lists the edges only.
 */
const f = (...s: SettlementState[]): readonly SettlementState[] => Object.freeze(s);
export const TRANSITIONS: Readonly<Record<SettlementState, readonly SettlementState[]>> = Object.freeze({
  draft: f('quoted', 'abandoned'),
  quoted: f('authorized', 'expired', 'abandoned'),
  authorized: f('proving', 'submitted', 'failed', 'expired', 'abandoned'),
  proving: f('proved', 'failed', 'abandoned'),
  proved: f('submitted', 'expired', 'abandoned'),
  submitted: f('included', 'failed', 'abandoned'),
  included: f('confirmed', 'submitted', 'failed'),
  confirmed: f(),
  failed: f(),
  expired: f(),
  abandoned: f('included', 'failed'),
});
/** States in which nothing has left the device (write-ahead rule). */
export const PRE_SUBMISSION_STATES: readonly SettlementState[] = Object.freeze(['draft', 'quoted', 'authorized', 'proving', 'proved']);
/** States in which a transaction may be pending or on chain: reconcile before any retry or new spend. */
export const ON_CHAIN_PENDING_STATES: readonly SettlementState[] = Object.freeze(['submitted', 'included']);
/** Smallest finality depth this package accepts as abandonment evidence on a public testnet (the local chain may use 1). */
export const MIN_PUBLIC_TESTNET_CONFIRMATIONS = 12;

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
  // R2 (FV2-02, W6-12): every field is read once; only these locals are checked and stored.
  const { version, id, providerId, operation, submission, chainId: rawChain, asset: rawAsset, amount, recipient, createdAt, expiresAt } = raw as Record<string, unknown>;
  if (version !== 1 || typeof id !== 'string' || !/^[0-9a-f]{32}$/.test(id)) return fail('INVALID_INPUT', 'intent version or id');
  if (typeof providerId !== 'string' || !/^[a-z0-9][a-z0-9-]{0,62}$/.test(providerId)) return fail('INVALID_INPUT', 'intent providerId');
  if (!OPERATIONS.includes(operation as Operation) || !SUBMISSION_MODES.includes(submission as SubmissionMode)) fail('INVALID_INPUT', 'intent operation or submission');
  const chainId = assertChainAllowed(rawChain);
  const asset = canonicalAddress(rawAsset);
  if (asset !== rawAsset) fail('INVALID_INPUT', 'intent asset must be canonical lowercase');
  if (typeof amount !== 'bigint') return fail('AMOUNT_INVALID', 'intent amount must be a bigint');
  if (amount <= 0n || amount > UINT256_MAX) fail('AMOUNT_OUT_OF_BOUNDS', 'intent amount out of range');
  if (typeof recipient !== 'string' || !/^[A-Za-z0-9:._-]{1,256}$/.test(recipient)) return fail('INVALID_INPUT', 'intent recipient');
  if (!isTime(createdAt) || !isTime(expiresAt) || expiresAt <= createdAt) return fail('INVALID_INPUT', 'intent times');
  return Object.freeze({
    version: 1, id, providerId, operation: operation as Operation, submission: submission as SubmissionMode, chainId, asset, amount, recipient, createdAt, expiresAt,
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

const systemSubtle = (): DigestPort | null => (globalThis.crypto?.subtle as DigestPort | undefined) ?? null;
const hex = (b: Uint8Array): string => Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('');

/**
 * @returns `sha256:` + 64 lowercase hex of SHA-256 over `bytes` (WebCrypto).
 * @param subtle Defaults to `crypto.subtle`; `null` simulates a runtime without WebCrypto.
 * @throws SettlementError RUNTIME_UNSUPPORTED.
 */
export async function sha256Digest(bytes: Uint8Array, subtle: DigestPort | null = systemSubtle()): Promise<string> {
  if (subtle === null || typeof subtle !== 'object' || typeof subtle.digest !== 'function') return fail('RUNTIME_UNSUPPORTED', 'crypto.subtle is unavailable');
  const out = new Uint8Array(await subtle.digest('SHA-256', bytes));
  if (out.length !== 32) fail('RUNTIME_UNSUPPORTED', 'crypto.subtle returned a malformed digest');
  return 'sha256:' + hex(out);
}

/**
 * @returns `sha256:` + 64 lowercase hex over {@link encodeIntent}.
 * @param subtle Defaults to `crypto.subtle`; `null` simulates a runtime without WebCrypto.
 * @throws SettlementError RUNTIME_UNSUPPORTED, plus {@link validateIntent} codes.
 */
export async function intentDigest(intent: SettlementIntent, subtle: DigestPort | null = systemSubtle()): Promise<string> {
  return sha256Digest(encodeIntent(intent), subtle);
}

const TAG = /^[a-z0-9][a-z0-9.-]{0,63}\/v[1-9][0-9]{0,3}$/;

/**
 * Generic configuration digest: `sha256:` + hex of SHA-256 over UTF-8 `JSON.stringify([tag, ...fields])`. JSON encoding
 * of a string array is injective, so the digest is unambiguous. Use it for an {@link ActivationBinding} deployment digest
 * (for example tag `ghostpay.railgun-deployment/v1` over the pinned proxy, code hashes, artifacts and finality depth).
 * @param tag `name/vN`, `^[a-z0-9][a-z0-9.-]{0,63}/v[1-9][0-9]{0,3}$`.
 * @param fields At most 1024 strings of at most 4096 characters each.
 * @throws SettlementError INVALID_INPUT, RUNTIME_UNSUPPORTED.
 */
export async function digestFields(tag: string, fields: readonly string[], subtle: DigestPort | null = systemSubtle()): Promise<string> {
  if (typeof tag !== 'string' || !TAG.test(tag)) fail('INVALID_INPUT', 'digest tag must be name/vN');
  if (!Array.isArray(fields) || fields.length > 1024) return fail('INVALID_INPUT', 'digest fields must be an array of at most 1024 strings');
  const copy: string[] = [];
  for (let k = 0; k < fields.length; k++) {
    const v: unknown = Object.hasOwn(fields, k) ? fields[k] : undefined;
    if (typeof v !== 'string' || v.length > 4096) fail('INVALID_INPUT', 'digest fields must be strings of at most 4096 characters');
    copy.push(v);
  }
  return sha256Digest(new TextEncoder().encode(JSON.stringify([tag, ...copy])), subtle);
}

/**
 * Canonical payment-content encoding v2 (R1, W6-09; R2, REG-02): UTF-8 of `JSON.stringify` of
 * `["ghostpay.settlement-content/v2", providerId, operation, chainId, asset, amount, recipient]`. It leaves out the random
 * `id`, the times and (v2) the submission mode, so two intents for the same payment (double click, naive retry, retry
 * through a broadcaster) encode equally. `recipient` is encoded as given: an adapter whose address format has several
 * encodings of one recipient must pass a canonical one.
 * @throws SettlementError {@link validateIntent} codes.
 */
export function encodeIntentContent(raw: SettlementIntent): Uint8Array {
  const i = validateIntent(raw);
  return new TextEncoder().encode(JSON.stringify(['ghostpay.settlement-content/v2', i.providerId, i.operation, String(i.chainId), i.asset, i.amount.toString(), i.recipient]));
}

/** Structural subset of `SubtleCrypto` used for HMAC-SHA-256 (WebCrypto; no custom cryptography). */
export interface HmacPort {
  importKey(format: 'raw', keyData: Uint8Array, algorithm: { readonly name: 'HMAC'; readonly hash: 'SHA-256' }, extractable: false, usages: ['sign']): Promise<unknown>;
  sign(algorithm: 'HMAC', key: unknown, data: Uint8Array): Promise<ArrayBuffer>;
}

/**
 * Duplicate-guard key for `SettlementGuard.acquire({ contentKey })`: `hmac-sha256:` + 64 lowercase hex of
 * HMAC-SHA-256(`secret`, {@link encodeIntentContent}). Keyed, so the journal (which stores the key in clear) does not
 * hold a guessable fingerprint of amount and recipient.
 * @param secret 16..256 bytes known only to this wallet (for example derived from the vault key); never stored.
 * @param subtle Defaults to `crypto.subtle`; `null` simulates a runtime without WebCrypto.
 * @throws SettlementError INVALID_INPUT (secret), RUNTIME_UNSUPPORTED, plus {@link validateIntent} codes.
 */
export async function intentContentKey(intent: SettlementIntent, secret: Uint8Array, subtle: HmacPort | null = (globalThis.crypto?.subtle as unknown as HmacPort | undefined) ?? null): Promise<string> {
  const content = encodeIntentContent(intent);
  if (!(secret instanceof Uint8Array) || secret.length < 16 || secret.length > 256) fail('INVALID_INPUT', 'content-key secret must be 16..256 bytes');
  if (subtle === null || typeof subtle !== 'object' || typeof subtle.importKey !== 'function' || typeof subtle.sign !== 'function') return fail('RUNTIME_UNSUPPORTED', 'crypto.subtle HMAC is unavailable');
  const key = await subtle.importKey('raw', secret.slice(), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const mac = new Uint8Array(await subtle.sign('HMAC', key, content));
  if (mac.length !== 32) fail('RUNTIME_UNSUPPORTED', 'crypto.subtle returned a malformed HMAC');
  return 'hmac-sha256:' + hex(mac);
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
 * Record invariants (R1, W6-13). `everSubmitted` is true exactly when the intent reached `submitted`, so it is false in
 * every pre-submission state and in `expired`, and true in `submitted`, `included` and `confirmed`. `released` is set only
 * on a terminal state, and never on an intent abandoned after submission (it stays watched for late inclusion).
 * @returns A short public description of the first violation, or null when the record is consistent.
 */
export function lifecycleInvariantViolation(r: { readonly state: unknown; readonly everSubmitted: unknown; readonly released?: unknown }): string | null {
  if (typeof r !== 'object' || r === null) return 'record is not an object';
  const s = r.state as SettlementState;
  if (!SETTLEMENT_STATES.includes(s)) return 'unknown state';
  if (typeof r.everSubmitted !== 'boolean') return 'everSubmitted is not a boolean';
  if (r.everSubmitted && (PRE_SUBMISSION_STATES.includes(s) || s === 'expired')) return `state ${s} contradicts everSubmitted`;
  if (!r.everSubmitted && (ON_CHAIN_PENDING_STATES.includes(s) || s === 'confirmed')) return `state ${s} requires everSubmitted`;
  if (r.released !== undefined && typeof r.released !== 'boolean') return 'released is not a boolean';
  if (r.released === true && !isTerminal(s)) return `released in non-terminal state ${s}`;
  if (r.released === true && s === 'abandoned' && r.everSubmitted) return 'an intent abandoned after submission cannot be released';
  return null;
}

/**
 * Chain evidence that lets a `submitted` intent become `abandoned` (R1, W6-04): for example the user rejected the
 * wallet prompt, the tab closed before signing, or a broadcaster refused. Nothing for this intent was found at least
 * `minConfirmations` blocks after it was recorded as submitted. This does NOT prove the transaction can never land: a
 * signed copy held by a wallet or broadcaster has no deadline. An intent abandoned after submission therefore stays
 * watched ({@link classifyRecord}); chain evidence moves it to `included` if it lands later, or to `failed`.
 */
export interface AbandonEvidence {
  readonly chainId: number;
  /** Operation of the intent: deposits have no nullifiers. */
  readonly operation: Operation;
  /** Chain head when `submitted` was recorded (or an earlier block). */
  readonly submittedAtBlock: number;
  /** Chain head at which the absence was read; at least `minConfirmations` blocks after `submittedAtBlock`. */
  readonly checkedAtBlock: number;
  /** The deployment's pinned finality depth, 1..10000; at least {@link MIN_PUBLIC_TESTNET_CONFIRMATIONS} off the local chain. */
  readonly minConfirmations: number;
  /**
   * Literal false: no receipt was found for any transaction recorded for this intent. Deposits: a final reverted one, which
   * moved nothing, does not count when `searchIncomplete` is set (a second copy could not be ruled out).
   */
  readonly receiptFound: false;
  /** Spends: literal true, every recorded nullifier was unspent at `checkedAtBlock`. Deposits: null. */
  readonly nullifiersUnspent: true | null;
  /** Literal true: the user was told a signed copy may still land later and chose to stop waiting. */
  readonly userAcknowledged: true;
  /**
   * R2 (REG-08): deposits only. Present (literal true) when the adapter could not search the whole range from submission
   * to `checkedAtBlock` for this deposit (log window, too many logs). Absence is then NOT shown: `userAcknowledged` also
   * covers that the deposit may already be on chain and that paying again can pay twice.
   */
  readonly searchIncomplete?: true;
  /**
   * AB2-NEW-07: deposits only. Present (literal true) when the adapter found a deposit with the same note, token and amount
   * on chain, in a transaction it cannot bind to this intent (a wallet that wraps calls, or a transaction the chain reader
   * does not return). This deposit has then most likely landed; `userAcknowledged` also covers that.
   */
  readonly matchingDeposit?: true;
}

/**
 * R1-INT (W6-04 follow-up): the intent's own spend transaction (bound by the adapter to this intent: target contract,
 * recorded calldata digest and, for self-submission, sender) was included and REVERTED at least `minConfirmations`
 * deep, and every recorded nullifier is still unspent at `checkedAtBlock`. The proof stays valid and its calldata is
 * public on chain: anyone can send it again while the nullifiers are unspent. The intent therefore stays watched like
 * any intent abandoned after submission, and the adapter MUST refuse every retry of the same payment that could be
 * included together with it (a retry has to spend at least one of the same notes, so at most one of the two can ever
 * be included). Spends only: a reverted deposit cannot be replayed from the user's funds and is reconciled to `failed`.
 */
export interface RevertedReplayableAbandonEvidence {
  readonly chainId: number;
  /** A spend (`private-transfer`, `withdrawal`, `exit-to-origin`); a deposit is refused. */
  readonly operation: Operation;
  readonly submittedAtBlock: number;
  /** At least `minConfirmations` blocks after `submittedAtBlock`, and the reverted receipt at least `minConfirmations` deep. */
  readonly checkedAtBlock: number;
  readonly minConfirmations: number;
  /** Literal 'reverted-bound': the bound receipt of this intent's transaction reverted. */
  readonly receiptFound: 'reverted-bound';
  /** Block of that receipt: `checkedAtBlock - revertedAtBlock + 1 >= minConfirmations`. */
  readonly revertedAtBlock: number;
  /** Literal true: every recorded nullifier was unspent at `checkedAtBlock`. */
  readonly nullifiersUnspent: true;
  /** Literal true: the user was told the old proof can still be sent by anyone and chose to stop waiting. */
  readonly userAcknowledged: true;
}

/**
 * AB2-R3-02: a transaction at least `minConfirmations` deep spent every note of this spend, and the adapter cannot tell
 * whether it was this payment or another one (its own record of the payment was lost). The proof can never be included
 * again, so there is nothing left to wait for, but THE PAYMENT MAY ALREADY HAVE BEEN MADE. The intent stays watched, and
 * the adapter MUST ask again before it pays the same content a second time. Spends only.
 */
export interface PossiblyPaidAbandonEvidence {
  readonly chainId: number;
  /** A spend; a deposit is refused. */
  readonly operation: Operation;
  readonly submittedAtBlock: number;
  readonly checkedAtBlock: number;
  readonly minConfirmations: number;
  /** Literal: a receipt was found that spent the notes, and it can be neither bound to this intent nor told apart from it. */
  readonly receiptFound: 'spender-unattributed';
  /** Block of that receipt: `checkedAtBlock - spentAtBlock + 1 >= minConfirmations`. */
  readonly spentAtBlock: number;
  /** Literal false: the notes are spent. */
  readonly nullifiersUnspent: false;
  /** Literal true: the payment may already have been made. */
  readonly possiblyPaid: true;
  /** Literal true: the user was told exactly that and chose to stop waiting. */
  readonly userAcknowledged: true;
}

/**
 * Evidence accepted for `submitted -> abandoned`: no receipt at depth ({@link AbandonEvidence}, R1 W6-04), (R1-INT) a
 * bound reverted spend whose nullifiers are unspent ({@link RevertedReplayableAbandonEvidence}), or (AB2-R3-02) notes spent
 * at depth by a transaction that cannot be attributed ({@link PossiblyPaidAbandonEvidence}).
 */
export type SubmittedAbandonEvidence = AbandonEvidence | RevertedReplayableAbandonEvidence | PossiblyPaidAbandonEvidence;

const isBlockNo = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v >= 0;

/**
 * @returns A frozen copy of sufficient {@link SubmittedAbandonEvidence} (R1-INT: the return type widened from
 *   {@link AbandonEvidence} by the reverted-replayable variant; `receiptFound` tells them apart).
 * @throws SettlementError RECONCILIATION_REQUIRED (missing or insufficient evidence), CONSENT_REQUIRED (not acknowledged),
 *   INVALID_INPUT (malformed fields), MAINNET_REFUSED, CHAIN_NOT_ALLOWED.
 */
export function validateAbandonEvidence(raw: unknown): SubmittedAbandonEvidence {
  if (typeof raw !== 'object' || raw === null) return fail('RECONCILIATION_REQUIRED', 'abandoning a submitted intent needs chain evidence');
  const e = raw as Record<string, unknown>;
  const { chainId: rawChain, operation, submittedAtBlock, checkedAtBlock, minConfirmations, receiptFound, nullifiersUnspent, userAcknowledged, revertedAtBlock, searchIncomplete, matchingDeposit, spentAtBlock, possiblyPaid } = e;
  const chainId = assertChainAllowed(rawChain);
  if (!OPERATIONS.includes(operation as Operation)) fail('INVALID_INPUT', 'abandon evidence operation');
  if (!isBlockNo(submittedAtBlock) || !isBlockNo(checkedAtBlock) || typeof minConfirmations !== 'number' || !Number.isSafeInteger(minConfirmations) ||
    minConfirmations < 1 || minConfirmations > 10_000) {
    return fail('INVALID_INPUT', 'abandon evidence blocks or confirmation depth');
  }
  const reverted = receiptFound === 'reverted-bound';
  const spent = receiptFound === 'spender-unattributed';
  if (receiptFound !== false && !reverted && !spent) fail('RECONCILIATION_REQUIRED', 'a receipt was found: reconcile it instead of abandoning');
  for (const f of [searchIncomplete, matchingDeposit]) if (f !== undefined && (f !== true || operation !== 'deposit' || reverted || spent)) fail('INVALID_INPUT', 'abandon evidence search status');
  if (reverted ? !isBlockNo(revertedAtBlock) : revertedAtBlock !== undefined) fail('INVALID_INPUT', 'abandon evidence reverted block');
  if (spent ? !isBlockNo(spentAtBlock) : spentAtBlock !== undefined || possiblyPaid !== undefined) fail('INVALID_INPUT', 'abandon evidence spending block');
  if (chainId !== LOCAL_CHAIN_ID && minConfirmations < MIN_PUBLIC_TESTNET_CONFIRMATIONS) fail('RECONCILIATION_REQUIRED', 'abandon evidence finality depth is below the public-testnet floor');
  // Blocks since the submission prove an absence. A transaction that spent the notes has a depth of its own (AB2-R3-02).
  if (!spent && checkedAtBlock - submittedAtBlock < minConfirmations) fail('RECONCILIATION_REQUIRED', 'abandon evidence is not final yet: wait for more blocks');
  if (reverted && operation === 'deposit') fail('RECONCILIATION_REQUIRED', 'a reverted deposit is final: reconcile it to failed instead of abandoning');
  if (reverted && ((revertedAtBlock as number) > checkedAtBlock || checkedAtBlock - (revertedAtBlock as number) + 1 < minConfirmations)) {
    fail('RECONCILIATION_REQUIRED', 'the reverted receipt is not final yet: wait for more blocks');
  }
  if (spent) {
    if (operation === 'deposit' || nullifiersUnspent !== false) fail('RECONCILIATION_REQUIRED', 'only a spend whose notes are spent has a spender');
    if ((spentAtBlock as number) > checkedAtBlock || checkedAtBlock - (spentAtBlock as number) + 1 < minConfirmations) fail('RECONCILIATION_REQUIRED', 'the spending transaction is not final yet: wait for more blocks');
    if (possiblyPaid !== true || userAcknowledged !== true) fail('CONSENT_REQUIRED', 'the user must acknowledge that the payment may already have been made');
    return Object.freeze({
      chainId, operation: operation as Operation, submittedAtBlock, checkedAtBlock, minConfirmations, receiptFound: 'spender-unattributed', spentAtBlock: spentAtBlock as number,
      nullifiersUnspent: false, possiblyPaid: true, userAcknowledged: true,
    });
  }
  if (operation === 'deposit' ? nullifiersUnspent !== null : nullifiersUnspent !== true) fail('RECONCILIATION_REQUIRED', 'abandon evidence needs every nullifier unspent (spends) or none (deposits)');
  if (userAcknowledged !== true) fail('CONSENT_REQUIRED', 'the user must acknowledge that a signed transaction may still land');
  const common = { chainId, operation: operation as Operation, submittedAtBlock, checkedAtBlock, minConfirmations };
  if (reverted) return Object.freeze({ ...common, receiptFound: 'reverted-bound', revertedAtBlock: revertedAtBlock as number, nullifiersUnspent: true, userAcknowledged: true });
  return Object.freeze({ ...common, receiptFound: false, nullifiersUnspent: nullifiersUnspent as true | null, userAcknowledged: true, ...(searchIncomplete === true ? { searchIncomplete: true as const } : {}), ...(matchingDeposit === true ? { matchingDeposit: true as const } : {}) });
}

export interface TransitionOptions {
  /** Caller read chain state for this intent (receipt, nullifier or commitment) and it supports `to`. */
  readonly reconciled?: boolean;
  /** Required for `submitted -> abandoned` (R1, W6-04; R1-INT also the reverted-replayable variant). */
  readonly abandonEvidence?: SubmittedAbandonEvidence;
}

/**
 * @param opts.reconciled Caller read chain state for this intent (receipt, nullifier or commitment) and it supports `to`.
 * @param opts.abandonEvidence Required to abandon a `submitted` intent ({@link validateAbandonEvidence}).
 * @throws SettlementError ILLEGAL_TRANSITION, RECONCILIATION_REQUIRED (leaving `submitted`/`included`/watched `abandoned`
 *   without chain evidence, or an inconsistent record), CONSENT_REQUIRED, INVALID_INPUT.
 */
export function transition(r: LifecycleRecord, to: SettlementState, opts: TransitionOptions = {}): LifecycleRecord {
  if (!canTransition(r.state, to)) fail('ILLEGAL_TRANSITION', `illegal transition ${String(r.state)} -> ${String(to)}`);
  const broken = lifecycleInvariantViolation(r);
  if (broken !== null) fail('RECONCILIATION_REQUIRED', `inconsistent lifecycle record (${broken}): read chain state first`);
  if (r.state === 'abandoned' && !r.everSubmitted) fail('ILLEGAL_TRANSITION', 'an intent abandoned before submission is final');
  if ((ON_CHAIN_PENDING_STATES.includes(r.state) || r.state === 'abandoned') && opts.reconciled !== true) fail('RECONCILIATION_REQUIRED', `leaving ${r.state} needs chain reconciliation`);
  if (r.state === 'submitted' && to === 'abandoned') validateAbandonEvidence(opts.abandonEvidence);
  return Object.freeze({ intentDigest: r.intentDigest, state: to, everSubmitted: r.everSubmitted || to === 'submitted' });
}

/**
 * States to step through to apply a reconciliation outcome (R1, RG-REC-05), excluding the current state: `[]` when
 * already there, `[to]` for a direct edge, `['included', 'confirmed']` for a `submitted` (or watched `abandoned`) intent
 * whose receipt is final. Never passes through any other intermediate state.
 * @returns null when no legal path exists (or the record is inconsistent).
 */
export function reconciliationPath(from: Pick<LifecycleRecord, 'state' | 'everSubmitted'>, to: SettlementState): readonly SettlementState[] | null {
  if (typeof from !== 'object' || from === null || !SETTLEMENT_STATES.includes(to) || lifecycleInvariantViolation(from) !== null) return null;
  if (from.state === to) return Object.freeze([]);
  const edge = (a: SettlementState, b: SettlementState): boolean => canTransition(a, b) && !(a === 'abandoned' && !from.everSubmitted);
  if (edge(from.state, to)) return Object.freeze([to]);
  if (to === 'confirmed' && edge(from.state, 'included')) return Object.freeze(['included', 'confirmed'] as SettlementState[]);
  return null;
}

/**
 * Applies {@link reconciliationPath} with {@link transition} (pure; the journal form is `SettlementGuard.advanceTo`).
 * @throws SettlementError ILLEGAL_TRANSITION (no path), plus {@link transition} codes.
 */
export function transitionTo(r: LifecycleRecord, to: SettlementState, opts: TransitionOptions = {}): LifecycleRecord {
  const path = reconciliationPath(r, to);
  if (path === null) return fail('ILLEGAL_TRANSITION', `no legal path ${String(r.state)} -> ${String(to)}`);
  return path.reduce((cur, s) => transition(cur, s, opts), Object.freeze({ intentDigest: r.intentDigest, state: r.state, everSubmitted: r.everSubmitted }));
}

export interface InterruptionClass {
  readonly action: 'discard' | 'resume-or-abandon' | 'reconcile-chain' | 'watch-late-inclusion' | 'none';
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

const RECONCILE: InterruptionClass = Object.freeze({ action: 'reconcile-chain', mustReconcileBeforeRetry: true, reason: 'inconsistent record: read chain state before any retry' });

/**
 * {@link classifyInterruption} that also reads `everSubmitted` (R1, W6-13): an inconsistent record reconciles first; an
 * intent abandoned after submission is `watch-late-inclusion` (a signed copy may still land; a retry is allowed but the
 * chain must keep being checked for this intent).
 */
export function classifyRecord(r: Pick<LifecycleRecord, 'state' | 'everSubmitted'>): InterruptionClass {
  if (typeof r !== 'object' || r === null || lifecycleInvariantViolation(r) !== null) return RECONCILE;
  if (r.state === 'abandoned' && r.everSubmitted) {
    return Object.freeze({ action: 'watch-late-inclusion', mustReconcileBeforeRetry: false, reason: 'abandoned after submission: a signed transaction may still be included; keep reconciling' });
  }
  return classifyInterruption(r.state);
}

/**
 * A retry is always a NEW intent (new id, new digest). Allowed only after `failed`, `expired` or `abandoned`. An intent
 * abandoned after submission allows a retry, but a signed copy of the old transaction may still land (residual R1-W6-04).
 * @throws SettlementError RECONCILIATION_REQUIRED (submitted, included or an inconsistent record), ILLEGAL_TRANSITION
 *   (confirmed or in progress).
 */
export function assertRetryAllowed(r: LifecycleRecord): void {
  if (lifecycleInvariantViolation(r) !== null || ON_CHAIN_PENDING_STATES.includes(r.state)) fail('RECONCILIATION_REQUIRED', 'reconcile chain state before retrying');
  if (r.state !== 'failed' && r.state !== 'expired' && r.state !== 'abandoned') fail('ILLEGAL_TRANSITION', `cannot retry from ${r.state}`);
}
