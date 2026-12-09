import { buildPermitTypedData, buildSweepTypedData, signPermit, signSweep } from '@ghostpay/chain-adapters';
import { getAddress, isAddress } from 'viem/utils';
import { assertTestnet } from './guard.js';
import { reduce } from './machine.js';
import { validatePlan } from './plan.js';
import { randomUint256 } from './rand.js';
import { DIRECT_RELAYER_ID } from './relayerSelect.js';
import { assertNoPresign } from './store.js';
import {
  DEADLINE_SKEW_S,
  DEADLINE_WINDOW_S,
  HopError,
  MAX_ATTEMPTS,
  MAX_LEG_FEE_BPS,
  type Address,
  type HopDeps,
  type HopLeg,
  type HopPlan,
  type HopQuote,
  type SweepSubmission,
} from './types.js';

async function commit(plan: HopPlan, deps: HopDeps): Promise<HopPlan> {
  assertNoPresign(plan);
  await deps.store.save(plan);
  return plan;
}

const BPS = 10_000n;
const ZERO = '0x0000000000000000000000000000000000000000';
const TX_HASH = /^0x[0-9a-fA-F]{64}$/;
const planLocks = new Map<string, Promise<void>>();

/**
 * Runs `fn` after every earlier call for the same plan id in this realm has settled (HOPS-REC-1/2).
 * Not re-entrant: nothing that runs under it may call back into a port the caller controls and
 * that may take the lock again (the session gate runs outside it, HOPS-E-9).
 * Cross-realm exclusion is the {@link PlanStore} implementer's job (see its interface contract).
 */
async function withPlanLock<T>(id: string, fn: () => Promise<T>): Promise<T> {
  const prev = planLocks.get(id) ?? Promise.resolve();
  let release: () => void = () => undefined;
  const mine = new Promise<void>((r) => {
    release = r;
  });
  const tail = prev.then(() => mine);
  planLocks.set(id, tail);
  await prev;
  try {
    return await fn();
  } finally {
    release();
    if (planLocks.get(id) === tail) planLocks.delete(id);
  }
}

/** Wall clock as a non-negative integer, so every value written from it can be stored (HOPS-E-5). */
function clock(deps: HopDeps): number {
  const t = deps.wallClockMs();
  if (typeof t !== 'number' || !Number.isFinite(t) || t < 0) throw new HopError('INVALID_INPUT', 'clock');
  return Math.floor(t);
}

/**
 * The stored plan is authoritative once it exists; a caller snapshot is used only before the first
 * save. A cancel the caller applied to its snapshot but did not save is applied to the stored plan
 * and saved, where the stored leg still allows it, so it is never silently dropped (HOPS-E-8).
 */
async function authoritative(plan: HopPlan, deps: HopDeps): Promise<HopPlan> {
  const stored = await deps.store.load(plan.id);
  let base = stored ?? plan;
  assertTestnet(base.chainId);
  validatePlan(base);
  if (stored !== null) {
    let merged = stored;
    for (const [i, c] of plan.legs.entries()) {
      const s = merged.legs[i];
      if (c.state !== 'cancelled' || s === undefined || s.state === 'cancelled' || s.from !== c.from || s.to !== c.to) continue;
      if (s.state === 'planned' || s.state === 'waiting' || s.state === 'due') merged = reduce(merged, { type: 'cancel', leg: i });
    }
    if (merged !== stored) base = await commit(merged, deps);
  }
  return base;
}

/**
 * Settles earlier orders of a leg before a new one may be signed: an order that landed confirms the
 * leg; an order that may still land (inside deadline + skew) blocks re-signing (`ATTEMPT_PENDING`).
 *
 * @returns The confirmed plan, or null when every earlier order is provably dead (or there is none).
 */
async function settleEarlier(plan: HopPlan, i: number, deps: HopDeps, nowMs: number): Promise<HopPlan | null> {
  const leg = plan.legs[i] as HopPlan['legs'][number];
  const earlier = [...(leg.attempts ?? [])];
  if (leg.nonce !== undefined && leg.deadlineS !== undefined) earlier.push({ nonce: leg.nonce, deadlineS: leg.deadlineS });
  for (const a of earlier) {
    if (await deps.chain.nonceUsed(leg.from, a.nonce)) return commit(reduce(plan, { type: 'confirmed', leg: i, nowMs, nonce: a.nonce }), deps);
  }
  const nowS = BigInt(Math.floor(nowMs / 1000));
  if (earlier.some((a) => nowS <= a.deadlineS + BigInt(DEADLINE_SKEW_S))) {
    throw new HopError('ATTEMPT_PENDING', 'an earlier order of this leg may still land');
  }
  return null;
}

/** Rejects malformed or unsafe relayer quotes before anything is persisted or signed (HOPS-FIN-2/6). */
function checkQuote(q: HopQuote, leg: HopLeg, token: Address, sweepRelayer: Address, nowMs: number): Address {
  if (typeof q.fee !== 'bigint' || q.fee < 0n) throw new HopError('INVALID_INPUT', 'quote fee');
  if (typeof q.feeTo !== 'string' || !isAddress(q.feeTo, { strict: false })) throw new HopError('INVALID_INPUT', 'quote fee address');
  const feeTo = getAddress(q.feeTo);
  if ([ZERO, leg.from, leg.to, token, sweepRelayer].some((a) => getAddress(a) === feeTo)) {
    throw new HopError('INVALID_INPUT', 'quote fee address');
  }
  if (typeof q.expiresAtMs !== 'number' || !Number.isFinite(q.expiresAtMs) || q.expiresAtMs <= nowMs) {
    throw new HopError('QUOTE_STALE', 'quote expired');
  }
  return feeTo;
}

/**
 * Fraction of the amount an earlier (confirmed) leg delivered, as `[kept, amount]`: its landed order
 * when recorded, otherwise the worst case the per-leg limit allowed (plans and orders written before
 * the fee record existed).
 */
function keptFraction(l: HopLeg): [bigint, bigint] {
  if (l.amount !== undefined && l.fee !== undefined) return [l.amount - l.fee, l.amount];
  return [BPS - BigInt(MAX_LEG_FEE_BPS), BPS];
}

/**
 * Total fee limit at signing (HOPS-FIN-1, HOPS-E-3/4/6): the compounded share of value paid in fees by
 * the earlier legs' landed orders and this order must not exceed the plan's limit. Measured as ratios,
 * so a short or topped-up source balance neither blocks nor disables the limit. Plans without a stored
 * limit (written before GP-HOPS-FINAL) only get the per-leg limit.
 */
function withinTotalLimit(plan: HopPlan, legIndex: number, amount: bigint, fee: bigint): boolean {
  if (plan.maxTotalFeeBps === undefined) return true;
  let kept = amount - fee;
  let whole = amount;
  for (const l of plan.legs.slice(0, legIndex)) {
    const [k, w] = keptFraction(l);
    kept *= k;
    whole *= w;
  }
  return (whole - kept) * BPS <= BigInt(plan.maxTotalFeeBps) * whole;
}

/** The leg to sign, or the reason it may not be signed now. */
function dueLeg(plan: HopPlan, legIndex: number): HopLeg {
  const leg = plan.legs[legIndex];
  if (leg === undefined) throw new HopError('ILLEGAL_TRANSITION', 'no such leg');
  if (leg.state === 'waiting' || leg.state === 'planned') throw new HopError('NOT_DUE', 'leg is not due');
  if (leg.state !== 'due') throw new HopError('ILLEGAL_TRANSITION', 'leg is not due');
  if (leg.relayerId === DIRECT_RELAYER_ID) throw new HopError('DIRECT_UNSUPPORTED', 'direct submission is not implemented');
  // Refuse before any balance read or quote reveals the address to the RPC or a relayer (HOPS-RV-3).
  if ((leg.attempts ?? []).length >= MAX_ATTEMPTS) throw new HopError('ATTEMPT_LIMIT', 'too many orders for one leg; cancel it');
  return leg;
}

/**
 * Executes one leg: fresh quote, balance read, persist-before-sign, sign inside the key scope, submit.
 *
 * @remarks Nothing is signed while waiting (Feature 6 rule); this runs only when the leg is `due`
 * and the session gate authorises it. Order: `owner = leg.from`, `destination = leg.to`,
 * `amount = on-chain balance now`, `deadline = now + 900 s`, fresh random nonce. Requests carry no
 * plan id and no reference to other legs (HOP-RLY-2). Calls for one plan id are serialised in this
 * realm and start from the stored plan when one exists, so a stale snapshot cannot sign twice. An
 * earlier order of the leg confirms it if it landed and blocks a new order while it could still
 * land. The session gate runs outside the plan lock; afterwards the leg is checked again and must
 * still be `due` with the same order history. The relayer quote is validated, and both the per-leg
 * (300 bps) and the plan's total fee limit are enforced against the realised amounts, before the
 * `signing` state (nonce, deadline, amount, fee) is persisted. A malformed relayer tx hash is not
 * stored; the nonce remains the evidence of the order.
 * @security The key exists only inside `addrs.withSecretAt`. Stored state never contains a signature.
 *
 * @param plan Plan (used only until the plan has been stored once; its unsaved cancels are applied).
 * @param legIndex Leg to run.
 * @param deps Ports.
 * @returns Updated plan (`submitted`, or `confirmed` from a landed earlier order), or the unchanged plan if the session gate declines.
 * @throws {HopError} `NOT_DUE`, `QUOTE_STALE`, `FEE_CAP`, `AMOUNT_TOO_SMALL`, `ILLEGAL_TRANSITION`, `DIRECT_UNSUPPORTED`, `ATTEMPT_PENDING`, `ATTEMPT_LIMIT`, `INVALID_INPUT`.
 */
export async function runHopLeg(plan: HopPlan, legIndex: number, deps: HopDeps): Promise<HopPlan> {
  assertTestnet(plan.chainId);
  const pre = await withPlanLock(plan.id, async () => {
    const base = await authoritative(plan, deps);
    const now0 = clock(deps);
    const cur = reduce(base, { type: 'tick', nowMs: now0 });
    const leg = dueLeg(cur, legIndex);
    const settled = await settleEarlier(cur, legIndex, deps, now0);
    return settled === null ? { cur, leg, settled } : { cur: settled, leg, settled };
  });
  if (pre.settled !== null) return pre.settled;
  // Session gate outside the lock (HOPS-E-9): the port may read or resume this plan.
  if (!(await deps.signWithSession.authorize(pre.leg))) return pre.cur;

  return withPlanLock(plan.id, async () => {
    const base = await authoritative(plan, deps);
    const now0 = clock(deps);
    let cur = reduce(base, { type: 'tick', nowMs: now0 });
    const leg = dueLeg(cur, legIndex);
    if (leg.relayerId !== pre.leg.relayerId || (leg.attempts ?? []).length !== (pre.leg.attempts ?? []).length) {
      throw new HopError('ILLEGAL_TRANSITION', 'leg changed while authorising');
    }
    const settled = await settleEarlier(cur, legIndex, deps, now0);
    if (settled !== null) return settled;

    const balance = await deps.chain.tokenBalance(base.token, leg.from);
    if (balance <= 0n) throw new HopError('AMOUNT_TOO_SMALL', 'nothing to sweep');
    const quote = await deps.relayer.quote(leg.relayerId, { chainId: base.chainId, token: base.token, amount: balance.toString() });
    const now1 = clock(deps);
    const feeTo = checkQuote(quote, leg, base.token, deps.sweepRelayer, now1);
    if (balance <= quote.fee) throw new HopError('AMOUNT_TOO_SMALL', 'balance does not exceed fee');
    if (quote.fee * BPS > balance * BigInt(MAX_LEG_FEE_BPS)) throw new HopError('FEE_CAP', 'leg fee above 300 bps');
    if (!withinTotalLimit(base, legIndex, balance, quote.fee)) throw new HopError('FEE_CAP', 'total fee above the plan limit');

    const nonce = randomUint256(deps.rng);
    const deadlineS = BigInt(Math.floor(now1 / 1000) + DEADLINE_WINDOW_S);
    // Persist before sign.
    cur = await commit(reduce(cur, { type: 'beginSigning', leg: legIndex, nonce, deadlineS, amount: balance, fee: quote.fee }), deps);

    const order = {
      token: base.token,
      owner: leg.from,
      destination: leg.to,
      feeTo,
      amount: balance,
      fee: quote.fee,
      deadline: deadlineS,
      nonce,
    };
    const submission = await deps.addrs.withSecretAt(leg.fromIndex, async (secret) => {
      const td = buildSweepTypedData(base.chainId, deps.sweepRelayer, order);
      const permitTd = await buildPermitTypedData({
        chainId: base.chainId,
        token: base.token,
        owner: leg.from,
        spender: deps.sweepRelayer,
        value: balance,
        deadline: deadlineS,
        reader: deps.chain.permitReader,
      });
      const sig = await signSweep(td, secret);
      const pSig = await signPermit(permitTd, secret);
      const body: SweepSubmission = {
        chainId: base.chainId,
        order: {
          token: order.token, owner: order.owner, destination: order.destination, feeTo: order.feeTo,
          amount: balance.toString(), fee: quote.fee.toString(), deadline: deadlineS.toString(), nonce: nonce.toString(),
        },
        signature: sig.signature,
        permit: { value: balance.toString(), deadline: deadlineS.toString(), v: pSig.v, r: pSig.r, s: pSig.s },
      };
      return body;
    });
    const res = await deps.relayer.submit(leg.relayerId, submission);
    const txHash: unknown = (res as { txHash?: unknown } | null | undefined)?.txHash;
    // A relayer answer is untrusted: keep only a well-formed hash (HOPS-E-1).
    const ev = typeof txHash === 'string' && TX_HASH.test(txHash)
      ? { type: 'submitted' as const, leg: legIndex, txHash: txHash as `0x${string}` }
      : { type: 'submitted' as const, leg: legIndex };
    return commit(reduce(cur, ev), deps);
  });
}

async function resumeLegUnlocked(plan: HopPlan, legIndex: number, deps: HopDeps): Promise<HopPlan> {
  const leg = plan.legs[legIndex];
  if (leg === undefined) throw new HopError('ILLEGAL_TRANSITION', 'no such leg');
  const now = clock(deps);
  if (leg.state === 'due' || leg.state === 'failed' || leg.state === 'cancelled') {
    // An order given up or cancelled earlier may have landed late: confirm from it (HOPS-REC-6, FIN-3, E-7).
    const earlier = [...(leg.attempts ?? [])];
    if (leg.nonce !== undefined) earlier.push({ nonce: leg.nonce, deadlineS: leg.deadlineS ?? 0n });
    for (const a of earlier) {
      if (await deps.chain.nonceUsed(leg.from, a.nonce)) return commit(reduce(plan, { type: 'confirmed', leg: legIndex, nowMs: now, nonce: a.nonce }), deps);
    }
    return plan;
  }
  if (leg.state !== 'signing' && leg.state !== 'submitted') return plan;
  if (leg.nonce === undefined || leg.deadlineS === undefined) throw new HopError('ILLEGAL_TRANSITION', 'missing nonce');
  for (const a of [...(leg.attempts ?? []), { nonce: leg.nonce }]) {
    if (await deps.chain.nonceUsed(leg.from, a.nonce)) return commit(reduce(plan, { type: 'confirmed', leg: legIndex, nowMs: now, nonce: a.nonce }), deps);
  }
  if (BigInt(Math.floor(now / 1000)) > leg.deadlineS + BigInt(DEADLINE_SKEW_S)) {
    return commit(reduce(plan, { type: 'revertToDue', leg: legIndex }), deps);
  }
  return plan;
}

/**
 * Crash recovery for a leg left in `signing` or `submitted`, or given up (`due`/`failed`) or cancelled with an earlier order.
 *
 * @remarks Reads `nonceUsed(owner, nonce)` (reveals the address to the RPC; the UI flags this).
 * Any used nonce of the leg (current or earlier attempt): `confirmed`. Unused and past the order
 * deadline plus {@link DEADLINE_SKEW_S}: back to `due`, keeping the order in `attempts`. Unused and
 * still inside that window: unchanged (the signed order may still land). Starts from the stored plan
 * when one exists.
 *
 * @param plan Plan (used only until the plan has been stored once; its unsaved cancels are applied).
 * @param legIndex Leg.
 * @param deps Ports.
 * @returns Updated plan.
 */
export async function resumeLeg(plan: HopPlan, legIndex: number, deps: HopDeps): Promise<HopPlan> {
  assertTestnet(plan.chainId);
  return withPlanLock(plan.id, async () => {
    // Same base as runHopLeg: stored plan, with the caller's unsaved cancels applied first (HOPS-RV-1).
    return resumeLegUnlocked(await authoritative(plan, deps), legIndex, deps);
  });
}

/**
 * Loads a plan and resolves every in-flight or given-up leg.
 *
 * @param id Plan id.
 * @param deps Ports.
 * @returns Resumed plan, or null if not stored.
 */
export async function resumePlan(id: string, deps: HopDeps): Promise<HopPlan | null> {
  return withPlanLock(id, async () => {
    const loaded = await deps.store.load(id);
    if (loaded === null) return null;
    validatePlan(loaded);
    let plan = loaded;
    for (let i = 0; i < plan.legs.length; i++) plan = await resumeLegUnlocked(plan, i, deps);
    return plan;
  });
}
