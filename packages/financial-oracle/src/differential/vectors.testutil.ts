// Shared boundary vectors and a non-throwing call wrapper for differential tests.
import { ORACLE_MAX_GROSS, ORACLE_MAX_NET } from '../oracle/router.js';
import { UINT256_MAX } from '../oracle/spec.js';

export type Tried<T> = { readonly ok: true; readonly value: T } | { readonly ok: false; readonly error: string };

export function tryCall<T>(fn: () => T): Tried<T> {
  try {
    return { ok: true, value: fn() };
  } catch (e) {
    return { ok: false, error: e instanceof Error ? `${e.name}: ${e.message}` : String(e) };
  }
}

function around(x: bigint, span = 2n): bigint[] {
  const out: bigint[] = [];
  for (let d = -span; d <= span; d += 1n) if (x + d >= 0n) out.push(x + d);
  return out;
}

/** Gross amounts at every fee transition and range boundary (deduplicated, ascending). */
export function boundaryGrosses(): bigint[] {
  const s = new Set<bigint>([0n, 1n, 2n]);
  for (const k of [1n, 2n, 3n, 10n, 25n, 1000n, 10n ** 6n, 10n ** 18n, 2n ** 64n, 2n ** 128n, 2n ** 200n]) for (const v of around(400n * k)) s.add(v);
  for (const v of [...around(ORACLE_MAX_GROSS, 3n), ...around(UINT256_MAX, 1n), UINT256_MAX + 1n, 2n ** 255n]) s.add(v);
  return [...s].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
}

/** Net amounts at every gross-for-net transition (multiples of 399) and the representable maximum. */
export function boundaryNets(): bigint[] {
  const s = new Set<bigint>([0n, 1n, 2n]);
  for (const k of [1n, 2n, 3n, 10n, 1000n, 10n ** 6n, 10n ** 18n, 2n ** 128n, 2n ** 200n]) for (const v of around(399n * k)) s.add(v);
  for (const v of [...around(ORACLE_MAX_NET, 3n), ...around(UINT256_MAX, 1n), UINT256_MAX + 1n]) s.add(v);
  return [...s].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
}
