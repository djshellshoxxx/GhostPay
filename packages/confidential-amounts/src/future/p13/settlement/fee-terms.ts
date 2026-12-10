/**
 * GP-P13-CV confidential fee terms (spec section 2): exact integer rate, split, sender-pays gross, deterministic
 * sampling from an injected rng and the CT-1 enforceability gate. bigint only, no floating point. Dormant library
 * code: the sampled D5 rate is model-only (the CT-1 router enforces exactly 2500 ppm).
 */
import { UINT64_MAX } from '../../../abi.js';
import { check, fail } from '../errors.js';
import type { P13ProtocolId } from '../asset.js';
import type { SecretAmount } from '../secret.js';
import { copyUint8 } from './bytes.js';
import { ownRecord } from './own-record.js';
import { revealSecret } from './secret-read.js';
import { assertInDomain } from '../units.js';
import {
  CT1_ROUTER_RATE_PPM,
  FEE_RATE_MAX_PPM,
  FEE_RATE_MIN_PPM,
  FEE_RATE_SCALE,
  LIMITS,
  SAMPLED_MIN_AMOUNT_EXCLUSIVE,
  type FeeSplit,
  type FeeTermsV1,
} from './model.js';

const D = FEE_RATE_SCALE;
const RATE_COUNT = FEE_RATE_MAX_PPM - FEE_RATE_MIN_PPM + 1;
/** Largest multiple of `RATE_COUNT` below 2^16: words at or above it are rejected so the result is uniform. */
const SAMPLE_ACCEPT_BELOW = Math.floor(65536 / RATE_COUNT) * RATE_COUNT;
const TERMS_SCHEMA = 'ghostpay.p13.fee-terms/v1';
const UINT64_DOMAIN_ZERO_OK = Object.freeze({ min: 0n, max: UINT64_MAX });

/** Accepts only a safe integer in the D5 range 900..3199 ppm. */
export function assertRatePpm(x: unknown): number {
  check(
    typeof x === 'number' && Number.isSafeInteger(x) && x >= FEE_RATE_MIN_PPM && x <= FEE_RATE_MAX_PPM,
    'P13_FEE_UNSUPPORTED',
    'fee rate outside the supported range',
  );
  return x;
}

/** Four-decimal percentage text of a rate, by integer math (`900` -> `0.0900%`). */
export function formatRatePercent(ratePpm: number): string {
  const r = assertRatePpm(ratePpm);
  const whole = Math.floor(r / 10_000);
  const frac = r % 10_000;
  return `${String(whole)}.${String(frac).padStart(4, '0')}%`;
}

/** Fee bearer from the invoice `feePolicy`; never chosen separately. */
export function responsibilityFor(feePolicy: 'payer_pays' | 'seller_pays'): 'sender' | 'recipient' {
  if (feePolicy === 'payer_pays') return 'sender';
  if (feePolicy === 'seller_pays') return 'recipient';
  return fail('P13_FEE_UNSUPPORTED', 'unsupported fee policy');
}

function freezeTerms(t: FeeTermsV1): FeeTermsV1 {
  return Object.freeze({ ...t });
}

/** The CT-1 router rule: 2500 ppm (`floor(t / 400)`), transferred basis, floor rounding. */
export function protocolFixedTerms(feePolicy: 'payer_pays' | 'seller_pays'): FeeTermsV1 {
  return freezeTerms({
    schema: TERMS_SCHEMA,
    ratePpm: CT1_ROUTER_RATE_PPM,
    rateSource: 'protocol-fixed',
    basis: 'transferred',
    rounding: 'floor',
    responsibility: responsibilityFor(feePolicy),
    collection: 'confidential',
  });
}

/**
 * Uniform D5 rate in `900..3199`: 2-byte big-endian draws, accept `w < 64400` (`28 * 2300`), return `900 + w % 2300`.
 * At most `LIMITS.samplerDraws` draws, one `rng(2)` call each.
 * @throws {P13Error} `P13_INTERNAL` for a non-function rng, a malformed rng result or when every draw was rejected.
 */
export function sampleFeeRatePpm(rng: (n: number) => Uint8Array): number {
  check(typeof rng === 'function', 'P13_INTERNAL', 'rng missing');
  for (let i = 0; i < LIMITS.samplerDraws; i++) {
    const bytes = copyUint8(rng(2), 2, 2, 'P13_INTERNAL');
    const w = (bytes[0] as number) * 256 + (bytes[1] as number);
    if (w < SAMPLE_ACCEPT_BELOW) return FEE_RATE_MIN_PPM + (w % RATE_COUNT);
  }
  return fail('P13_INTERNAL', 'rate sampling did not converge');
}

/**
 * Samples D5 terms for one intent. Amounts at or below `SAMPLED_MIN_AMOUNT_EXCLUSIVE` are refused before any rng call
 * so a rate is never resampled and no intent can be stuck (interim OD-3 rule).
 * @throws {P13Error} `P13_FEE_UNSUPPORTED` for a dust amount or an unknown fee policy, `P13_RECORD_INVALID` for an amount
 * that is not a genuine secret amount, `P13_SECRET_DISPOSED` for a disposed amount, `P13_INTERNAL` for a missing rng.
 */
export function sampleFeeTerms(
  amount: SecretAmount,
  feePolicy: 'payer_pays' | 'seller_pays',
  rng: (n: number) => Uint8Array,
): FeeTermsV1 {
  const responsibility = responsibilityFor(feePolicy);
  check(typeof rng === 'function', 'P13_INTERNAL', 'rng missing');
  const dust = revealSecret(amount, (v) => v <= SAMPLED_MIN_AMOUNT_EXCLUSIVE, 'P13_RECORD_INVALID');
  check(!dust, 'P13_FEE_UNSUPPORTED', 'amount too small for sampled fee terms');
  return freezeTerms({
    schema: TERMS_SCHEMA,
    ratePpm: sampleFeeRatePpm(rng),
    rateSource: 'sampled',
    basis: 'transferred',
    rounding: 'floor',
    responsibility,
    collection: 'confidential',
  });
}

/**
 * Strict decoder for stored fee terms (exact keys). Only the CT-1 `basis`, `rounding` and `collection` values are
 * accepted; `protocol-fixed` requires exactly 2500 ppm.
 * @throws {P13Error} `P13_RECORD_INVALID` for a malformed shape, `P13_FEE_UNSUPPORTED` for unsupported terms.
 */
export function decodeFeeTerms(value: unknown): FeeTermsV1 {
  const r = ownRecord(
    value,
    ['schema', 'ratePpm', 'rateSource', 'basis', 'rounding', 'responsibility', 'collection'],
    [],
    'P13_RECORD_INVALID',
  );
  check(r['schema'] === TERMS_SCHEMA, 'P13_RECORD_INVALID', 'unknown fee terms schema');
  const responsibility = r['responsibility'];
  check(responsibility === 'sender' || responsibility === 'recipient', 'P13_RECORD_INVALID', 'invalid fee responsibility');
  const ratePpm = assertRatePpm(r['ratePpm']);
  const rateSource = r['rateSource'];
  check(rateSource === 'sampled' || rateSource === 'protocol-fixed', 'P13_FEE_UNSUPPORTED', 'unsupported fee rate source');
  check(r['basis'] === 'transferred', 'P13_FEE_UNSUPPORTED', 'unsupported fee basis');
  check(r['rounding'] === 'floor', 'P13_FEE_UNSUPPORTED', 'unsupported fee rounding');
  check(r['collection'] === 'confidential', 'P13_FEE_UNSUPPORTED', 'unsupported fee collection');
  check(rateSource !== 'protocol-fixed' || ratePpm === CT1_ROUTER_RATE_PPM, 'P13_FEE_UNSUPPORTED', 'protocol-fixed rate must be 2500');
  return freezeTerms({
    schema: TERMS_SCHEMA,
    ratePpm,
    rateSource,
    basis: 'transferred',
    rounding: 'floor',
    responsibility,
    collection: 'confidential',
  });
}

/** `floor(t * ratePpm / 10^6)`. */
export function feeOf(t: bigint, ratePpm: number): bigint {
  assertInDomain(t, UINT64_DOMAIN_ZERO_OK);
  return (t * BigInt(assertRatePpm(ratePpm))) / D;
}

/** Terms that are not an object are unsupported terms, not a foreign TypeError. */
function checkTermsObject(terms: unknown): void {
  check(typeof terms === 'object' && terms !== null, 'P13_FEE_UNSUPPORTED', 'unsupported fee terms');
}

/**
 * Exact split of one transferred amount.
 * @throws {P13Error} `P13_AMOUNT_RANGE` outside `0..2^64-1`; `P13_FEE_UNSUPPORTED` for terms that are not an object.
 */
export function splitTransferred(t: bigint, terms: FeeTermsV1): FeeSplit {
  checkTermsObject(terms);
  const ratePpm = assertRatePpm(terms.ratePpm);
  const fee = feeOf(t, ratePpm);
  const net = t - fee;
  check(t === net + fee && net >= 0n, 'P13_INTERNAL', 'fee split does not conserve');
  return Object.freeze({ gross: t, fee, net });
}

/** Shared amount and dust check of the gross/net computations. Returns the rate. */
function checkedAmountAndRate(amount: bigint, terms: FeeTermsV1): number {
  checkTermsObject(terms);
  assertInDomain(amount, { min: 1n, max: UINT64_MAX });
  const ratePpm = assertRatePpm(terms.ratePpm);
  check(
    terms.rateSource !== 'sampled' || amount > SAMPLED_MIN_AMOUNT_EXCLUSIVE,
    'P13_FEE_UNSUPPORTED',
    'amount too small for sampled fee terms',
  );
  return ratePpm;
}

/**
 * Gross to transfer for an invoice amount: the amount itself when the recipient pays, else the smallest gross whose net
 * is at least the amount (`floor((amount-1) * D / (D-r)) + 1`).
 * @throws {P13Error} `P13_AMOUNT_RANGE` when the gross exceeds 2^64-1; `P13_FEE_UNSUPPORTED` for sampled dust or terms that
 * are not an object.
 */
export function grossForAmount(amount: bigint, terms: FeeTermsV1): bigint {
  const ratePpm = checkedAmountAndRate(amount, terms);
  if (terms.responsibility === 'recipient') return amount;
  check(terms.responsibility === 'sender', 'P13_FEE_UNSUPPORTED', 'unsupported fee responsibility');
  const gross = ((amount - 1n) * D) / (D - BigInt(ratePpm)) + 1n;
  check(gross <= UINT64_MAX, 'P13_AMOUNT_RANGE', 'required gross exceeds the confidential token range');
  return gross;
}

/**
 * Net the recipient must receive: `net(amount)` when the recipient pays, else exactly `amount`.
 * @throws {P13Error} as {@link grossForAmount}.
 */
export function expectedNetFor(amount: bigint, terms: FeeTermsV1): bigint {
  const ratePpm = checkedAmountAndRate(amount, terms);
  if (terms.responsibility === 'recipient') return amount - feeOf(amount, ratePpm);
  const gross = grossForAmount(amount, terms);
  check(gross - feeOf(gross, ratePpm) === amount, 'P13_INTERNAL', 'sender-pays gross does not net the amount');
  return amount;
}

/**
 * Whether the protocol enforces these terms: CT-1 enforces exactly `protocol-fixed`, 2500, `transferred`, `floor`.
 * @throws {P13Error} `P13_FEE_UNSUPPORTED` for anything else (including every sampled rate).
 */
export function assertFeeEnforceable(terms: FeeTermsV1, protocolId: Extract<P13ProtocolId, 'ct1-zama' | 'ctm-cleartext'>): void {
  check(protocolId === 'ct1-zama' || protocolId === 'ctm-cleartext', 'P13_FEE_UNSUPPORTED', 'unknown protocol');
  const t = decodeFeeTerms(terms);
  check(
    t.rateSource === 'protocol-fixed' && t.ratePpm === CT1_ROUTER_RATE_PPM && t.basis === 'transferred' && t.rounding === 'floor',
    'P13_FEE_UNSUPPORTED',
    'the protocol does not enforce these fee terms',
  );
}
