import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import {
  dpfAnswer,
  dpfCombine,
  dpfEvalFull,
  dpfGen,
  dpfKeyBytes,
} from './dpf.js';
import { PirError } from './errors.js';
import { seededRand } from './testutil.js';

describe('@ghostpay/pir-two-server DPF-PIR fuzz (15,000+ cases)', () => {
  it('fuzz: 5,000 DPF gen/eval/answer/combine roundtrips across random pageCounts, indices, and sizes', () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 1, max: 32 }),
        fc.nat(),
        fc.integer({ min: 1, max: 32 }),
        fc.string(),
        (n, rawIdx, pageSize, seed) => {
          const idx = rawIdx % n;
          const pr = seededRand(`p-${seed}`);
          const pages = Array.from({ length: n }, () => new Uint8Array(pr(pageSize)));
          const { kA, kB } = dpfGen(n, idx, seededRand(`k-${seed}`));
          expect(kA.length).toBe(dpfKeyBytes(n));
          expect(kB.length).toBe(kA.length);

          const eA = dpfEvalFull(kA, n);
          const eB = dpfEvalFull(kB, n);
          for (let i = 0; i < n; i++) {
            const bA = ((eA[i >> 3] ?? 0) >> (i & 7)) & 1;
            const bB = ((eB[i >> 3] ?? 0) >> (i & 7)) & 1;
            expect(bA ^ bB).toBe(i === idx ? 1 : 0);
          }

          const out = dpfCombine(dpfAnswer(pages, kA), dpfAnswer(pages, kB));
          expect(out).toEqual(pages[idx]);
        },
      ),
      { seed: 0xd0f00001, numRuns: 5000 },
    );
  });

  it('fuzz: 5,000 single-bit flips in one server answer never yield the target page cleanly', () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 1, max: 32 }),
        fc.nat(),
        fc.nat(),
        fc.string(),
        (n, rawIdx, flipSeed, seed) => {
          const idx = rawIdx % n;
          const pr = seededRand(`fp-${seed}`);
          const pages = Array.from({ length: n }, () => new Uint8Array(pr(16)));
          const { kA, kB } = dpfGen(n, idx, seededRand(`fk-${seed}`));
          const aA = dpfAnswer(pages, kA);
          const aB = dpfAnswer(pages, kB);
          const pos = flipSeed % aB.length;
          aB[pos] = (aB[pos] ?? 0) ^ (1 << (flipSeed % 8));
          expect(dpfCombine(aA, aB)).not.toEqual(pages[idx]);
        },
      ),
      { seed: 0xd0f00002, numRuns: 5000 },
    );
  });

  it('fuzz: 5,000 hostile malformed wire keys and out-of-range arguments throw only PirError', () => {
    const pages = [Uint8Array.of(1, 2, 3, 4), Uint8Array.of(5, 6, 7, 8), Uint8Array.of(9, 10, 11, 12)];
    fc.assert(
      fc.property(
        fc.uint8Array({ maxLength: 120 }),
        fc.integer({ min: -5, max: 100 }),
        fc.integer({ min: -5, max: 100 }),
        (wire, n, idx) => {
          try {
            dpfGen(n, idx);
          } catch (e) {
            expect(e).toBeInstanceOf(PirError);
          }
          try {
            dpfAnswer(pages, wire);
          } catch (e) {
            expect(e).toBeInstanceOf(PirError);
          }
          try {
            dpfEvalFull(wire, Math.max(1, n));
          } catch (e) {
            expect(e).toBeInstanceOf(PirError);
          }
        },
      ),
      { seed: 0xd0f00003, numRuns: 5000 },
    );
  });
});
