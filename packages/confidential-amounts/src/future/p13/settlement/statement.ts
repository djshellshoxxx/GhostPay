/**
 * GP-P13-CV authorization (spec section 3): the payer statement (locked once, stored sealed), hiding amount commitments,
 * the byte-exact calldata binding and the seller expectation. Dormant library code: nothing here signs, submits or
 * reads a chain. Amounts exist as plaintext only inside `SecretAmount.reveal` callbacks; no unkeyed amount hash is
 * produced. Messages are fixed strings and never echo input.
 */
import { canonicalize } from '@ghostpay/invoice-schema';
import { bytesToHex, encodeFunctionData, sha256, stringToBytes, type Address, type Hex } from 'viem';
import { ROUTER_ABI, UINT64_MAX } from '../../../abi.js';
import { BACKEND_CHAINS } from '../../../manifest.js';
import { digestOf, type Digest } from '../asset.js';
import { check } from '../errors.js';
import { SecretAmount } from '../secret.js';
import { intIn, matchString } from '../strict.js';
import { copyUint8 } from './bytes.js';
import { ownRecord } from './own-record.js';
import { isSecretInstance, revealSecret } from './secret-read.js';
import { MAX_UINT256 } from '../units.js';
import { assertFeeEnforceable, decodeFeeTerms, grossForAmount, responsibilityFor, splitTransferred } from './fee-terms.js';
import { parseInputProof } from './input-proof.js';
import { decodeSettlementPins, settlementPinsDigest } from './pins.js';
import {
  LIMITS,
  type AmountCommitments,
  type AuthorizedAmounts,
  type FeeTermsV1,
  type PayerSettlementStatementV1,
  type SellerExpectationV1,
  type SettlementPinsV1,
} from './model.js';

const BAD = 'P13_RECORD_INVALID' as const;
const ADDRESS_RE = /^0x[0-9a-f]{40}$/;
const ANY_CASE_ADDRESS_RE = /^0x[0-9a-fA-F]{40}$/;
const WORD_RE = /^0x[0-9a-f]{64}$/;
const DIGEST_RE = /^sha256:[0-9a-f]{64}$/;
/** The P13 core invoice digest form, identical to `record.ts` KECCAK_RE and `invoice.ts`. */
const INVOICE_DIGEST_RE = /^keccak256:[0-9a-f]{64}$/;
const RECORD_ID_RE = /^[0-9a-f]{32}$/;
const DECIMAL_RE = /^(?:0|[1-9][0-9]{0,77})$/;
const EPHEMERAL_RE = /^0x0[23][0-9a-f]{64}$/;
const VIEW_TAG_RE = /^0x[0-9a-f]{2}$/;
const ZERO_ADDRESS = `0x${'0'.repeat(40)}`;
const COMMITMENT_DOMAIN = 'ghostpay.p13.amount-commitment/v1';
const BLINDING_BYTES = 32;
const ZERO_OK = Object.freeze({ min: 0n, max: UINT64_MAX });
const STATEMENT_SCHEMA = 'ghostpay.p13.settlement-statement/v1';
const EXPECTATION_SCHEMA = 'ghostpay.p13.seller-expectation/v1';
const COMMITMENT_LABELS = ['gross', 'net', 'fee'] as const;
/** `payConfidential` handle layout: index byte 21 = 00, chain id bytes 22..29, type byte 30 = 05 (euint64), byte 31 = 00. */
const HANDLE_INDEX_AT = 2 + 21 * 2;
const HANDLE_CHAIN_AT = 2 + 22 * 2;
const HANDLE_TYPE_AT = 2 + 30 * 2;

function sha256Digest(bytes: Uint8Array): Digest {
  return `sha256:${sha256(bytes).slice(2)}`;
}

function nonzeroAddress(value: unknown): string {
  const a = matchString(value, ADDRESS_RE, BAD);
  check(a !== ZERO_ADDRESS, BAD, 'zero address');
  return a;
}

function digestField(value: unknown): Digest {
  return matchString(value, DIGEST_RE, BAD);
}

function invoiceDigestField(value: unknown): Digest {
  return matchString(value, INVOICE_DIGEST_RE, BAD);
}

function decimalField(value: unknown): string {
  const s = matchString(value, DECIMAL_RE, BAD);
  check(BigInt(s) <= MAX_UINT256, BAD, 'decimal exceeds uint256');
  return s;
}

function chainField(value: unknown): number {
  const chainId = intIn(value, 1, Number.MAX_SAFE_INTEGER, BAD);
  check(BACKEND_CHAINS['ct1-zama'].includes(chainId), BAD, 'chain not allowed for this protocol');
  return chainId;
}

/**
 * Fee terms of a statement or expectation: decoded strictly, then required to be terms the CT-1 router enforces.
 * Sampled D5 terms are model-only (spec section 2.2), so a lockable or storable record never carries them.
 * @throws {P13Error} `P13_RECORD_INVALID` for a malformed shape, `P13_FEE_UNSUPPORTED` for anything not enforced.
 */
function enforceableFeeTerms(value: unknown): FeeTermsV1 {
  const terms = decodeFeeTerms(value);
  assertFeeEnforceable(terms, 'ct1-zama');
  return terms;
}

function assertJsonWithinLimit(value: unknown): void {
  check(canonicalize(value).length <= LIMITS.statementJsonBytes, BAD, 'statement too large');
}

function uint64be(v: bigint): Uint8Array {
  const out = new Uint8Array(8);
  new DataView(out.buffer).setBigUint64(0, v, false);
  return out;
}

/**
 * Hiding commitment to one authorized amount: `sha256:` + hex of
 * `SHA-256("ghostpay.p13.amount-commitment/v1" || 0x00 || label || 0x00 || blinding(32) || uint64be(value))`.
 * @throws {P13Error} `P13_INTERNAL` for an unknown label or a blinding that is not 32 bytes; `P13_AMOUNT_RANGE` outside 0..2^64-1.
 */
export function amountCommitment(label: 'gross' | 'net' | 'fee', value: SecretAmount, blinding: Uint8Array): Digest {
  check(COMMITMENT_LABELS.includes(label), 'P13_INTERNAL', 'unknown commitment label');
  const b = copyUint8(blinding, BLINDING_BYTES, BLINDING_BYTES, 'P13_INTERNAL');
  return revealSecret(value, (v) => {
    check(v >= 0n && v <= UINT64_MAX, 'P13_AMOUNT_RANGE', 'amount outside the supported range');
    const prefix = stringToBytes(COMMITMENT_DOMAIN);
    const tag = stringToBytes(label);
    const out = new Uint8Array(prefix.length + 1 + tag.length + 1 + BLINDING_BYTES + 8);
    let o = 0;
    out.set(prefix, o);
    o += prefix.length + 1;
    out.set(tag, o);
    o += tag.length + 1;
    out.set(b, o);
    o += BLINDING_BYTES;
    out.set(uint64be(v), o);
    return sha256Digest(out);
  }, 'P13_INTERNAL');
}

/** Everything `lockPayerStatement` needs. `pins` is the reviewed pin set; `rng` is an injected CSPRNG. */
export interface LockPayerStatementInput {
  /** The stored P13 plan/record `invoiceDigest`: `keccak256:` + 64 lowercase hex. `terms.ts` carries the same 32 bytes as `0x` + 64 hex. */
  readonly invoiceDigest: Digest;
  /** Invoice `expiresAt` (unix seconds); the invoice is expired at `now >= expiresAt`. */
  readonly invoiceExpiresAt: number;
  readonly feePolicy: 'payer_pays' | 'seller_pays';
  readonly assetDigest: Digest;
  readonly planDigest: Digest;
  readonly disclosureDigest: Digest;
  readonly recordId: string;
  readonly pins: SettlementPinsV1;
  readonly payer: string;
  readonly stealth: string;
  readonly amountHandle: string;
  readonly inputProof: Uint8Array;
  /** Invoice amount in confidential units. */
  readonly amount: SecretAmount;
  readonly feeTerms: FeeTermsV1;
  readonly deadline: bigint;
  readonly maxBufferWei: bigint;
  readonly ephemeralPubKey: string;
  readonly viewTag: string;
  readonly sessionEpoch: number;
  readonly nowSec: number;
  readonly rng: (n: number) => Uint8Array;
}

function decodeCommitments(value: unknown): AmountCommitments {
  const r = ownRecord(value, ['gross', 'net', 'fee'], [], BAD);
  return Object.freeze({ gross: digestField(r['gross']), net: digestField(r['net']), fee: digestField(r['fee']) });
}

function assertHandleStructure(handle: string, chainId: number): void {
  check(
    handle.slice(HANDLE_INDEX_AT, HANDLE_INDEX_AT + 2) === '00' &&
      BigInt(`0x${handle.slice(HANDLE_CHAIN_AT, HANDLE_CHAIN_AT + 16)}`) === BigInt(chainId) &&
      handle.slice(HANDLE_TYPE_AT, HANDLE_TYPE_AT + 4) === '0500',
    BAD,
    'amount handle is not a euint64 input handle of this chain',
  );
}

/**
 * Strict decoder for a stored payer statement (exact keys, canonical encodings). Returns a frozen deep copy.
 * @throws {P13Error} `P13_RECORD_INVALID` for anything malformed; fee-terms errors keep their own codes.
 */
export function decodePayerStatement(value: unknown): PayerSettlementStatementV1 {
  const r = ownRecord(
    value,
    [
      'schema', 'protocolId', 'protocolVersion', 'chainId', 'assetDigest', 'planDigest', 'disclosureDigest', 'invoiceDigest',
      'recordId', 'pinsDigest', 'router', 'token', 'announcer', 'feeRecipient', 'payer', 'stealth', 'amountHandle',
      'inputProofDigest', 'commitments', 'feeTerms', 'deadline', 'maxBufferWei', 'value', 'ephemeralPubKey', 'viewTag',
      'intentNonce', 'sessionEpoch', 'lockedAt',
    ],
    [],
    BAD,
  );
  check(r['schema'] === STATEMENT_SCHEMA, BAD, 'unknown statement schema');
  check(r['protocolId'] === 'ct1-zama' && r['protocolVersion'] === 1, BAD, 'unsupported protocol');
  const chainId = chainField(r['chainId']);
  const router = nonzeroAddress(r['router']);
  const token = nonzeroAddress(r['token']);
  const announcer = nonzeroAddress(r['announcer']);
  const feeRecipient = nonzeroAddress(r['feeRecipient']);
  const payer = nonzeroAddress(r['payer']);
  const stealth = nonzeroAddress(r['stealth']);
  check(new Set([router, token, announcer, feeRecipient]).size === 4, BAD, 'pinned addresses must be distinct');
  check(
    payer !== stealth && ![router, token, feeRecipient].some((a) => a === payer || a === stealth),
    BAD,
    'payer and stealth must be distinct from each other and from the pinned addresses',
  );
  const amountHandle = matchString(r['amountHandle'], WORD_RE, BAD);
  assertHandleStructure(amountHandle, chainId);
  const maxBufferWei = decimalField(r['maxBufferWei']);
  const valueWei = decimalField(r['value']);
  check(valueWei === maxBufferWei, BAD, 'value must equal the buffer');
  const intentNonce = matchString(r['intentNonce'], WORD_RE, BAD);
  check(BigInt(intentNonce) !== 0n, BAD, 'intent nonce must be nonzero');
  const statement: PayerSettlementStatementV1 = Object.freeze({
    schema: STATEMENT_SCHEMA,
    protocolId: 'ct1-zama' as const,
    protocolVersion: 1 as const,
    chainId,
    assetDigest: digestField(r['assetDigest']),
    planDigest: digestField(r['planDigest']),
    disclosureDigest: digestField(r['disclosureDigest']),
    invoiceDigest: invoiceDigestField(r['invoiceDigest']),
    recordId: matchString(r['recordId'], RECORD_ID_RE, BAD),
    pinsDigest: digestField(r['pinsDigest']),
    router,
    token,
    announcer,
    feeRecipient,
    payer,
    stealth,
    amountHandle,
    inputProofDigest: digestField(r['inputProofDigest']),
    commitments: decodeCommitments(r['commitments']),
    feeTerms: enforceableFeeTerms(r['feeTerms']),
    deadline: decimalField(r['deadline']),
    maxBufferWei,
    value: valueWei,
    ephemeralPubKey: matchString(r['ephemeralPubKey'], EPHEMERAL_RE, BAD),
    viewTag: matchString(r['viewTag'], VIEW_TAG_RE, BAD),
    intentNonce,
    sessionEpoch: intIn(r['sessionEpoch'], 0, Number.MAX_SAFE_INTEGER, BAD),
    lockedAt: intIn(r['lockedAt'], 0, Number.MAX_SAFE_INTEGER, BAD),
  });
  assertJsonWithinLimit(statement);
  return statement;
}

/** `sha256:` digest of the canonical JSON of a statement. */
export function payerStatementDigest(s: PayerSettlementStatementV1): Digest {
  return digestOf(s);
}

/**
 * A stored statement whose digest changes is a conflict.
 * @throws {P13Error} `P13_RECORD_CONFLICT` unless both statements have the same digest.
 */
export function assertSameStatement(a: PayerSettlementStatementV1, b: PayerSettlementStatementV1): void {
  check(payerStatementDigest(a) === payerStatementDigest(b), 'P13_RECORD_CONFLICT', 'statement differs from the stored statement');
}

/**
 * Snapshots caller-held authorized amounts once: own data keys only, genuine `SecretAmount` instances (brand-checked,
 * overrides ignored) and copied 32-byte openings. Later reads use only the frozen snapshot.
 * @throws {P13Error} `P13_RECORD_INVALID` for any other shape.
 */
export function decodeAuthorizedAmounts(value: unknown): AuthorizedAmounts {
  const r = ownRecord(value, ['gross', 'net', 'fee', 'openings'], [], BAD);
  const o = ownRecord(r['openings'], ['gross', 'net', 'fee'], [], BAD);
  const amount = (v: unknown): SecretAmount => {
    check(isSecretInstance(v), BAD, 'expected a secret amount');
    return v;
  };
  // Intrinsic read: only a genuine 32-byte Uint8Array is copied, whatever its prototype or `length` claims.
  const opening = (v: unknown): Uint8Array => copyUint8(v, BLINDING_BYTES, BLINDING_BYTES, BAD);
  return Object.freeze({
    gross: amount(r['gross']),
    net: amount(r['net']),
    fee: amount(r['fee']),
    openings: Object.freeze({ gross: opening(o['gross']), net: opening(o['net']), fee: opening(o['fee']) }),
  });
}

/**
 * Recomputes all three commitments from a snapshot of the authorized amounts and checks `gross == net + fee`.
 * Returns the snapshot so callers judge the exact objects that were checked.
 * @throws {P13Error} `P13_RECORD_INVALID` for malformed amounts; `P13_RECORD_CONFLICT` on any mismatch;
 *   `P13_SECRET_DISPOSED` for a disposed amount.
 */
export function verifyCommitments(s: PayerSettlementStatementV1, amounts: AuthorizedAmounts): AuthorizedAmounts {
  const st = decodePayerStatement(s);
  const a = decodeAuthorizedAmounts(amounts);
  const matches = [
    amountCommitment('gross', a.gross, a.openings.gross) === st.commitments.gross,
    amountCommitment('net', a.net, a.openings.net) === st.commitments.net,
    amountCommitment('fee', a.fee, a.openings.fee) === st.commitments.fee,
  ];
  check(matches.every(Boolean), 'P13_RECORD_CONFLICT', 'amount commitments do not match the authorized amounts');
  const conserves = revealSecret(a.gross, (g) => revealSecret(a.net, (n) => revealSecret(a.fee, (f) => g === n + f, BAD), BAD), BAD);
  check(conserves, 'P13_RECORD_CONFLICT', 'authorized amounts do not conserve');
  return a;
}

function freshWord(rng: (n: number) => Uint8Array): Uint8Array {
  return copyUint8(rng(BLINDING_BYTES), BLINDING_BYTES, BLINDING_BYTES, 'P13_INTERNAL');
}

/**
 * Builds, validates and freezes the payer statement; the only place gross, net and fee are derived. Returns the
 * statement, its digest and the authorized amounts with their commitment openings (sealed payer-device data).
 * @throws {P13Error} `P13_FEE_UNSUPPORTED` (terms enforceability or fee responsibility against the policy),
 * `P13_STALE` (deadline), `P13_MANIFEST_MISMATCH` or `P13_NETWORK_REFUSED` (pins), `P13_AMOUNT_RANGE`,
 * `P13_RECORD_INVALID` for every other malformed field including an input proof that is not a genuine Uint8Array, is
 * oversize, or fails the lock-time `parseInputProof` (layout, handle, signatures), `P13_INTERNAL` for a bad rng (missing,
 * wrong-size or non-Uint8Array draw, a zero draw, or a repeated draw), `P13_SECRET_DISPOSED` for a disposed amount. An
 * exception thrown by `rng` itself propagates unchanged: the CSPRNG is caller-owned, and nothing is retained when it
 * throws. An accessor (getter) on a field of `input` runs when the input is copied, and its exception propagates the same
 * way.
 */
export function lockPayerStatement(input: LockPayerStatementInput): {
  readonly statement: PayerSettlementStatementV1;
  readonly digest: Digest;
  readonly amounts: AuthorizedAmounts;
} {
  const i = { ...input };
  const pins = decodeSettlementPins(i.pins);
  const feeTerms = enforceableFeeTerms(i.feeTerms);
  check(feeTerms.responsibility === responsibilityFor(i.feePolicy), 'P13_FEE_UNSUPPORTED', 'fee responsibility does not match the fee policy');
  check(isSecretInstance(i.amount), BAD, 'amount must be a SecretAmount');
  // The intrinsic length is bounded before copying, so an oversize, length-lying or re-prototyped array is never duplicated.
  const proof = copyUint8(i.inputProof, 1, LIMITS.inputProofBytes, BAD);
  // The proof must parse and carry exactly the authorized handle, so a statement that can never bind is not locked.
  parseInputProof(proof, { chainId: pins.chainId, amountHandle: i.amountHandle });
  const expiresAt = intIn(i.invoiceExpiresAt, 1, Number.MAX_SAFE_INTEGER, BAD);
  const nowSec = intIn(i.nowSec, 0, Number.MAX_SAFE_INTEGER, BAD);
  check(typeof i.deadline === 'bigint' && typeof i.maxBufferWei === 'bigint', BAD, 'deadline and buffer must be bigint');
  check(i.deadline > BigInt(nowSec) && i.deadline <= BigInt(expiresAt) - 1n, 'P13_STALE', 'deadline outside the invoice validity window');
  check(i.maxBufferWei >= 0n && i.maxBufferWei <= MAX_UINT256, 'P13_AMOUNT_RANGE', 'buffer outside the supported range');
  check(typeof i.rng === 'function', 'P13_INTERNAL', 'rng missing');
  // Brand-checked intrinsic read: a Proxy, subclass or prototype override of `reveal` is never called.
  const amounts = revealSecret(
    i.amount,
    (a) => {
      const split = splitTransferred(grossForAmount(a, feeTerms), feeTerms);
      return { gross: SecretAmount.from(split.gross), net: SecretAmount.from(split.net), fee: SecretAmount.from(split.fee, ZERO_OK) };
    },
    BAD,
  );
  // Validate every caller field on a placeholder draft first, so a malformed request consumes no randomness.
  const build = (intentNonce: string, commitments: AmountCommitments): PayerSettlementStatementV1 =>
    decodePayerStatement({
      schema: STATEMENT_SCHEMA,
      protocolId: 'ct1-zama',
      protocolVersion: 1,
      chainId: pins.chainId,
      assetDigest: i.assetDigest,
      planDigest: i.planDigest,
      disclosureDigest: i.disclosureDigest,
      invoiceDigest: i.invoiceDigest,
      recordId: i.recordId,
      pinsDigest: settlementPinsDigest(pins),
      router: pins.router,
      token: pins.token,
      announcer: pins.announcer,
      feeRecipient: pins.feeRecipient,
      payer: i.payer,
      stealth: i.stealth,
      amountHandle: i.amountHandle,
      inputProofDigest: sha256Digest(proof),
      commitments,
      feeTerms,
      deadline: i.deadline.toString(10),
      maxBufferWei: i.maxBufferWei.toString(10),
      value: i.maxBufferWei.toString(10),
      ephemeralPubKey: i.ephemeralPubKey,
      viewTag: i.viewTag,
      intentNonce,
      sessionEpoch: i.sessionEpoch,
      lockedAt: nowSec,
    });
  const placeholder = `sha256:${'00'.repeat(32)}`;
  build(`0x${'01'.repeat(32)}`, { gross: placeholder, net: placeholder, fee: placeholder });
  const nonce = freshWord(i.rng);
  const openings = Object.freeze({ gross: freshWord(i.rng), net: freshWord(i.rng), fee: freshWord(i.rng) });
  // An all-zero draw is a broken or stubbed CSPRNG; a repeated one would make a blinding equal the nonce or another
  // blinding, revealing an opening. Either way nothing is built from it.
  const drawn = [nonce, openings.gross, openings.net, openings.fee];
  check(drawn.every((d) => d.some((b) => b !== 0)), 'P13_INTERNAL', 'rng returned a zero draw');
  const draws = drawn.map((d) => bytesToHex(d));
  check(new Set(draws).size === draws.length, 'P13_INTERNAL', 'rng repeated a draw');
  const statement = build(bytesToHex(nonce), {
    gross: amountCommitment('gross', amounts.gross, openings.gross),
    net: amountCommitment('net', amounts.net, openings.net),
    fee: amountCommitment('fee', amounts.fee, openings.fee),
  });
  return Object.freeze({
    statement,
    digest: payerStatementDigest(statement),
    amounts: Object.freeze({ gross: amounts.gross, net: amounts.net, fee: amounts.fee, openings }),
  });
}

/**
 * Binds the RPC transaction to the statement: type 0/1/2, router, chain, payer, value, the input-proof digest and a
 * byte-exact `payConfidential` calldata (refuses non-canonical ABI encodings, dirty padding, extra data, other selectors).
 * `from`, `input`, `value` and `chainId` come from an RPC transaction object, so they are RPC-trusted.
 * @throws {P13Error} `P13_MANIFEST_MISMATCH` for router or chain; `P13_RECORD_INVALID` for everything else.
 */
export function checkCalldataBinding(s: PayerSettlementStatementV1, tx: unknown, proofBytes: Uint8Array): void {
  const st = decodePayerStatement(s);
  const t = ownRecord(tx, ['hash', 'from', 'to', 'input', 'value', 'chainId', 'type'], [], BAD);
  matchString(t['hash'], WORD_RE, BAD);
  const from = matchString(t['from'], ANY_CASE_ADDRESS_RE, BAD).toLowerCase();
  const to = t['to'] === null ? null : matchString(t['to'], ANY_CASE_ADDRESS_RE, BAD).toLowerCase();
  const input = matchString(t['input'], /^0x(?:[0-9a-f]{2})*$/, BAD);
  const value = matchString(t['value'], DECIMAL_RE, BAD);
  const chainId = intIn(t['chainId'], 0, Number.MAX_SAFE_INTEGER, BAD);
  intIn(t['type'], 0, 2, BAD);
  check(to === st.router && chainId === st.chainId, 'P13_MANIFEST_MISMATCH', 'transaction does not target the pinned router and chain');
  check(from === st.payer, BAD, 'transaction sender is not the payer');
  check(value === st.value, BAD, 'transaction value differs from the statement');
  const proof = copyUint8(proofBytes, 1, LIMITS.inputProofBytes, BAD);
  check(sha256Digest(proof) === st.inputProofDigest, BAD, 'input proof differs from the statement');
  check(input.length <= 2 + 2 * LIMITS.calldataBytes, BAD, 'calldata too large');
  const expected = encodeFunctionData({
    abi: ROUTER_ABI,
    functionName: 'payConfidential',
    args: [
      st.token as Address,
      st.stealth as Address,
      st.amountHandle as Hex,
      bytesToHex(proof),
      BigInt(st.deadline),
      BigInt(st.maxBufferWei),
      st.ephemeralPubKey as Hex,
      st.viewTag as Hex,
    ],
  });
  const want = expected.toLowerCase();
  // A different token address in the first argument word is a pin mismatch; every other difference is a bad record.
  const tokenWordAt = 10 + 24;
  check(
    input === want || !input.startsWith(want.slice(0, 10)) || input.length < tokenWordAt + 40 || input.slice(tokenWordAt, tokenWordAt + 40) === st.token.slice(2),
    'P13_MANIFEST_MISMATCH',
    'calldata targets another token',
  );
  check(input === want, BAD, 'calldata is not the authorized payConfidential call');
}

/** Fields of a seller expectation that come from the seller's own scan of the announcement. */
export interface SellerExpectationInput {
  readonly pins: SettlementPinsV1;
  /** The stored P13 plan/record `invoiceDigest`: `keccak256:` + 64 lowercase hex. `terms.ts` carries the same 32 bytes as `0x` + 64 hex. */
  readonly invoiceDigest: Digest;
  readonly stealth: string;
  readonly ephemeralPubKey: string;
  readonly viewTag: string;
  readonly feeTerms: FeeTermsV1;
}

function sellerRecord(r: Readonly<Record<string, unknown>>): SellerExpectationV1 {
  const router = nonzeroAddress(r['router']);
  const token = nonzeroAddress(r['token']);
  const announcer = nonzeroAddress(r['announcer']);
  const stealth = nonzeroAddress(r['stealth']);
  check(new Set([router, token, announcer]).size === 3, BAD, 'pinned addresses must be distinct');
  check(stealth !== router && stealth !== token, BAD, 'stealth must differ from the pinned addresses');
  return Object.freeze({
    schema: EXPECTATION_SCHEMA,
    protocolId: 'ct1-zama' as const,
    chainId: chainField(r['chainId']),
    pinsDigest: digestField(r['pinsDigest']),
    router,
    token,
    announcer,
    invoiceDigest: invoiceDigestField(r['invoiceDigest']),
    stealth,
    ephemeralPubKey: matchString(r['ephemeralPubKey'], EPHEMERAL_RE, BAD),
    viewTag: matchString(r['viewTag'], VIEW_TAG_RE, BAD),
    feeTerms: enforceableFeeTerms(r['feeTerms']),
  });
}

/**
 * Strict decoder for a stored seller expectation. Returns a frozen deep copy.
 * @throws {P13Error} `P13_RECORD_INVALID` for anything malformed; fee-terms errors keep their own codes.
 */
export function decodeSellerExpectation(value: unknown): SellerExpectationV1 {
  const r = ownRecord(
    value,
    [
      'schema', 'protocolId', 'chainId', 'pinsDigest', 'router', 'token', 'announcer', 'invoiceDigest', 'stealth',
      'ephemeralPubKey', 'viewTag', 'feeTerms',
    ],
    [],
    BAD,
  );
  check(r['schema'] === EXPECTATION_SCHEMA && r['protocolId'] === 'ct1-zama', BAD, 'unknown expectation schema');
  return sellerRecord(r);
}

/**
 * Builds the seller expectation from the reviewed pins and the seller's own stealth scan of the announcement.
 * `expectedNet` is passed to the verifier separately and never serialized.
 * @throws {P13Error} as {@link decodeSellerExpectation} plus the pin decoder codes.
 */
export function buildSellerExpectation(input: SellerExpectationInput): {
  readonly expectation: SellerExpectationV1;
  readonly digest: Digest;
} {
  const i = { ...input };
  const pins = decodeSettlementPins(i.pins);
  const expectation = decodeSellerExpectation({
    schema: EXPECTATION_SCHEMA,
    protocolId: 'ct1-zama',
    chainId: pins.chainId,
    pinsDigest: settlementPinsDigest(pins),
    router: pins.router,
    token: pins.token,
    announcer: pins.announcer,
    invoiceDigest: i.invoiceDigest,
    stealth: i.stealth,
    ephemeralPubKey: i.ephemeralPubKey,
    viewTag: i.viewTag,
    feeTerms: i.feeTerms,
  });
  check(expectation.stealth !== pins.feeRecipient, BAD, 'stealth must differ from the fee recipient');
  return Object.freeze({ expectation, digest: digestOf(expectation) });
}
