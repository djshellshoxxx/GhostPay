/**
 * Exact rational arithmetic for the independent financial oracle.
 *
 * Purpose: give every financial expectation an exact value before any rounding, so the rounding
 * direction is an explicit, separate step. No floating point is used anywhere in this module.
 * Invariant: a {@link Rational} is always reduced and has a strictly positive denominator.
 *
 * Original work for GhostPay (GP-FINANCIAL-ORACLE, 2026-12-09). UNLICENSED, test-only.
 */

/** Reduced fraction `n / d` with `d > 0`. */
export interface Rational {
  readonly n: bigint;
  readonly d: bigint;
}

/** Explicit rounding direction. `floor` rounds toward negative infinity, `ceil` toward positive infinity. */
export type Rounding = 'floor' | 'ceil';

function abs(x: bigint): bigint {
  return x < 0n ? -x : x;
}

/** Greatest common divisor of two integers (non-negative result; `gcd(0, 0) = 0`). */
export function gcd(a: bigint, b: bigint): bigint {
  let x = abs(a);
  let y = abs(b);
  while (y !== 0n) [x, y] = [y, x % y];
  return x;
}

/**
 * Builds a reduced rational.
 *
 * @throws {RangeError} when `d` is zero or an operand is not a bigint.
 */
export function rat(n: bigint, d = 1n): Rational {
  if (typeof n !== 'bigint' || typeof d !== 'bigint') throw new RangeError('rational operands must be bigint');
  if (d === 0n) throw new RangeError('zero denominator');
  const sign = d < 0n ? -1n : 1n;
  const g = gcd(n, d) || 1n;
  return { n: (sign * n) / g, d: (sign * d) / g };
}

export function add(a: Rational, b: Rational): Rational {
  return rat(a.n * b.d + b.n * a.d, a.d * b.d);
}

export function sub(a: Rational, b: Rational): Rational {
  return rat(a.n * b.d - b.n * a.d, a.d * b.d);
}

export function mul(a: Rational, b: Rational): Rational {
  return rat(a.n * b.n, a.d * b.d);
}

/** @throws {RangeError} on division by zero. */
export function div(a: Rational, b: Rational): Rational {
  if (b.n === 0n) throw new RangeError('division by zero');
  return rat(a.n * b.d, a.d * b.n);
}

/** Three-way comparison: -1, 0 or 1. */
export function cmp(a: Rational, b: Rational): -1 | 0 | 1 {
  const l = a.n * b.d;
  const r = b.n * a.d;
  return l < r ? -1 : l > r ? 1 : 0;
}

export function isInteger(a: Rational): boolean {
  return a.d === 1n;
}

/** Largest integer `<= a`. */
export function floor(a: Rational): bigint {
  const q = a.n / a.d; // bigint division truncates toward zero
  return a.n < 0n && q * a.d !== a.n ? q - 1n : q;
}

/** Smallest integer `>= a`. */
export function ceil(a: Rational): bigint {
  const q = a.n / a.d;
  return a.n > 0n && q * a.d !== a.n ? q + 1n : q;
}

/** Rounds `a` to an integer in the stated direction. */
export function round(a: Rational, mode: Rounding): bigint {
  return mode === 'floor' ? floor(a) : ceil(a);
}

export function max(a: Rational, b: Rational): Rational {
  return cmp(a, b) >= 0 ? a : b;
}

export function min(a: Rational, b: Rational): Rational {
  return cmp(a, b) <= 0 ? a : b;
}

/** Integer as a rational. */
export function int(x: bigint): Rational {
  return rat(x, 1n);
}
