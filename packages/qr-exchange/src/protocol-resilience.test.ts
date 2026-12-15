/**
 * GP-QR-OPTICAL-FINAL lane B: resilience simulation of display schedules for the existing GPQ1 wire protocol.
 * Seeded and deterministic. Fast tier: 600 trials per cell. QR_PROTO_FULL=1: 10,000 trials per cell and
 * docs/handoffs/GP-QR-OPTICAL-FINAL/evidence/protocol/resilience-results.json.
 * See docs/handoffs/GP-QR-OPTICAL-FINAL/RESILIENCE_RESEARCH.md for what the numbers do and do not show.
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { Assembler } from './assembler.js';
import { encodeMultipart } from './multipart.js';
import { FULL, Rng, patternBytes } from './protocol-model.testutil.js';
import {
  STRATEGIES,
  STRATEGY_NOTES,
  couponSlots,
  expectedCyclesIid,
  loopSlotBounds,
  lowerBoundSlots,
  runCell,
  runTrial,
} from './protocol-resilience.testutil.js';
import type { CellResult, LossModel, Strategy } from './protocol-resilience.testutil.js';

const SEED = Number(process.env['QR_PROTO_SEED'] ?? 0x7e51) >>> 0;
const TRIALS = FULL ? 10_000 : 600;
const NS = [4, 16, 55, 64] as const;
const PS = [0, 0.1, 0.3, 0.5] as const;
const EVIDENCE_DIR = fileURLToPath(new URL('../../../docs/handoffs/GP-QR-OPTICAL-FINAL/evidence/protocol/', import.meta.url));

/** payload sizes that give exactly n frames at the default 400 chars per frame (README capacity table) */
const PAYLOAD_FOR_N: Readonly<Record<number, number>> = { 4: 1100, 16: 4800, 55: 16384, 64: 32768 };

const cellSeed = (n: number, s: Strategy, tag: number): number => (SEED ^ Math.imul(n, 0x9e3779b1) ^ Math.imul(STRATEGIES.indexOf(s) + 1, 0x85ebca6b) ^ tag) >>> 0;

interface IidCell extends CellResult {
  readonly p: number;
  readonly theory: { readonly expectedCycles: number; readonly slotsLo: number; readonly slotsHi: number; readonly couponSlots: number; readonly lowerBound: number };
}
const iid: IidCell[] = [];
const burst: (CellResult & { p: number; meanBurst: number })[] = [];
const periodic: (CellResult & { period: number; periodDividesN: boolean })[] = [];

describe(`display-schedule simulation (${FULL ? 'FULL' : 'fast'} tier, ${String(TRIALS)} trials per cell)`, () => {
  it('the frame counts used for n = 4, 16, 55, 64 are what the real encoder produces for those payload sizes', () => {
    for (const n of NS) {
      expect(encodeMultipart(patternBytes(PAYLOAD_FOR_N[n] as number))).toHaveLength(n);
    }
  });

  it('is deterministic for a given seed', () => {
    const a = runCell(1234, 16, 'shuffleCycle', { kind: 'iid', p: 0.3 }, 50, 10_000);
    const b = runCell(1234, 16, 'shuffleCycle', { kind: 'iid', p: 0.3 }, 50, 10_000);
    expect(a).toEqual(b);
    expect(runCell(1235, 16, 'shuffleCycle', { kind: 'iid', p: 0.3 }, 50, 10_000)).not.toEqual(a);
  });

  it('iid loss: every strategy respects the n/(1-p) floor; loops sit inside the closed-form bounds; random display equals n H_n/(1-p)', () => {
    for (const n of NS) {
      for (const p of PS) {
        const bounds = loopSlotBounds(n, p);
        const theory = { expectedCycles: expectedCyclesIid(n, p), slotsLo: bounds.lo, slotsHi: bounds.hi, couponSlots: couponSlots(n, p), lowerBound: lowerBoundSlots(n, p) };
        for (const s of STRATEGIES) {
          const cell = runCell(cellSeed(n, s, Math.round(p * 1000)), n, s, { kind: 'iid', p }, TRIALS, 400 * n);
          iid.push({ ...cell, p, theory });
          expect(cell.completionRate, `${s} n=${String(n)} p=${String(p)}`).toBe(1);
          expect(cell.meanSlots, `${s} n=${String(n)} p=${String(p)} floor`).toBeGreaterThanOrEqual(theory.lowerBound - 5 * cell.stderrSlots);
          if (s === 'loop' || s === 'loopRotate') {
            // a cyclic relabeling of an iid process: the same distribution as a receiver that joins at slot 0
            expect(cell.meanSlots, `${s} n=${String(n)} p=${String(p)} lo`).toBeGreaterThanOrEqual(bounds.lo - 5 * cell.stderrSlots);
            expect(cell.meanSlots, `${s} n=${String(n)} p=${String(p)} hi`).toBeLessThanOrEqual(bounds.hi + 5 * cell.stderrSlots);
          }
          if (s === 'shuffleCycle' || s === 'loopRandomOffset') {
            // joining mid-cycle forfeits at most the head of the first permutation: <= n extra slots on average
            expect(cell.meanSlots).toBeGreaterThanOrEqual(bounds.lo - 5 * cell.stderrSlots);
            expect(cell.meanSlots).toBeLessThanOrEqual(bounds.hi + n + 5 * cell.stderrSlots);
          }
          if (s === 'randomWithReplacement') {
            expect(Math.abs(cell.meanSlots - theory.couponSlots), `coupon n=${String(n)} p=${String(p)}`).toBeLessThanOrEqual(5 * cell.stderrSlots + 1e-9);
          }
        }
      }
    }
  });

  it('lossless channel: a loop completes in exactly n slots whatever the join position; shuffling and doubling cost more', () => {
    for (const n of NS) {
      const loop = runCell(cellSeed(n, 'loop', 1), n, 'loop', { kind: 'iid', p: 0 }, TRIALS, 10 * n);
      expect(loop.p50).toBe(n);
      expect(loop.max).toBe(n);
      expect(loop.sdSlots).toBe(0);
      const rot = runCell(cellSeed(n, 'loopRotate', 1), n, 'loopRotate', { kind: 'iid', p: 0 }, TRIALS, 10 * n);
      expect(rot.max).toBe(n);
      const dwell = runCell(cellSeed(n, 'dwell2', 1), n, 'dwell2', { kind: 'iid', p: 0 }, TRIALS, 10 * n);
      expect(dwell.max).toBe(2 * n - 1); // each new frame is first seen on its first slot; the n-th one at slot 2(n-1)
      const roff = runCell(cellSeed(n, 'loopRandomOffset', 1), n, 'loopRandomOffset', { kind: 'iid', p: 0 }, TRIALS, 10 * n);
      expect(roff.max).toBeLessThanOrEqual(2 * n - 1);
      const shuf = runCell(cellSeed(n, 'shuffleCycle', 1), n, 'shuffleCycle', { kind: 'iid', p: 0 }, TRIALS, 10 * n);
      expect(shuf.max).toBeLessThanOrEqual(2 * n - 1);
      if (n >= 16) expect(shuf.meanSlots).toBeGreaterThan(n * 1.1);
    }
  });

  it('burst loss (mean burst 4 slots): same floor, no schedule gains over the iid case in the mean', () => {
    for (const n of NS) {
      for (const p of [0.1, 0.3, 0.5]) {
        for (const s of STRATEGIES) {
          const loss: LossModel = { kind: 'burst', p, meanBurst: 4 };
          const cell = runCell(cellSeed(n, s, 0xb0 + Math.round(p * 100)), n, s, loss, TRIALS, 400 * n);
          burst.push({ ...cell, p, meanBurst: 4 });
          expect(cell.completionRate).toBe(1);
          expect(cell.meanSlots).toBeGreaterThanOrEqual(lowerBoundSlots(n, p) - 5 * cell.stderrSlots);
        }
      }
    }
  });

  it('deterministic periodic loss: a plain loop livelocks exactly when the loss period divides n; shuffling and doubling never do', () => {
    const periods = [2, 3, 4, 5] as const;
    for (const n of NS) {
      for (const period of periods) {
        const divides = n % period === 0;
        for (const s of STRATEGIES) {
          const cell = runCell(cellSeed(n, s, 0xa0 + period), n, s, { kind: 'periodic', period }, Math.min(TRIALS, 400), 60 * n);
          periodic.push({ ...cell, period, periodDividesN: divides });
          if (s === 'loop') expect(cell.completionRate, `loop n=${String(n)} period=${String(period)}`).toBe(divides ? 0 : 1);
          if (s === 'dwell2') expect(cell.completionRate, `dwell2 n=${String(n)} period=${String(period)}`).toBe(1);
          if (s === 'shuffleCycle' || s === 'loopRandomOffset' || s === 'randomWithReplacement' || (s === 'loopRotate' && divides)) {
            expect(cell.completionRate, `${s} n=${String(n)} period=${String(period)}`).toBeGreaterThanOrEqual(0.99);
          }
        }
      }
    }
  });

  it('negative result: rotating the loop by one frame per cycle is NOT a general fix (stalls for about n cycles for some coprime periods)', () => {
    const n = 64;
    const rot = runCell(cellSeed(n, 'loopRotate', 0x3), n, 'loopRotate', { kind: 'periodic', period: 3 }, Math.min(TRIALS, 200), 300 * n);
    const plain = runCell(cellSeed(n, 'loop', 0x3), n, 'loop', { kind: 'periodic', period: 3 }, Math.min(TRIALS, 200), 300 * n);
    const shuf = runCell(cellSeed(n, 'shuffleCycle', 0x3), n, 'shuffleCycle', { kind: 'periodic', period: 3 }, Math.min(TRIALS, 200), 300 * n);
    expect(rot.completionRate).toBe(1);
    expect(rot.meanCycles).toBeGreaterThan(50);
    expect(plain.meanCycles).toBeLessThan(3);
    expect(shuf.meanCycles).toBeLessThan(8);
    expect(shuf.p99 / n).toBeLessThan(12);
  });

  it('ideal operator assistance (show only what is still missing) never needs more slots than a plain loop', () => {
    for (const n of [16, 55, 64]) {
      for (const p of [0.1, 0.3, 0.5]) {
        const plain = runCell(cellSeed(n, 'loop', 0xc0 + Math.round(p * 100)), n, 'loop', { kind: 'iid', p }, TRIALS, 400 * n);
        const assisted = runCell(cellSeed(n, 'missingFirst', 0xc0 + Math.round(p * 100)), n, 'missingFirst', { kind: 'iid', p }, TRIALS, 400 * n);
        expect(assisted.meanSlots, `n=${String(n)} p=${String(p)}`).toBeLessThan(plain.meanSlots + 5 * (plain.stderrSlots + assisted.stderrSlots));
        expect(assisted.meanSlots).toBeLessThan(plain.meanSlots);
      }
    }
  });

  it('the simulation agrees with the real Assembler: it completes exactly when the last distinct frame is received', () => {
    const rng = new Rng(SEED ^ 0xa55e);
    const PER = FULL ? 25 : 8;
    let trials = 0;
    for (const n of NS) {
      const payload = patternBytes(PAYLOAD_FOR_N[n] as number);
      const frames = encodeMultipart(payload);
      expect(frames).toHaveLength(n);
      for (const s of ['loop', 'shuffleCycle', 'loopRandomOffset', 'loopRotate', 'missingFirst'] as const) {
        for (let t = 0; t < PER; t++) {
          const trial = runTrial(rng, n, s, { kind: 'iid', p: 0.3 }, 400 * n, true);
          expect(trial.completed).toBe(true);
          const seq = trial.received as number[];
          expect(new Set(seq).size).toBe(n);
          const asm = new Assembler();
          let completedAt = -1;
          let early = false;
          let payloadOk = false;
          seq.forEach((idx, k) => {
            const r = asm.add(frames[idx] as string);
            if (r.complete) {
              if (completedAt < 0) completedAt = k;
              payloadOk = r.payload !== undefined && r.payload.length === payload.length && r.payload.every((b, i) => b === payload[i]);
            } else if (completedAt >= 0) early = true;
            asm.add(frames[seq[rng.int(k + 1)] as number] as string); // repeated frames never matter
          });
          expect(completedAt).toBe(seq.length - 1);
          expect(early).toBe(false);
          expect(payloadOk).toBe(true);
          trials++;
        }
      }
    }
    expect(trials).toBe(NS.length * 5 * PER);
  });

  it('writes the evidence file (full tier only)', () => {
    if (!FULL) return;
    mkdirSync(EVIDENCE_DIR, { recursive: true });
    const round = (c: CellResult): Record<string, number | string> => ({
      n: c.n,
      strategy: c.strategy,
      loss: c.loss,
      trials: c.trials,
      completionRate: c.completionRate,
      meanSlots: Math.round(c.meanSlots * 100) / 100,
      stderrSlots: Math.round(c.stderrSlots * 1000) / 1000,
      meanCycles: Math.round(c.meanCycles * 1000) / 1000,
      p50: c.p50,
      p90: c.p90,
      p99: c.p99,
      max: c.max,
    });
    const out = {
      tier: 'full',
      seed: SEED,
      trialsPerCell: TRIALS,
      frameCountsFromRealEncoder: PAYLOAD_FOR_N,
      strategies: STRATEGY_NOTES,
      iid: iid.map((c) => ({ ...round(c), p: c.p, theory: { ...c.theory, expectedCycles: Math.round(c.theory.expectedCycles * 1e4) / 1e4, slotsLo: Math.round(c.theory.slotsLo * 100) / 100, slotsHi: Math.round(c.theory.slotsHi * 100) / 100, couponSlots: Math.round(c.theory.couponSlots * 100) / 100, lowerBound: Math.round(c.theory.lowerBound * 100) / 100 } })),
      burst: burst.map((c) => ({ ...round(c), p: c.p, meanBurst: c.meanBurst })),
      periodic: periodic.map((c) => ({ ...round(c), period: c.period, periodDividesN: c.periodDividesN })),
      generatedAt: new Date().toISOString(),
      node: process.version,
    };
    writeFileSync(`${EVIDENCE_DIR}resilience-results.json`, `${JSON.stringify(out, null, 1)}\n`);
    expect(iid.length).toBe(NS.length * PS.length * STRATEGIES.length);
  });
});
