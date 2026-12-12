/**
 * P13 dormant HE-standard parameter table check (DEVIATIONS P13-28). Not exported from the package entry, not wired
 * into any UI, manifest or gate. Pure data and arithmetic: no imports, no I/O.
 *
 * What it answers: whether a declared (secret distribution, level, ring dimension, log2 of the ciphertext modulus)
 * lies within the bound printed in the 2018 HomomorphicEncryption.org standard table, as copied by OpenFHE. It is a
 * table lookup, not a lattice estimate; passing it says nothing about any deployed system, and newer estimator runs
 * may give different bounds. GhostPay's current P13 backend (Zama) fixes its own parameters and never asks this.
 *
 * Data provenance: openfheorg/openfhe-development commit b59e1f291965f14fbee5172cd83a20f5b856204f (v1.6.1),
 * `src/core/lib/lattice/stdlatticeparms.cpp` lines 124-260 (132 rows, copied verbatim in source order; the `// L`
 * comments give the source line). Lookup semantics follow `src/core/include/lattice/stdlatticeparms.h` lines
 * 170-202, except that out-of-table inputs return `null` instead of OpenFHE's 0 or "twice the largest" fallback.
 * Rows for ring dimensions 65536 and 131072 (error and ternary only) are marked `extended`: the source does not
 * document their origin, so they are treated as outside the 2018 table unless the caller opts in. The source has
 * uniform/128_classic/32768 = 880, below ternary (881) and error (883); copied as is.
 *
 * The copied data is subject to the following notice (from the source file header):
 *
 * BSD 2-Clause License
 *
 * Copyright (c) 2014-2022, NJIT, Duality Technologies Inc. and other contributors
 * Copyright (c) 2022, OpenFHE (repository LICENSE file)
 *
 * All rights reserved.
 *
 * Redistribution and use in source and binary forms, with or without
 * modification, are permitted provided that the following conditions are met:
 *
 * 1. Redistributions of source code must retain the above copyright notice, this
 *    list of conditions and the following disclaimer.
 *
 * 2. Redistributions in binary form must reproduce the above copyright notice,
 *    this list of conditions and the following disclaimer in the documentation
 *    and/or other materials provided with the distribution.
 *
 * THIS SOFTWARE IS PROVIDED BY THE COPYRIGHT HOLDERS AND CONTRIBUTORS "AS IS"
 * AND ANY EXPRESS OR IMPLIED WARRANTIES, INCLUDING, BUT NOT LIMITED TO, THE
 * IMPLIED WARRANTIES OF MERCHANTABILITY AND FITNESS FOR A PARTICULAR PURPOSE ARE
 * DISCLAIMED. IN NO EVENT SHALL THE COPYRIGHT HOLDER OR CONTRIBUTORS BE LIABLE
 * FOR ANY DIRECT, INDIRECT, INCIDENTAL, SPECIAL, EXEMPLARY, OR CONSEQUENTIAL
 * DAMAGES (INCLUDING, BUT NOT LIMITED TO, PROCUREMENT OF SUBSTITUTE GOODS OR
 * SERVICES; LOSS OF USE, DATA, OR PROFITS; OR BUSINESS INTERRUPTION) HOWEVER
 * CAUSED AND ON ANY THEORY OF LIABILITY, WHETHER IN CONTRACT, STRICT LIABILITY,
 * OR TORT (INCLUDING NEGLIGENCE OR OTHERWISE) ARISING IN ANY WAY OUT OF THE USE
 * OF THIS SOFTWARE, EVEN IF ADVISED OF THE POSSIBILITY OF SUCH DAMAGE.
 */

/** Secret-key distribution (OpenFHE `HEStd_uniform | HEStd_error | HEStd_ternary`). */
export type HeDist = 'uniform' | 'error' | 'ternary';

/** Table level (OpenFHE `HEStd_{128,192,256}_{classic,quantum}`; `HEStd_NotSet` is deliberately not ported). */
export type HeLevel = '128_classic' | '192_classic' | '256_classic' | '128_quantum' | '192_quantum' | '256_quantum';

/** One table row: the largest tabulated log2 of the ciphertext modulus for a distribution, level and ring dimension. */
export interface HeStdRow {
  readonly dist: HeDist;
  readonly level: HeLevel;
  readonly ringDim: number;
  readonly maxLog2Q: number;
  /** True for ring dimensions 65536 and 131072, which are outside the 2018 standard table. */
  readonly extended: boolean;
}

/** Where the table came from. */
export const HE_STD_SOURCE = Object.freeze({
  repository: 'openfheorg/openfhe-development',
  commit: 'b59e1f291965f14fbee5172cd83a20f5b856204f',
  file: 'src/core/lib/lattice/stdlatticeparms.cpp',
  lines: '124-260',
  license: 'BSD-2-Clause',
});

/** Distributions in the table. */
export const HE_DISTS: readonly HeDist[] = Object.freeze(['uniform', 'error', 'ternary']);
/** Levels in the table. */
export const HE_LEVELS: readonly HeLevel[] = Object.freeze([
  '128_classic',
  '192_classic',
  '256_classic',
  '128_quantum',
  '192_quantum',
  '256_quantum',
]);

/** The 132 rows, verbatim from the source, in source order. */
export const HE_STD_TABLE: readonly HeStdRow[] = Object.freeze(
  (
    [
      { dist: 'uniform', level: '128_classic', ringDim: 1024, maxLog2Q: 29, extended: false }, // L124
      { dist: 'uniform', level: '192_classic', ringDim: 1024, maxLog2Q: 21, extended: false }, // L125
      { dist: 'uniform', level: '256_classic', ringDim: 1024, maxLog2Q: 16, extended: false }, // L126
      { dist: 'uniform', level: '128_classic', ringDim: 2048, maxLog2Q: 56, extended: false }, // L127
      { dist: 'uniform', level: '192_classic', ringDim: 2048, maxLog2Q: 39, extended: false }, // L128
      { dist: 'uniform', level: '256_classic', ringDim: 2048, maxLog2Q: 31, extended: false }, // L129
      { dist: 'uniform', level: '128_classic', ringDim: 4096, maxLog2Q: 111, extended: false }, // L130
      { dist: 'uniform', level: '192_classic', ringDim: 4096, maxLog2Q: 77, extended: false }, // L131
      { dist: 'uniform', level: '256_classic', ringDim: 4096, maxLog2Q: 60, extended: false }, // L132
      { dist: 'uniform', level: '128_classic', ringDim: 8192, maxLog2Q: 220, extended: false }, // L133
      { dist: 'uniform', level: '192_classic', ringDim: 8192, maxLog2Q: 154, extended: false }, // L134
      { dist: 'uniform', level: '256_classic', ringDim: 8192, maxLog2Q: 120, extended: false }, // L135
      { dist: 'uniform', level: '128_classic', ringDim: 16384, maxLog2Q: 440, extended: false }, // L136
      { dist: 'uniform', level: '192_classic', ringDim: 16384, maxLog2Q: 307, extended: false }, // L137
      { dist: 'uniform', level: '256_classic', ringDim: 16384, maxLog2Q: 239, extended: false }, // L138
      { dist: 'uniform', level: '128_classic', ringDim: 32768, maxLog2Q: 880, extended: false }, // L139
      { dist: 'uniform', level: '192_classic', ringDim: 32768, maxLog2Q: 612, extended: false }, // L140
      { dist: 'uniform', level: '256_classic', ringDim: 32768, maxLog2Q: 478, extended: false }, // L141
      { dist: 'error', level: '128_classic', ringDim: 1024, maxLog2Q: 29, extended: false }, // L143
      { dist: 'error', level: '192_classic', ringDim: 1024, maxLog2Q: 21, extended: false }, // L144
      { dist: 'error', level: '256_classic', ringDim: 1024, maxLog2Q: 16, extended: false }, // L145
      { dist: 'error', level: '128_classic', ringDim: 2048, maxLog2Q: 56, extended: false }, // L146
      { dist: 'error', level: '192_classic', ringDim: 2048, maxLog2Q: 39, extended: false }, // L147
      { dist: 'error', level: '256_classic', ringDim: 2048, maxLog2Q: 31, extended: false }, // L148
      { dist: 'error', level: '128_classic', ringDim: 4096, maxLog2Q: 111, extended: false }, // L149
      { dist: 'error', level: '192_classic', ringDim: 4096, maxLog2Q: 77, extended: false }, // L150
      { dist: 'error', level: '256_classic', ringDim: 4096, maxLog2Q: 60, extended: false }, // L151
      { dist: 'error', level: '128_classic', ringDim: 8192, maxLog2Q: 220, extended: false }, // L152
      { dist: 'error', level: '192_classic', ringDim: 8192, maxLog2Q: 154, extended: false }, // L153
      { dist: 'error', level: '256_classic', ringDim: 8192, maxLog2Q: 120, extended: false }, // L154
      { dist: 'error', level: '128_classic', ringDim: 16384, maxLog2Q: 440, extended: false }, // L155
      { dist: 'error', level: '192_classic', ringDim: 16384, maxLog2Q: 307, extended: false }, // L156
      { dist: 'error', level: '256_classic', ringDim: 16384, maxLog2Q: 239, extended: false }, // L157
      { dist: 'error', level: '128_classic', ringDim: 32768, maxLog2Q: 883, extended: false }, // L158
      { dist: 'error', level: '192_classic', ringDim: 32768, maxLog2Q: 613, extended: false }, // L159
      { dist: 'error', level: '256_classic', ringDim: 32768, maxLog2Q: 478, extended: false }, // L160
      { dist: 'error', level: '128_classic', ringDim: 65536, maxLog2Q: 1749, extended: true }, // L161
      { dist: 'error', level: '192_classic', ringDim: 65536, maxLog2Q: 1201, extended: true }, // L162
      { dist: 'error', level: '256_classic', ringDim: 65536, maxLog2Q: 931, extended: true }, // L163
      { dist: 'error', level: '128_classic', ringDim: 131072, maxLog2Q: 3525, extended: true }, // L164
      { dist: 'error', level: '192_classic', ringDim: 131072, maxLog2Q: 2413, extended: true }, // L165
      { dist: 'error', level: '256_classic', ringDim: 131072, maxLog2Q: 1868, extended: true }, // L166
      { dist: 'ternary', level: '128_classic', ringDim: 1024, maxLog2Q: 27, extended: false }, // L168
      { dist: 'ternary', level: '192_classic', ringDim: 1024, maxLog2Q: 19, extended: false }, // L169
      { dist: 'ternary', level: '256_classic', ringDim: 1024, maxLog2Q: 14, extended: false }, // L170
      { dist: 'ternary', level: '128_classic', ringDim: 2048, maxLog2Q: 54, extended: false }, // L171
      { dist: 'ternary', level: '192_classic', ringDim: 2048, maxLog2Q: 37, extended: false }, // L172
      { dist: 'ternary', level: '256_classic', ringDim: 2048, maxLog2Q: 29, extended: false }, // L173
      { dist: 'ternary', level: '128_classic', ringDim: 4096, maxLog2Q: 109, extended: false }, // L174
      { dist: 'ternary', level: '192_classic', ringDim: 4096, maxLog2Q: 75, extended: false }, // L175
      { dist: 'ternary', level: '256_classic', ringDim: 4096, maxLog2Q: 58, extended: false }, // L176
      { dist: 'ternary', level: '128_classic', ringDim: 8192, maxLog2Q: 218, extended: false }, // L177
      { dist: 'ternary', level: '192_classic', ringDim: 8192, maxLog2Q: 152, extended: false }, // L178
      { dist: 'ternary', level: '256_classic', ringDim: 8192, maxLog2Q: 118, extended: false }, // L179
      { dist: 'ternary', level: '128_classic', ringDim: 16384, maxLog2Q: 438, extended: false }, // L180
      { dist: 'ternary', level: '192_classic', ringDim: 16384, maxLog2Q: 305, extended: false }, // L181
      { dist: 'ternary', level: '256_classic', ringDim: 16384, maxLog2Q: 237, extended: false }, // L182
      { dist: 'ternary', level: '128_classic', ringDim: 32768, maxLog2Q: 881, extended: false }, // L183
      { dist: 'ternary', level: '192_classic', ringDim: 32768, maxLog2Q: 611, extended: false }, // L184
      { dist: 'ternary', level: '256_classic', ringDim: 32768, maxLog2Q: 476, extended: false }, // L185
      { dist: 'ternary', level: '128_classic', ringDim: 65536, maxLog2Q: 1747, extended: true }, // L186
      { dist: 'ternary', level: '192_classic', ringDim: 65536, maxLog2Q: 1199, extended: true }, // L187
      { dist: 'ternary', level: '256_classic', ringDim: 65536, maxLog2Q: 929, extended: true }, // L188
      { dist: 'ternary', level: '128_classic', ringDim: 131072, maxLog2Q: 3523, extended: true }, // L189
      { dist: 'ternary', level: '192_classic', ringDim: 131072, maxLog2Q: 2411, extended: true }, // L190
      { dist: 'ternary', level: '256_classic', ringDim: 131072, maxLog2Q: 1866, extended: true }, // L191
      { dist: 'uniform', level: '128_quantum', ringDim: 1024, maxLog2Q: 27, extended: false }, // L193
      { dist: 'uniform', level: '192_quantum', ringDim: 1024, maxLog2Q: 19, extended: false }, // L194
      { dist: 'uniform', level: '256_quantum', ringDim: 1024, maxLog2Q: 15, extended: false }, // L195
      { dist: 'uniform', level: '128_quantum', ringDim: 2048, maxLog2Q: 53, extended: false }, // L196
      { dist: 'uniform', level: '192_quantum', ringDim: 2048, maxLog2Q: 37, extended: false }, // L197
      { dist: 'uniform', level: '256_quantum', ringDim: 2048, maxLog2Q: 29, extended: false }, // L198
      { dist: 'uniform', level: '128_quantum', ringDim: 4096, maxLog2Q: 103, extended: false }, // L199
      { dist: 'uniform', level: '192_quantum', ringDim: 4096, maxLog2Q: 72, extended: false }, // L200
      { dist: 'uniform', level: '256_quantum', ringDim: 4096, maxLog2Q: 56, extended: false }, // L201
      { dist: 'uniform', level: '128_quantum', ringDim: 8192, maxLog2Q: 206, extended: false }, // L202
      { dist: 'uniform', level: '192_quantum', ringDim: 8192, maxLog2Q: 143, extended: false }, // L203
      { dist: 'uniform', level: '256_quantum', ringDim: 8192, maxLog2Q: 111, extended: false }, // L204
      { dist: 'uniform', level: '128_quantum', ringDim: 16384, maxLog2Q: 413, extended: false }, // L205
      { dist: 'uniform', level: '192_quantum', ringDim: 16384, maxLog2Q: 286, extended: false }, // L206
      { dist: 'uniform', level: '256_quantum', ringDim: 16384, maxLog2Q: 222, extended: false }, // L207
      { dist: 'uniform', level: '128_quantum', ringDim: 32768, maxLog2Q: 829, extended: false }, // L208
      { dist: 'uniform', level: '192_quantum', ringDim: 32768, maxLog2Q: 573, extended: false }, // L209
      { dist: 'uniform', level: '256_quantum', ringDim: 32768, maxLog2Q: 445, extended: false }, // L210
      { dist: 'error', level: '128_quantum', ringDim: 1024, maxLog2Q: 27, extended: false }, // L212
      { dist: 'error', level: '192_quantum', ringDim: 1024, maxLog2Q: 19, extended: false }, // L213
      { dist: 'error', level: '256_quantum', ringDim: 1024, maxLog2Q: 15, extended: false }, // L214
      { dist: 'error', level: '128_quantum', ringDim: 2048, maxLog2Q: 53, extended: false }, // L215
      { dist: 'error', level: '192_quantum', ringDim: 2048, maxLog2Q: 37, extended: false }, // L216
      { dist: 'error', level: '256_quantum', ringDim: 2048, maxLog2Q: 29, extended: false }, // L217
      { dist: 'error', level: '128_quantum', ringDim: 4096, maxLog2Q: 103, extended: false }, // L218
      { dist: 'error', level: '192_quantum', ringDim: 4096, maxLog2Q: 72, extended: false }, // L219
      { dist: 'error', level: '256_quantum', ringDim: 4096, maxLog2Q: 56, extended: false }, // L220
      { dist: 'error', level: '128_quantum', ringDim: 8192, maxLog2Q: 206, extended: false }, // L221
      { dist: 'error', level: '192_quantum', ringDim: 8192, maxLog2Q: 143, extended: false }, // L222
      { dist: 'error', level: '256_quantum', ringDim: 8192, maxLog2Q: 111, extended: false }, // L223
      { dist: 'error', level: '128_quantum', ringDim: 16384, maxLog2Q: 413, extended: false }, // L224
      { dist: 'error', level: '192_quantum', ringDim: 16384, maxLog2Q: 286, extended: false }, // L225
      { dist: 'error', level: '256_quantum', ringDim: 16384, maxLog2Q: 222, extended: false }, // L226
      { dist: 'error', level: '128_quantum', ringDim: 32768, maxLog2Q: 829, extended: false }, // L227
      { dist: 'error', level: '192_quantum', ringDim: 32768, maxLog2Q: 573, extended: false }, // L228
      { dist: 'error', level: '256_quantum', ringDim: 32768, maxLog2Q: 445, extended: false }, // L229
      { dist: 'error', level: '128_quantum', ringDim: 65536, maxLog2Q: 1665, extended: true }, // L230
      { dist: 'error', level: '192_quantum', ringDim: 65536, maxLog2Q: 1147, extended: true }, // L231
      { dist: 'error', level: '256_quantum', ringDim: 65536, maxLog2Q: 890, extended: true }, // L232
      { dist: 'error', level: '128_quantum', ringDim: 131072, maxLog2Q: 3351, extended: true }, // L233
      { dist: 'error', level: '192_quantum', ringDim: 131072, maxLog2Q: 2304, extended: true }, // L234
      { dist: 'error', level: '256_quantum', ringDim: 131072, maxLog2Q: 1786, extended: true }, // L235
      { dist: 'ternary', level: '128_quantum', ringDim: 1024, maxLog2Q: 25, extended: false }, // L237
      { dist: 'ternary', level: '192_quantum', ringDim: 1024, maxLog2Q: 17, extended: false }, // L238
      { dist: 'ternary', level: '256_quantum', ringDim: 1024, maxLog2Q: 13, extended: false }, // L239
      { dist: 'ternary', level: '128_quantum', ringDim: 2048, maxLog2Q: 51, extended: false }, // L240
      { dist: 'ternary', level: '192_quantum', ringDim: 2048, maxLog2Q: 35, extended: false }, // L241
      { dist: 'ternary', level: '256_quantum', ringDim: 2048, maxLog2Q: 27, extended: false }, // L242
      { dist: 'ternary', level: '128_quantum', ringDim: 4096, maxLog2Q: 101, extended: false }, // L243
      { dist: 'ternary', level: '192_quantum', ringDim: 4096, maxLog2Q: 70, extended: false }, // L244
      { dist: 'ternary', level: '256_quantum', ringDim: 4096, maxLog2Q: 54, extended: false }, // L245
      { dist: 'ternary', level: '128_quantum', ringDim: 8192, maxLog2Q: 202, extended: false }, // L246
      { dist: 'ternary', level: '192_quantum', ringDim: 8192, maxLog2Q: 141, extended: false }, // L247
      { dist: 'ternary', level: '256_quantum', ringDim: 8192, maxLog2Q: 109, extended: false }, // L248
      { dist: 'ternary', level: '128_quantum', ringDim: 16384, maxLog2Q: 411, extended: false }, // L249
      { dist: 'ternary', level: '192_quantum', ringDim: 16384, maxLog2Q: 284, extended: false }, // L250
      { dist: 'ternary', level: '256_quantum', ringDim: 16384, maxLog2Q: 220, extended: false }, // L251
      { dist: 'ternary', level: '128_quantum', ringDim: 32768, maxLog2Q: 827, extended: false }, // L252
      { dist: 'ternary', level: '192_quantum', ringDim: 32768, maxLog2Q: 571, extended: false }, // L253
      { dist: 'ternary', level: '256_quantum', ringDim: 32768, maxLog2Q: 443, extended: false }, // L254
      { dist: 'ternary', level: '128_quantum', ringDim: 65536, maxLog2Q: 1663, extended: true }, // L255
      { dist: 'ternary', level: '192_quantum', ringDim: 65536, maxLog2Q: 1145, extended: true }, // L256
      { dist: 'ternary', level: '256_quantum', ringDim: 65536, maxLog2Q: 888, extended: true }, // L257
      { dist: 'ternary', level: '128_quantum', ringDim: 131072, maxLog2Q: 3348, extended: true }, // L258
      { dist: 'ternary', level: '192_quantum', ringDim: 131072, maxLog2Q: 2301, extended: true }, // L259
      { dist: 'ternary', level: '256_quantum', ringDim: 131072, maxLog2Q: 1784, extended: true }, // L260
    ] as const satisfies readonly HeStdRow[]
  ).map((r) => Object.freeze({ ...r })),
);

/** Lookup options. */
export interface HeLookupOptions {
  /** Also use the `extended` rows (ring dimensions 65536 and 131072). Default false. */
  readonly allowExtended?: boolean;
}

/** Declared parameters to check. */
export interface HeParams {
  readonly dist: HeDist;
  readonly level: HeLevel;
  readonly ringDim: number;
  readonly log2q: number;
}

/** Result of {@link checkParams}. Text never describes the parameters as giving any protection. */
export type HeCheckResult =
  | { readonly ok: true; readonly maxLog2Q: number; readonly note: string }
  | { readonly ok: false; readonly reason: string };

const WITHIN =
  'within the 2018 standard table bound under the stated assumptions (table lookup only, not an estimate)';

/** Rows per `dist|level`, sorted by ring dimension (source order already is). */
const SERIES: ReadonlyMap<string, readonly HeStdRow[]> = (() => {
  const m = new Map<string, HeStdRow[]>();
  for (const r of HE_STD_TABLE) {
    const k = `${r.dist}|${r.level}`;
    const list = m.get(k) ?? [];
    list.push(r);
    m.set(k, list);
  }
  return m;
})();

/**
 * True only for an own data property `allowExtended: true`. Inherited values (a polluted `Object.prototype`, a
 * prototype chain) and accessors are not read, and a hostile proxy that throws means "not opted in".
 */
function extendedAllowed(opts: unknown): boolean {
  if (typeof opts !== 'object' || opts === null) return false;
  try {
    return Object.getOwnPropertyDescriptor(opts, 'allowExtended')?.value === true;
  } catch {
    return false;
  }
}

function series(dist: unknown, level: unknown, opts: HeLookupOptions | undefined): readonly HeStdRow[] | null {
  if (typeof dist !== 'string' || typeof level !== 'string') return null;
  const rows = SERIES.get(`${dist}|${level}`);
  if (rows === undefined) return null;
  return extendedAllowed(opts) ? rows : rows.filter((r) => !r.extended);
}

function isPositiveInt(n: unknown): n is number {
  return typeof n === 'number' && Number.isSafeInteger(n) && n > 0;
}

function isPowerOfTwo(n: unknown): n is number {
  return isPositiveInt(n) && n <= 2 ** 30 && (n & (n - 1)) === 0;
}

/**
 * Largest tabulated log2 q for a distribution, level and ring dimension, or `null` when the table has no such row
 * (unknown distribution or level, untabulated ring dimension, or an `extended` row without `allowExtended`).
 */
export function maxLog2Q(dist: HeDist, level: HeLevel, ringDim: number, opts?: HeLookupOptions): number | null {
  const rows = series(dist, level, opts);
  if (rows === null || !isPositiveInt(ringDim)) return null;
  return rows.find((r) => r.ringDim === ringDim)?.maxLog2Q ?? null;
}

/**
 * Smallest tabulated ring dimension whose bound is at least `log2q`, or `null` when `log2q` is not a positive
 * integer, exceeds every usable row, or the distribution or level is unknown. Unlike OpenFHE this never returns an
 * untabulated "twice the largest" value.
 */
export function minRingDim(dist: HeDist, level: HeLevel, log2q: number, opts?: HeLookupOptions): number | null {
  const rows = series(dist, level, opts);
  if (rows === null || !isPositiveInt(log2q)) return null;
  return rows.find((r) => log2q <= r.maxLog2Q)?.ringDim ?? null;
}

/**
 * Checks declared parameters against the table. `ok: true` only means the declared log2 q is at most the tabulated
 * bound for that row; every other case returns a reason.
 */
export function checkParams(params: HeParams, opts?: HeLookupOptions): HeCheckResult {
  if (typeof params !== 'object' || params === null) return { ok: false, reason: 'parameters must be an object' };
  let dist: unknown;
  let level: unknown;
  let ringDim: unknown;
  let log2q: unknown;
  try {
    ({ dist, level, ringDim, log2q } = params); // each field read once; a throwing accessor or proxy fails closed
  } catch {
    return { ok: false, reason: 'parameters could not be read' };
  }
  if (typeof dist !== 'string' || !(HE_DISTS as readonly string[]).includes(dist)) {
    return { ok: false, reason: 'unknown secret distribution' };
  }
  if (typeof level !== 'string' || !(HE_LEVELS as readonly string[]).includes(level)) {
    return { ok: false, reason: 'unknown level' };
  }
  if (!isPowerOfTwo(ringDim)) return { ok: false, reason: 'ring dimension must be a power of two' };
  if (!isPositiveInt(log2q)) return { ok: false, reason: 'log2 q must be a positive integer' };
  const row = HE_STD_TABLE.find((r) => r.dist === dist && r.level === level && r.ringDim === ringDim);
  if (row === undefined) return { ok: false, reason: 'ring dimension has no row in the table for this distribution and level' };
  if (row.extended && !extendedAllowed(opts)) {
    return { ok: false, reason: 'ring dimension is outside the 2018 standard table (extended row; not opted in)' };
  }
  if (log2q > row.maxLog2Q) {
    return { ok: false, reason: `log2 q ${log2q} exceeds the table bound ${row.maxLog2Q} for this row` };
  }
  return { ok: true, maxLog2Q: row.maxLog2Q, note: WITHIN };
}
