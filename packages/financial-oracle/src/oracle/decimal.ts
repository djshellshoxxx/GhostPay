/**
 * Exact decimal-string <-> base-unit conversion for the oracle.
 *
 * The value of a decimal string is computed as an exact rational, then scaled by `10^decimals`. A
 * result that is not an integer is unrepresentable in the token (excess precision); one above uint256
 * is unrepresentable on-chain; zero is invalid for a payment amount. The grammar accepted here is the
 * plain non-negative decimal `0|[1-9][0-9]*` with an optional `.` and at least one digit after it.
 * Production parsers may be stricter (for example, rejecting trailing zeros); the differential tests
 * treat "production rejects what the oracle accepts" as a recorded policy difference, and "production
 * accepts what the oracle rejects, or yields a different value" as a defect.
 *
 *
 * Domain limit: the oracle only judges texts of at most 200 characters (`MAX_TEXT_LENGTH`). The cap is not in D-1; a longer text,
 * even an exactly representable one such as a zero-padded decimal, yields `unsupported` (outside the oracle domain), never
 * `invalid`. Callers must count such texts separately and must not treat them as a value comparison.
 *
 * Original work for GhostPay (GP-FINANCIAL-ORACLE, 2026-12-09). UNLICENSED, test-only.
 */
import { isInteger, mul, rat } from './rational.js';
import { UINT256_MAX } from './spec.js';

/** Token decimal configurations the oracle supports (ERC-20 `uint8`, practical range used by GhostPay tests). */
export const MAX_DECIMALS = 77;

export type DecimalParse =
  | { readonly kind: 'ok'; readonly baseUnits: bigint }
  | { readonly kind: 'invalid' | 'unrepresentable' | 'unsupported'; readonly reason: string };

/** Longest text the oracle parses. This is an oracle domain limit, NOT part of D-1: longer texts are `unsupported`, never judged. */
export const MAX_TEXT_LENGTH = 200;

const GRAMMAR = /^(0|[1-9][0-9]*)(?:\.([0-9]+))?$/;

export function oracleParseDecimal(text: string, decimals: number): DecimalParse {
  if (!Number.isSafeInteger(decimals) || decimals < 0 || decimals > MAX_DECIMALS) return { kind: 'unsupported', reason: 'decimals out of supported range' };
  if (typeof text !== 'string' || text.length === 0) return { kind: 'invalid', reason: 'empty or non-string text' };
  if (text.length > MAX_TEXT_LENGTH) return { kind: 'unsupported', reason: `text longer than the oracle's ${MAX_TEXT_LENGTH}-character domain limit` };
  const m = GRAMMAR.exec(text);
  if (m === null) return { kind: 'invalid', reason: 'not a plain non-negative decimal' };
  const whole = m[1] ?? '0';
  const frac = m[2] ?? '';
  const value = rat(BigInt(whole + frac), 10n ** BigInt(frac.length));
  const scaled = mul(value, rat(10n ** BigInt(decimals)));
  if (!isInteger(scaled)) return { kind: 'unrepresentable', reason: 'more precision than the token has' };
  if (scaled.n > UINT256_MAX) return { kind: 'unrepresentable', reason: 'above uint256' };
  if (scaled.n === 0n) return { kind: 'invalid', reason: 'zero amount' };
  return { kind: 'ok', baseUnits: scaled.n };
}

/** Canonical decimal text for `baseUnits` (no trailing fractional zeros, no trailing dot). */
export function oracleFormatBaseUnits(baseUnits: bigint, decimals: number): string {
  if (baseUnits < 0n || !Number.isSafeInteger(decimals) || decimals < 0 || decimals > MAX_DECIMALS) throw new RangeError('format input');
  const unit = 10n ** BigInt(decimals);
  const whole = baseUnits / unit;
  const frac = (baseUnits % unit).toString().padStart(decimals, '0').replace(/0+$/, '');
  return frac.length === 0 ? whole.toString() : `${whole.toString()}.${frac}`;
}
