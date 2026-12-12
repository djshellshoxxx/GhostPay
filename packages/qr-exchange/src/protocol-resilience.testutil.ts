/**
 * GP-QR-OPTICAL-FINAL lane B: seeded simulation of display schedules for the EXISTING GPQ1 wire protocol.
 *
 * Nothing here changes the protocol: a "frame" is one of the n chunk texts, a "slot" is one display period, a slot
 * is either seen by the receiver or lost. The simulation measures how many slots a receiver needs until every one
 * of the n frames was seen at least once, for several sender schedules and loss models, and compares the result
 * with closed-form expectations. Camera, decode time and real optics are NOT modelled (see RESILIENCE_RESEARCH.md).
 */
import { Rng } from './protocol-model.testutil.js';

export type Strategy = 'loop' | 'loopRotate' | 'loopRandomOffset' | 'shuffleCycle' | 'dwell2' | 'randomWithReplacement' | 'missingFirst';

export const STRATEGIES: readonly Strategy[] = ['loop', 'loopRotate', 'loopRandomOffset', 'shuffleCycle', 'dwell2', 'randomWithReplacement', 'missingFirst'];

export const STRATEGY_NOTES: Readonly<Record<Strategy, string>> = {
  loop: 'sequential 0..n-1, repeated; receiver joins at a random position',
  loopRotate: 'sequential loop, each cycle starts one frame later (deterministic, no randomness)',
  loopRandomOffset: 'sequential order inside every cycle, but each cycle starts at a fresh random frame (frames stay in numeric order cyclically)',
  shuffleCycle: 'a fresh random permutation every cycle, every frame exactly once per cycle',
  dwell2: 'each frame shown twice in a row, then the next (loop of 2n slots)',
  randomWithReplacement: 'every slot shows a uniformly random frame (coupon collector baseline)',
  missingFirst: 'ideal operator assistance: after the first pass only the still-missing frames are shown (needs a human back channel, not a protocol change)',
};

export type LossModel =
  | { readonly kind: 'iid'; readonly p: number }
  | { readonly kind: 'burst'; readonly p: number; readonly meanBurst: number }
  | { readonly kind: 'periodic'; readonly period: number };

export const lossLabel = (l: LossModel): string =>
  l.kind === 'iid' ? `iid p=${String(l.p)}` : l.kind === 'burst' ? `burst p=${String(l.p)} L=${String(l.meanBurst)}` : `periodic every ${String(l.period)}nd/th slot`;

export interface Trial {
  readonly slots: number;
  readonly completed: boolean;
  /** frame indices in the order they were first received (only when `trace` was requested) */
  readonly received?: readonly number[];
}

/** Runs one receiver from a random join position until all n frames were seen or maxSlots slots passed. */
export function runTrial(rng: Rng, n: number, strategy: Strategy, loss: LossModel, maxSlots: number, trace = false): Trial {
  const have = new Uint8Array(n);
  let got = 0;
  const start = rng.int(n);
  const received: number[] = [];
  // loss state
  let bad = false;
  const phase = loss.kind === 'periodic' ? rng.int(loss.period) : 0;
  let toBad = 0;
  let toGood = 0;
  if (loss.kind === 'burst') {
    toGood = 1 / loss.meanBurst;
    toBad = (loss.p / (1 - loss.p)) * toGood;
    bad = rng.chance(loss.p);
  }
  // schedule state
  let perm: number[] = strategy === 'shuffleCycle' ? rng.shuffle(Array.from({ length: n }, (_v, i) => i)) : [];
  let pos = start;
  let offset = rng.int(n);
  let list: number[] = Array.from({ length: n }, (_v, i) => i);
  for (let slot = 0; slot < maxSlots; slot++) {
    let idx: number;
    switch (strategy) {
      case 'loop':
        idx = (start + slot) % n;
        break;
      case 'loopRotate':
        idx = (start + (slot % n) + Math.floor(slot / n)) % n;
        break;
      case 'loopRandomOffset': {
        const j = (start + slot) % n;
        if (slot > 0 && j === 0) offset = rng.int(n);
        idx = (j + offset) % n;
        break;
      }
      case 'shuffleCycle':
        idx = perm[pos] as number;
        pos++;
        if (pos === n) {
          perm = rng.shuffle(perm);
          pos = 0;
        }
        break;
      case 'dwell2':
        idx = (start + (slot >> 1)) % n;
        break;
      case 'randomWithReplacement':
        idx = rng.int(n);
        break;
      case 'missingFirst':
        idx = list[pos] as number;
        pos++;
        if (pos >= list.length) {
          list = [];
          for (let i = 0; i < n; i++) if (have[i] === 0) list.push(i);
          pos = 0;
        }
        break;
    }
    let lost: boolean;
    if (loss.kind === 'iid') lost = rng.next() < loss.p;
    else if (loss.kind === 'periodic') lost = slot % loss.period === phase;
    else {
      lost = bad;
      bad = bad ? !(rng.next() < toGood) : rng.next() < toBad;
    }
    if (!lost && have[idx] === 0) {
      have[idx] = 1;
      got++;
      if (trace) received.push(idx);
      if (got === n) return trace ? { slots: slot + 1, completed: true, received } : { slots: slot + 1, completed: true };
    }
  }
  return trace ? { slots: maxSlots, completed: false, received } : { slots: maxSlots, completed: false };
}

export interface CellResult {
  readonly n: number;
  readonly strategy: Strategy;
  readonly loss: string;
  readonly trials: number;
  readonly completionRate: number;
  readonly meanSlots: number;
  readonly sdSlots: number;
  readonly stderrSlots: number;
  readonly p50: number;
  readonly p90: number;
  readonly p99: number;
  readonly max: number;
  readonly meanCycles: number;
}

export function runCell(seed: number, n: number, strategy: Strategy, loss: LossModel, trials: number, maxSlots: number): CellResult {
  const rng = new Rng(seed);
  const slots: number[] = [];
  let completed = 0;
  for (let t = 0; t < trials; t++) {
    const r = runTrial(rng, n, strategy, loss, maxSlots);
    slots.push(r.slots);
    if (r.completed) completed++;
  }
  slots.sort((a, b) => a - b);
  const mean = slots.reduce((a, b) => a + b, 0) / trials;
  const variance = slots.reduce((a, b) => a + (b - mean) ** 2, 0) / Math.max(1, trials - 1);
  const q = (p: number): number => slots[Math.min(trials - 1, Math.floor(trials * p))] as number;
  return {
    n,
    strategy,
    loss: lossLabel(loss),
    trials,
    completionRate: completed / trials,
    meanSlots: mean,
    sdSlots: Math.sqrt(variance),
    stderrSlots: Math.sqrt(variance / trials),
    p50: q(0.5),
    p90: q(0.9),
    p99: q(0.99),
    max: slots[trials - 1] as number,
    meanCycles: mean / n,
  };
}

/** E[C] for an iid-loss loop: C = cycles until every one of n frames was seen once; E[C] = sum_{c>=0} 1 - (1 - p^c)^n. */
export function expectedCyclesIid(n: number, p: number): number {
  if (p === 0) return 1;
  let sum = 1; // c = 0 term
  for (let c = 1; c < 100_000; c++) {
    const term = 1 - Math.pow(1 - Math.pow(p, c), n);
    sum += term;
    if (term < 1e-14) break;
  }
  return sum;
}

/** Bounds on E[slots] for a sequential/shuffled loop under iid loss: n(E[C]-1)+1 <= E[T] <= n E[C]. */
export function loopSlotBounds(n: number, p: number): { readonly lo: number; readonly hi: number } {
  const ec = expectedCyclesIid(n, p);
  return { lo: n * (ec - 1) + 1, hi: n * ec };
}

/** Exact E[slots] for random display with replacement under iid loss: n H_n / (1 - p). */
export function couponSlots(n: number, p: number): number {
  let h = 0;
  for (let k = 1; k <= n; k++) h += 1 / k;
  return (n * h) / (1 - p);
}

/** Absolute lower bound for any schedule: n successful receptions at rate (1 - p) per slot. */
export const lowerBoundSlots = (n: number, p: number): number => n / (1 - p);
