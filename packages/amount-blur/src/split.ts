import { MAX_ROUTER_GROSS, grossForNet, type RouterSplit } from '@ghostpay/chain-adapters';
import { assertTestnetChain, fail, guardRead, readProp, requireInt, requireObject } from './errors.js';
import {
  ABS_MIN_PART_BASE,
  HARD_MAX_PARTS,
  assertPlanInvariants,
  feeDelta,
  splitPart,
  totalsOf,
} from './fees.js';
import { denominationSet, gridFor, type Grid } from './grid.js';
import { randomBelow, shuffle, type RandomSource } from './random.js';
import { planSchedule } from './schedule.js';
import type { PlannedPart, SplitPlan } from './types.js';

/** Inputs of {@link planSplit}. */
export interface PlanOptions {
  readonly mode: 'split' | 'denom';
  /** Chain id (testnet guard). */
  readonly chainId: number;
  readonly decimals: number;
  /** Seller must receive at least this (sum of part nets). */
  readonly invoiceNet: bigint;
  /** `2 <= kMin <= kMax <= 8`. */
  readonly kMin: number;
  readonly kMax: number;
  /** `>= 400n` enforced. */
  readonly minPartBase: bigint;
  readonly gapMinSec: number;
  readonly gapMaxSec: number;
  readonly horizonSec: number;
  /** Seconds until the invoice expires, from plan start (caller derives it from its own clock). */
  readonly expiresInSec: number;
  /** Router deadline margin per part in seconds (default 600). */
  readonly deadlineMarginSec?: number;
  /** Start offset of the first part in seconds (default 0). */
  readonly firstOffsetSec?: number;
  /** Maximum rounding increase in bps, 0..500. */
  readonly roundMaxBps: number;
  readonly random: RandomSource;
}

interface ValidatedPlanOptions {
  readonly mode: 'split' | 'denom';
  readonly chainId: number;
  readonly decimals: number;
  readonly invoiceNet: bigint;
  readonly kMin: number;
  readonly kMax: number;
  readonly minPartBase: bigint;
  readonly gapMinSec: number;
  readonly gapMaxSec: number;
  readonly horizonSec: number;
  readonly expiresInSec: number;
  readonly deadlineMarginSec: number;
  readonly firstOffsetSec: number;
  readonly roundMaxBps: number;
  readonly random: RandomSource;
}

const MAX_WORK = 64;
const ADDRESS_RE = /^0x[0-9a-fA-F]{40}$/;
const COMPRESSED_KEY_RE = /^0x0[23][0-9a-fA-F]{64}$/;
const MAX_SEC = 30 * 24 * 3600;

interface Draft {
  readonly parts: readonly { readonly gross: bigint; readonly isRemainder: boolean }[];
  readonly slack: bigint;
}

function snapWithinBudget(x: bigint, grid: Grid, maxIncrease: bigint): bigint {
  if (maxIncrease <= 0n) return x;
  for (let i = grid.stepsBase.length - 1; i >= 0; i -= 1) {
    const s = grid.stepsBase[i] as bigint;
    const v = ((x + s - 1n) / s) * s;
    if (v - x <= maxIncrease && v <= MAX_ROUTER_GROSS) return v;
  }
  return x;
}

function randomComposition(random: RandomSource, total: bigint, k: number, min: bigint): bigint[] {
  const spare = total - BigInt(k) * min;
  const cuts: bigint[] = [];
  for (let i = 0; i < k - 1; i += 1) cuts.push(randomBelow(random, spare + 1n));
  cuts.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  const out: bigint[] = [];
  let prev = 0n;
  for (const c of [...cuts, spare]) {
    out.push(min + (c - prev));
    prev = c;
  }
  return out;
}

function freeDraft(o: ValidatedPlanOptions, G: bigint, k: number): Draft {
  const grid = gridFor(o.decimals);
  const maxTotalSlack = MAX_ROUTER_GROSS - G;
  let slack = 0n;
  const parts = randomComposition(o.random, G, k, o.minPartBase).map((g) => {
    const partCap = (g * BigInt(o.roundMaxBps)) / 10_000n;
    const remBudget = maxTotalSlack - slack;
    const budget = partCap < remBudget ? partCap : remBudget;
    const val = snapWithinBudget(g, grid, budget);
    slack += val - g;
    return { gross: val, isRemainder: false };
  });
  return { parts, slack };
}

function splitOptions(s: bigint, allowed: ReadonlySet<bigint>): bigint[] | undefined {
  const half = s / 2n;
  if (s % 2n === 0n && allowed.has(half)) return [half, half];
  const fifth = s / 5n;
  if (s % 5n === 0n && allowed.has(fifth) && allowed.has(2n * fifth)) return [2n * fifth, 2n * fifth, fifth];
  return undefined;
}

function denomDraft(o: ValidatedPlanOptions, G: bigint, k: number): Draft | undefined {
  const grid = gridFor(o.decimals);
  const allowed = denominationSet(o.decimals).stepsBase.filter((s) => s >= o.minPartBase);
  if (allowed.length === 0) return undefined;
  const allowedSet = new Set(allowed);
  const roundUp = (x: bigint): bigint | undefined => allowed.find((s) => s >= x);
  const rawCap = (G * BigInt(o.roundMaxBps)) / 10_000n;
  const headroom = MAX_ROUTER_GROSS - G;
  const cap = rawCap < headroom ? rawCap : headroom;

  let rem = G;
  let parts: bigint[] = [];
  for (let i = allowed.length - 1; i >= 0; i -= 1) {
    const s = allowed[i] as bigint;
    const q = rem / s;
    if (q > BigInt(MAX_WORK) || parts.length + Number(q) > MAX_WORK) return undefined;
    for (let j = 0n; j < q; j += 1n) parts.push(s);
    rem -= q * s;
  }
  if (parts.length === 0) return undefined;
  let slack = 0n;

  while (parts.length > k) {
    let bi = -1;
    let bj = -1;
    let bestSlack = -1n;
    let bestSum = 0n;
    for (let i = 0; i < parts.length; i += 1) {
      for (let j = i + 1; j < parts.length; j += 1) {
        const sum = (parts[i] as bigint) + (parts[j] as bigint);
        const up = roundUp(sum);
        if (up === undefined) continue;
        const sl = up - sum;
        if (bestSlack < 0n || sl < bestSlack || (sl === bestSlack && sum < bestSum)) {
          bi = i;
          bj = j;
          bestSlack = sl;
          bestSum = sum;
        }
      }
    }
    if (bi < 0) return undefined;
    slack += bestSlack;
    const merged = bestSum + bestSlack;
    parts = parts.filter((_, idx) => idx !== bi && idx !== bj);
    parts.push(merged);
  }

  while (parts.length < k) {
    const order = parts
      .map((_p, i) => i)
      .sort((a, b) => ((parts[b] as bigint) > (parts[a] as bigint) ? 1 : (parts[b] as bigint) < (parts[a] as bigint) ? -1 : 0));
    let done = false;
    for (const wantTwo of [true, false]) {
      for (const i of order) {
        const pieces = splitOptions(parts[i] as bigint, allowedSet);
        if (pieces === undefined) continue;
        if (wantTwo ? pieces.length !== 2 : parts.length + 2 > o.kMax) continue;
        parts = [...parts.slice(0, i), ...parts.slice(i + 1), ...pieces];
        done = true;
        break;
      }
      if (done) break;
    }
    if (!done) return undefined;
  }

  if (slack > cap) return undefined;
  const out = parts.map((gross) => ({ gross, isRemainder: false }));
  if (rem > 0n) {
    let li = 0;
    for (let i = 1; i < out.length; i += 1) if ((out[i] as { gross: bigint }).gross > (out[li] as { gross: bigint }).gross) li = i;
    const x = (out[li] as { gross: bigint }).gross + rem;
    const partCap = (x * BigInt(o.roundMaxBps)) / 10_000n;
    const remainingSlack = cap - slack;
    const budget = remainingSlack < partCap ? remainingSlack : partCap;
    const snapped = snapWithinBudget(x, grid, budget);
    slack += snapped - x;
    out[li] = { gross: snapped, isRemainder: true };
  }
  if (slack > cap) return undefined;
  return { parts: out, slack };
}

function snapshotAndValidate(o: PlanOptions): ValidatedPlanOptions {
  const raw = guardRead(() => {
    const obj = requireObject(o, 'plan options');
    return {
      mode: readProp(obj, 'mode'),
      chainId: readProp(obj, 'chainId') as number,
      decimals: readProp(obj, 'decimals'),
      invoiceNet: readProp(obj, 'invoiceNet'),
      kMin: readProp(obj, 'kMin'),
      kMax: readProp(obj, 'kMax'),
      minPartBase: readProp(obj, 'minPartBase'),
      gapMinSec: readProp(obj, 'gapMinSec'),
      gapMaxSec: readProp(obj, 'gapMaxSec'),
      horizonSec: readProp(obj, 'horizonSec'),
      expiresInSec: readProp(obj, 'expiresInSec'),
      deadlineMarginSec: readProp(obj, 'deadlineMarginSec'),
      firstOffsetSec: readProp(obj, 'firstOffsetSec'),
      roundMaxBps: readProp(obj, 'roundMaxBps'),
      random: readProp(obj, 'random') as RandomSource,
    };
  });
  assertTestnetChain(raw.chainId);
  if (raw.mode !== 'split' && raw.mode !== 'denom') fail('INVALID_INPUT', 'mode');
  const decimals = requireInt(raw.decimals, 0, 36, 'decimals');
  if (typeof raw.invoiceNet !== 'bigint' || raw.invoiceNet < 1n) fail('INVALID_INPUT', 'invoiceNet must be positive');
  const kMin = requireInt(raw.kMin, 2, HARD_MAX_PARTS, 'kMin');
  const kMax = requireInt(raw.kMax, 2, HARD_MAX_PARTS, 'kMax');
  if (kMax < kMin) fail('INVALID_INPUT', 'kMax below kMin');
  if (typeof raw.minPartBase !== 'bigint') fail('INVALID_INPUT', 'minPartBase');
  if (raw.minPartBase < ABS_MIN_PART_BASE) fail('PART_BELOW_FLOOR', 'minPartBase must be at least 400');
  const gapMinSec = requireInt(raw.gapMinSec, 0, MAX_SEC, 'gapMinSec');
  const gapMaxSec = requireInt(raw.gapMaxSec, 0, MAX_SEC, 'gapMaxSec');
  if (gapMaxSec < gapMinSec) fail('INVALID_INPUT', 'gapMaxSec below gapMinSec');
  if (gapMaxSec < 1) fail('INVALID_INPUT', 'gapMaxSec must be positive');
  const horizonSec = requireInt(raw.horizonSec, 0, MAX_SEC, 'horizonSec');
  const expiresInSec = requireInt(raw.expiresInSec, 0, 10 * MAX_SEC, 'expiresInSec');
  const roundMaxBps = requireInt(raw.roundMaxBps, 0, 500, 'roundMaxBps');
  const firstOffsetSec = requireInt(raw.firstOffsetSec ?? 0, 0, MAX_SEC, 'firstOffsetSec');
  if (firstOffsetSec > gapMaxSec) fail('INVALID_INPUT', 'firstOffsetSec above gapMaxSec');
  const deadlineMarginSec = requireInt(raw.deadlineMarginSec ?? 600, 0, MAX_SEC, 'deadlineMarginSec');
  guardRead(() => {
    if (raw.random === null || typeof raw.random !== 'object' || typeof raw.random.getRandomValues !== 'function') {
      fail('RANDOM_FAILED', 'random source failed');
    }
  }, 'RANDOM_FAILED', 'random source failed');
  return {
    mode: raw.mode,
    chainId: raw.chainId,
    decimals,
    invoiceNet: raw.invoiceNet,
    kMin,
    kMax,
    minPartBase: raw.minPartBase,
    gapMinSec,
    gapMaxSec,
    horizonSec,
    expiresInSec,
    deadlineMarginSec,
    firstOffsetSec,
    roundMaxBps,
    random: raw.random,
  };
}

/**
 * Plans a split or denomination payment: k parts, each its own router call, with random order and delays.
 *
 * @remarks Works on the gross `G = grossForNet(invoiceNet)`; parts sum to `G` plus upward rounding only,
 * so the seller's summed net is `>= invoiceNet` (floor superadditivity) and exceeds it by at most
 * `k + snapSlack` (AB-S1). Every part is `>= minPartBase >= 400` so splitting cannot dodge the router fee.
 * Order and delays come only from the injected CSPRNG. Plans are not persisted and nothing is signed.
 * @security Splitting does NOT make the payer anonymous: payer, token, every part and time stay public and
 * k payments from one wallet are a recognisable fan-out (see `ABCopy`).
 * @param o Options.
 * @returns Immutable plan with per-part fee, net, due and deadline offsets.
 * @throws {AmountBlurError} `INVALID_INPUT`, `PART_BELOW_FLOOR`, `HORIZON_TOO_SHORT`, `CAP_EXCEEDED`, `RANDOM_FAILED`, `CHAIN_NOT_ALLOWED`.
 */
export function planSplit(o: PlanOptions): SplitPlan {
  const cfg = snapshotAndValidate(o);
  const marginSec = cfg.deadlineMarginSec;
  const horizonSec = Math.min(cfg.horizonSec, cfg.expiresInSec - marginSec);
  if (horizonSec < 0) fail('HORIZON_TOO_SHORT', 'invoice expires before the first deadline');
  let G: bigint;
  try {
    G = grossForNet(cfg.invoiceNet);
  } catch {
    return fail('INVALID_INPUT', 'invoiceNet out of router range');
  }
  const firstMs = cfg.firstOffsetSec * 1000;
  const meanGap = (Math.max(1, cfg.gapMinSec * 1000) + cfg.gapMaxSec * 1000) / 2;
  const sizeOk: number[] = [];
  const feasible: number[] = [];
  for (let k = cfg.kMin; k <= cfg.kMax; k += 1) {
    if (BigInt(k) * cfg.minPartBase > G) continue;
    sizeOk.push(k);
    if (firstMs + (k - 1) * meanGap <= horizonSec * 1000) feasible.push(k);
  }
  if (sizeOk.length === 0) fail('PART_BELOW_FLOOR', 'invoice too small to split above the part floor');
  if (feasible.length === 0) fail('HORIZON_TOO_SHORT', 'schedule does not fit before the invoice deadline');

  let draft: Draft | undefined;
  for (const k of shuffle(cfg.random, feasible)) {
    draft = cfg.mode === 'split' ? freeDraft(cfg, G, k) : denomDraft(cfg, G, k);
    if (draft !== undefined) break;
  }
  if (draft === undefined) return fail('CAP_EXCEEDED', 'no denomination plan within the rounding cap');

  const shuffled = shuffle(cfg.random, draft.parts);
  const due = planSchedule({
    chainId: cfg.chainId,
    k: shuffled.length,
    gapMinSec: cfg.gapMinSec,
    gapMaxSec: cfg.gapMaxSec,
    horizonSec,
    firstOffsetSec: cfg.firstOffsetSec,
    random: cfg.random,
  });
  const parts: PlannedPart[] = shuffled.map((p, index) => {
    const s = splitPart(p.gross);
    const dueOffsetMs = due[index] as number;
    return Object.freeze({
      index,
      gross: s.gross,
      fee: s.fee,
      net: s.net,
      dueOffsetMs,
      deadlineOffsetMs: dueOffsetMs + marginSec * 1000,
      isRemainder: p.isRemainder,
    });
  });
  assertPlanInvariants(parts, cfg.invoiceNet, draft.slack, cfg.minPartBase);
  const t = totalsOf(parts);
  return Object.freeze({
    parts: Object.freeze(parts),
    ...t,
    overpayNet: t.netTotal - cfg.invoiceNet,
    extraGasParts: parts.length - 1,
    snapSlackGross: draft.slack,
  });
}

/** Review-screen figures (AB-F2). */
export interface PlanReview {
  readonly walletPrompts: number;
  readonly extraGasParts: number;
  readonly grossTotal: bigint;
  readonly feeTotal: bigint;
  readonly netTotal: bigint;
  /** `routerFee(grossTotal) - feeTotal`, 0..k-1. */
  readonly feeDeltaBase: bigint;
  readonly overpayNet: bigint;
}

/**
 * Figures the review screen must show before the first wallet prompt.
 *
 * Checked before anything is returned: the plan and every part are read once into a snapshot
 * (a throwing or revoked proxy is refused as `INVALID_INPUT`); each part index equals its
 * position; each part's fee and net equal the router split of its gross; the stated
 * `grossTotal`, `feeTotal` and `netTotal` equal the sums over the parts; `extraGasParts` is
 * `k - 1`; `feeDeltaBase` lies in `0..k-1`; and `overpayNet` lies in `0..netTotal-1` (the
 * invoice net is at least 1). A rebuilt or edited plan that breaks any of these is refused.
 *
 * @param plan A plan from {@link planSplit}.
 * @returns Review numbers.
 * @throws {AmountBlurError} `INVALID_INPUT` when the plan fails any check above.
 */
export function reviewPlan(plan: SplitPlan): PlanReview {
  const snap = guardRead(() => {
    const obj = requireObject(plan, 'plan');
    const listed: unknown = readProp(obj, 'parts');
    if (!Array.isArray(listed)) fail('INVALID_INPUT', 'plan parts must be an array');
    const parts: readonly unknown[] = listed;
    // Length is read once: a Proxy could report a different count on each read.
    const n = parts.length;
    const rawParts: { index: unknown; gross: unknown; fee: unknown; net: unknown }[] = [];
    // Read each part once; an oversized list is validated (and refused) after the count check below.
    if (n >= 2 && n <= HARD_MAX_PARTS) {
      for (let i = 0; i < n; i += 1) {
        if (!Object.hasOwn(parts, i)) fail('INVALID_INPUT', 'plan part missing');
        const pObj = requireObject(parts[i], 'part');
        rawParts.push({
          index: readProp(pObj, 'index'),
          gross: readProp(pObj, 'gross'),
          fee: readProp(pObj, 'fee'),
          net: readProp(pObj, 'net'),
        });
      }
    }
    return {
      rawParts,
      len: n,
      extraGasParts: readProp(obj, 'extraGasParts'),
      grossTotal: readProp(obj, 'grossTotal'),
      feeTotal: readProp(obj, 'feeTotal'),
      netTotal: readProp(obj, 'netTotal'),
      overpayNet: readProp(obj, 'overpayNet'),
    };
  });
  if (snap.len < 2 || snap.len > HARD_MAX_PARTS) fail('INVALID_INPUT', 'plan part count out of range');
  const extraGasParts = requireInt(snap.extraGasParts, 1, HARD_MAX_PARTS - 1, 'extraGasParts');
  if (extraGasParts !== snap.len - 1) fail('INVALID_INPUT', 'extraGasParts mismatch');
  if (
    typeof snap.grossTotal !== 'bigint' ||
    snap.grossTotal < 1n ||
    typeof snap.feeTotal !== 'bigint' ||
    snap.feeTotal < 0n ||
    typeof snap.netTotal !== 'bigint' ||
    snap.netTotal < 1n ||
    snap.feeTotal + snap.netTotal !== snap.grossTotal ||
    typeof snap.overpayNet !== 'bigint' ||
    snap.overpayNet < 0n
  ) {
    fail('INVALID_INPUT', 'plan totals invalid');
  }
  const splits: RouterSplit[] = snap.rawParts.map((p, i) => {
    // planSplit numbers parts by position; anything else is a rebuilt or tampered plan.
    if (p.index !== i) fail('INVALID_INPUT', 'plan part index does not match its position');
    if (typeof p.gross !== 'bigint' || typeof p.fee !== 'bigint' || typeof p.net !== 'bigint') {
      fail('INVALID_INPUT', 'part amounts invalid');
    }
    const s = splitPart(p.gross);
    if (p.fee !== s.fee || p.net !== s.net) fail('INVALID_INPUT', 'part fee or net does not match its gross');
    return { gross: p.gross, fee: p.fee, net: p.net };
  });
  const sums = totalsOf(splits);
  if (sums.grossTotal !== snap.grossTotal || sums.feeTotal !== snap.feeTotal || sums.netTotal !== snap.netTotal) {
    fail('INVALID_INPUT', 'plan totals do not match its parts');
  }
  const feeDeltaBase = feeDelta(snap.grossTotal, snap.feeTotal);
  if (feeDeltaBase < 0n || feeDeltaBase > BigInt(snap.len - 1)) fail('INVALID_INPUT', 'fee delta outside 0..k-1');
  if (snap.overpayNet >= snap.netTotal) fail('INVALID_INPUT', 'overpay not below net total');
  return {
    walletPrompts: snap.len,
    extraGasParts,
    grossTotal: snap.grossTotal,
    feeTotal: snap.feeTotal,
    netTotal: snap.netTotal,
    feeDeltaBase,
    overpayNet: snap.overpayNet,
  };
}

/** Progress after a stop (AB-S8). */
export interface PlanProgress {
  readonly paidGross: bigint;
  readonly unpaidGross: bigint;
  readonly unpaidIndexes: readonly number[];
}

/**
 * Paid and unpaid parts after a stop. The UI resumes only from `unpaidIndexes` and never exceeds
 * `grossTotal`; a rejected part is never retried automatically.
 *
 * @param plan Plan.
 * @param paid Indexes already sent.
 * @returns Paid/unpaid totals.
 * @throws {AmountBlurError} `INVALID_INPUT` for an index outside the plan.
 */
export function remainingAfter(plan: SplitPlan, paid: ReadonlySet<number>): PlanProgress {
  const parts = guardRead(() => {
    const obj = requireObject(plan, 'plan');
    const raw = readProp(obj, 'parts');
    if (!Array.isArray(raw)) fail('INVALID_INPUT', 'plan parts must be an array');
    const out: { index: number; gross: bigint }[] = [];
    const seenIdx = new Set<number>();
    for (let i = 0; i < raw.length; i += 1) {
      if (!Object.hasOwn(raw, i)) fail('INVALID_INPUT', 'plan part missing');
      const pObj = requireObject(raw[i], 'part');
      const idx = requireInt(readProp(pObj, 'index'), 0, raw.length - 1, 'part index');
      // GP-AMTSHAPE D3: planSplit numbers parts by position; anything else is a rebuilt or tampered plan.
      if (idx !== i) fail('INVALID_INPUT', 'plan part index does not match its position');
      if (seenIdx.has(idx)) fail('INVALID_INPUT', 'duplicate part index');
      seenIdx.add(idx);
      const gross = readProp(pObj, 'gross');
      if (typeof gross !== 'bigint' || gross < 1n) fail('INVALID_INPUT', 'part gross invalid');
      out.push({ index: idx, gross });
    }
    return out;
  });
  const paidSet = guardRead(() => {
    // A Map or a Set-like object is refused rather than read as "nothing paid". The check and the
    // iteration run inside guardRead: a revoked Proxy or a throwing Set subclass is INVALID_INPUT.
    if (!(paid instanceof Set)) fail('INVALID_INPUT', 'paid must be a Set');
    const out = new Set<number>();
    for (const i of paid) {
      out.add(requireInt(i, 0, parts.length - 1, 'paid index'));
    }
    return out;
  });
  let paidGross = 0n;
  let unpaidGross = 0n;
  const unpaidIndexes: number[] = [];
  for (const p of parts) {
    if (paidSet.has(p.index)) paidGross += p.gross;
    else {
      unpaidGross += p.gross;
      unpaidIndexes.push(p.index);
    }
  }
  return { paidGross, unpaidGross, unpaidIndexes };
}

/**
 * Checks that every part has its own stealth address and ephemeral public key (AB-S7).
 *
 * @param parts Per-part derived values: `0x` + 40 hex address and `0x02`/`0x03` + 64 hex compressed key
 * (the router's 33-byte rule), compared case-insensitively.
 * @throws {AmountBlurError} `INVALID_INPUT` for a malformed value or when any address or key repeats.
 */
export function assertDistinctPartKeys(parts: readonly { readonly stealthAddress: string; readonly ephemeralPubKey: string }[]): void {
  const snap = guardRead(() => {
    const listed: unknown = parts;
    if (!Array.isArray(listed)) fail('INVALID_INPUT', 'parts must be an array');
    const arr: readonly unknown[] = listed;
    const out: { stealthAddress: string; ephemeralPubKey: string }[] = [];
    for (let i = 0; i < arr.length; i += 1) {
      if (!Object.hasOwn(arr, i)) fail('INVALID_INPUT', 'part missing');
      const obj = requireObject(arr[i], 'part');
      const stealthAddress = readProp(obj, 'stealthAddress');
      const ephemeralPubKey = readProp(obj, 'ephemeralPubKey');
      // GP-AMTSHAPE D4: exact formats, so reuse cannot hide behind a missing `0x` or another encoding.
      if (
        typeof stealthAddress !== 'string' ||
        !ADDRESS_RE.test(stealthAddress) ||
        typeof ephemeralPubKey !== 'string' ||
        !COMPRESSED_KEY_RE.test(ephemeralPubKey)
      ) {
        fail('INVALID_INPUT', 'stealth address or ephemeral key invalid');
      }
      out.push({ stealthAddress, ephemeralPubKey });
    }
    return out;
  });
  const a = new Set<string>();
  const e = new Set<string>();
  for (const p of snap) {
    a.add(p.stealthAddress.toLowerCase());
    e.add(p.ephemeralPubKey.toLowerCase());
  }
  if (a.size !== snap.length || e.size !== snap.length) fail('INVALID_INPUT', 'stealth address or ephemeral key reused across parts');
}
