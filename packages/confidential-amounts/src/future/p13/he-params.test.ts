import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import fc from 'fast-check';
import { findForbiddenWording } from '../../copy.js';
import {
  HE_DISTS,
  HE_LEVELS,
  HE_STD_SOURCE,
  HE_STD_TABLE,
  checkParams,
  maxLog2Q,
  minRingDim,
  type HeDist,
  type HeLevel,
  type HeParams,
} from './he-params.js';

const DIMS = [1024, 2048, 4096, 8192, 16384, 32768, 65536, 131072] as const;
const EXT = { allowExtended: true } as const;

/**
 * Independent grid copy of the same source (openfhe-development b59e1f2, stdlatticeparms.cpp 124-260), laid out by
 * ring dimension as in the evaluation record; `null` = no row in the source.
 */
const GRID: Record<HeLevel, Record<HeDist, readonly (number | null)[]>> = {
  '128_classic': {
    uniform: [29, 56, 111, 220, 440, 880, null, null],
    error: [29, 56, 111, 220, 440, 883, 1749, 3525],
    ternary: [27, 54, 109, 218, 438, 881, 1747, 3523],
  },
  '192_classic': {
    uniform: [21, 39, 77, 154, 307, 612, null, null],
    error: [21, 39, 77, 154, 307, 613, 1201, 2413],
    ternary: [19, 37, 75, 152, 305, 611, 1199, 2411],
  },
  '256_classic': {
    uniform: [16, 31, 60, 120, 239, 478, null, null],
    error: [16, 31, 60, 120, 239, 478, 931, 1868],
    ternary: [14, 29, 58, 118, 237, 476, 929, 1866],
  },
  '128_quantum': {
    uniform: [27, 53, 103, 206, 413, 829, null, null],
    error: [27, 53, 103, 206, 413, 829, 1665, 3351],
    ternary: [25, 51, 101, 202, 411, 827, 1663, 3348],
  },
  '192_quantum': {
    uniform: [19, 37, 72, 143, 286, 573, null, null],
    error: [19, 37, 72, 143, 286, 573, 1147, 2304],
    ternary: [17, 35, 70, 141, 284, 571, 1145, 2301],
  },
  '256_quantum': {
    uniform: [15, 29, 56, 111, 222, 445, null, null],
    error: [15, 29, 56, 111, 222, 445, 890, 1786],
    ternary: [13, 27, 54, 109, 220, 443, 888, 1784],
  },
};

const series = (d: HeDist, l: HeLevel) => HE_STD_TABLE.filter((r) => r.dist === d && r.level === l);
const BANNED_REASON = /secure|private|anonymous|anonymity|safe/i;

describe('P13 HE-standard table copy', () => {
  it('has 132 frozen rows with recorded provenance', () => {
    expect(HE_STD_TABLE).toHaveLength(132);
    expect(Object.isFrozen(HE_STD_TABLE)).toBe(true);
    expect(HE_STD_TABLE.every((r) => Object.isFrozen(r))).toBe(true);
    expect(HE_STD_SOURCE.commit).toBe('b59e1f291965f14fbee5172cd83a20f5b856204f');
    expect(new Set(HE_STD_TABLE.map((r) => `${r.dist}|${r.level}|${r.ringDim}`)).size).toBe(132);
  });

  it('(1) every row equals the independent grid, and the grid has no extra cells', () => {
    let cells = 0;
    for (const l of HE_LEVELS) {
      for (const d of HE_DISTS) {
        DIMS.forEach((n, i) => {
          const want = GRID[l][d][i] ?? null;
          if (want !== null) cells++;
          expect(maxLog2Q(d, l, n, EXT), `${d}/${l}/${n}`).toBe(want);
        });
      }
    }
    expect(cells).toBe(132);
  });

  it('flags exactly the 65536 and 131072 rows as extended (error and ternary only)', () => {
    const ext = HE_STD_TABLE.filter((r) => r.extended);
    expect(ext).toHaveLength(24);
    expect(ext.every((r) => r.ringDim >= 65536 && r.dist !== 'uniform')).toBe(true);
    expect(HE_STD_TABLE.filter((r) => !r.extended).every((r) => r.ringDim <= 32768)).toBe(true);
  });

  it('(2) ring dimensions double and (3) bounds strictly increase within each series', () => {
    for (const d of HE_DISTS) {
      for (const l of HE_LEVELS) {
        const s = series(d, l);
        expect(s[0]?.ringDim).toBe(1024);
        for (let i = 1; i < s.length; i++) {
          expect(s[i]!.ringDim).toBe(2 * s[i - 1]!.ringDim);
          expect(s[i]!.maxLog2Q).toBeGreaterThan(s[i - 1]!.maxLog2Q);
        }
      }
    }
  });

  it('(4) 128 > 192 > 256 and (5) quantum <= classic for every distribution and ring dimension', () => {
    for (const d of HE_DISTS) {
      for (const n of DIMS) {
        for (const c of ['classic', 'quantum'] as const) {
          const [a, b, z] = (['128', '192', '256'] as const).map((s) => maxLog2Q(d, `${s}_${c}`, n, EXT));
          if (a === null) continue;
          expect(a).toBeGreaterThan(b!);
          expect(b).toBeGreaterThan(z!);
        }
        for (const s of ['128', '192', '256'] as const) {
          const q = maxLog2Q(d, `${s}_quantum`, n, EXT);
          if (q === null) continue;
          expect(q).toBeLessThanOrEqual(maxLog2Q(d, `${s}_classic`, n, EXT)!);
        }
      }
    }
  });

  it('(6) ternary <= error everywhere; the uniform/128_classic/32768 source quirk is copied as is', () => {
    for (const l of HE_LEVELS) {
      for (const n of DIMS) expect(maxLog2Q('ternary', l, n, EXT)!).toBeLessThanOrEqual(maxLog2Q('error', l, n, EXT)!);
    }
    expect(maxLog2Q('uniform', '128_classic', 32768)).toBe(880);
    expect(maxLog2Q('ternary', '128_classic', 32768)).toBe(881);
    expect(maxLog2Q('error', '128_classic', 32768)).toBe(883);
  });
});

describe('P13 HE-standard lookups', () => {
  it('(7) matches the OpenFHE UnitTestLatticeParams edge cases', () => {
    const q = maxLog2Q('ternary', '128_classic', 4096);
    expect(q).toBe(109);
    expect(minRingDim('ternary', '128_classic', 109)).toBe(4096);
    expect(minRingDim('ternary', '128_classic', 108)).toBe(4096);
    expect(minRingDim('ternary', '128_classic', 110)).toBe(8192);
    expect(minRingDim('ternary', '128_classic', 1)).toBe(1024);
  });

  it('(8) returns null, not 0 or a doubled fallback, outside the table', () => {
    expect(maxLog2Q('error', '128_classic', 512)).toBeNull();
    expect(maxLog2Q('error', '128_classic', 3000)).toBeNull();
    expect(maxLog2Q('error', '128_classic', 262144, EXT)).toBeNull();
    expect(maxLog2Q('uniform', '128_classic', 65536, EXT)).toBeNull();
    expect(maxLog2Q('error', '128_classic', 0)).toBeNull();
    expect(maxLog2Q('error', '128_classic', 1.5)).toBeNull();
    expect(minRingDim('ternary', '128_classic', 882)).toBeNull();
    expect(minRingDim('ternary', '128_classic', 3524, EXT)).toBeNull();
    expect(minRingDim('uniform', '128_classic', 881, EXT)).toBeNull();
    for (const bad of [0, -1, 1.5, Number.NaN, Infinity]) expect(minRingDim('error', '128_classic', bad)).toBeNull();
    expect(maxLog2Q('gaussian' as HeDist, '128_classic', 1024)).toBeNull();
    expect(maxLog2Q('error', 'NotSet' as HeLevel, 1024)).toBeNull();
    expect(minRingDim(null as unknown as HeDist, '128_classic', 10)).toBeNull();
    expect(minRingDim('error', 7 as unknown as HeLevel, 10)).toBeNull();
    expect(maxLog2Q('__proto__' as HeDist, 'constructor' as HeLevel, 1024)).toBeNull();
  });

  it('treats extended rows as outside the table unless the caller opts in', () => {
    expect(maxLog2Q('error', '128_classic', 65536)).toBeNull();
    expect(maxLog2Q('error', '128_classic', 65536, EXT)).toBe(1749);
    expect(maxLog2Q('error', '128_classic', 65536, { allowExtended: false })).toBeNull();
    expect(minRingDim('error', '128_classic', 884)).toBeNull();
    expect(minRingDim('error', '128_classic', 884, EXT)).toBe(65536);
  });

  it('minRingDim agrees with maxLog2Q (property)', () => {
    fc.assert(
      fc.property(
        fc.constantFrom(...HE_DISTS),
        fc.constantFrom(...HE_LEVELS),
        fc.integer({ min: 1, max: 4000 }),
        fc.boolean(),
        (d, l, q, allowExtended) => {
          const n = minRingDim(d, l, q, { allowExtended });
          if (n === null) {
            const s = series(d, l).filter((r) => allowExtended || !r.extended);
            expect(q).toBeGreaterThan(s.at(-1)!.maxLog2Q);
            return;
          }
          expect(maxLog2Q(d, l, n, { allowExtended })!).toBeGreaterThanOrEqual(q);
          if (n > 1024) expect(maxLog2Q(d, l, n / 2, { allowExtended })!).toBeLessThan(q);
        },
      ),
    );
  });
});

describe('P13 HE-standard checkParams', () => {
  const ok: HeParams = { dist: 'ternary', level: '128_classic', ringDim: 4096, log2q: 109 };

  it('accepts a value at the bound and reports the table wording', () => {
    const r = checkParams(ok);
    expect(r).toMatchObject({ ok: true, maxLog2Q: 109 });
    expect(r.ok && r.note).toContain('within the 2018 standard table bound under the stated assumptions');
    expect(checkParams({ ...ok, log2q: 1 }).ok).toBe(true);
  });

  it('refuses inputs with a reason', () => {
    const cases: [unknown, RegExp][] = [
      [null, /object/],
      ['x', /object/],
      [{ ...ok, dist: 'gaussian' }, /distribution/],
      [{ ...ok, dist: 1 }, /distribution/],
      [{ ...ok, level: 'NotSet' }, /level/],
      [{ ...ok, level: undefined }, /level/],
      [{ ...ok, ringDim: 3000 }, /power of two/],
      [{ ...ok, ringDim: 0 }, /power of two/],
      [{ ...ok, ringDim: -1024 }, /power of two/],
      [{ ...ok, ringDim: 4096.5 }, /power of two/],
      [{ ...ok, ringDim: '4096' }, /power of two/],
      [{ ...ok, ringDim: 2 ** 31 }, /power of two/],
      [{ ...ok, log2q: 0 }, /positive integer/],
      [{ ...ok, log2q: 10.5 }, /positive integer/],
      [{ ...ok, log2q: Number.NaN }, /positive integer/],
      [{ ...ok, ringDim: 512 }, /no row/],
      [{ ...ok, ringDim: 262144 }, /no row/],
      [{ ...ok, dist: 'uniform', ringDim: 65536 }, /no row/],
      [{ ...ok, log2q: 110 }, /exceeds the table bound 109/],
      [{ ...ok, ringDim: 65536, log2q: 100 }, /outside the 2018 standard table/],
    ];
    for (const [input, re] of cases) {
      const r = checkParams(input as HeParams);
      expect(r.ok, JSON.stringify(input)).toBe(false);
      if (!r.ok) expect(r.reason).toMatch(re);
    }
  });

  it('accepts extended rows only with allowExtended', () => {
    const p: HeParams = { dist: 'error', level: '256_quantum', ringDim: 131072, log2q: 1786 };
    expect(checkParams(p).ok).toBe(false);
    expect(checkParams(p, EXT)).toMatchObject({ ok: true, maxLog2Q: 1786 });
    expect(checkParams({ ...p, log2q: 1787 }, EXT).ok).toBe(false);
  });

  it('never uses protection wording in any result text', () => {
    const texts = new Set<string>();
    for (const r of HE_STD_TABLE) {
      for (const log2q of [r.maxLog2Q, r.maxLog2Q + 1]) {
        for (const opts of [undefined, EXT]) {
          const res = checkParams({ dist: r.dist, level: r.level, ringDim: r.ringDim, log2q }, opts);
          texts.add(res.ok ? res.note : res.reason.replace(/\d+/g, 'N'));
        }
      }
    }
    for (const bad of [null, { dist: 'x' }, { ...ok, level: 'x' }, { ...ok, ringDim: 3 }, { ...ok, log2q: -1 }, { ...ok, ringDim: 512 }]) {
      const res = checkParams(bad as HeParams);
      if (!res.ok) texts.add(res.reason);
    }
    expect(texts.size).toBeGreaterThanOrEqual(8);
    for (const t of texts) {
      expect(findForbiddenWording(t), t).toBeNull();
      expect(BANNED_REASON.test(t), t).toBe(false);
    }
  });
});

describe('P13 HE-standard boundary', () => {
  it('(9) the module has no imports at all (no network, fs or SDK)', () => {
    const src = readFileSync(join(dirname(fileURLToPath(import.meta.url)), 'he-params.ts'), 'utf8');
    expect(src).not.toMatch(/^\s*import\b/m);
    expect(src).not.toMatch(/\brequire\s*\(|\bimport\s*\(|node:|\bfetch\s*\(/);
    expect(src).toContain('Copyright (c) 2014-2022, NJIT, Duality Technologies Inc. and other contributors');
    expect(src).toContain('THIS SOFTWARE IS PROVIDED BY THE COPYRIGHT HOLDERS AND CONTRIBUTORS "AS IS"');
  });
});
