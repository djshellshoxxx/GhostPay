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
  DEFAULT_MAX_TOTAL_FEE_BPS,
  HopError,
  MAX_LEG_FEE_BPS,
  type Address,
  type HopDeps,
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
const planLocks = new Map<string, Promise<void>>();

/**
 * Runs `fn` after every earlier call for the same plan id in this realm has settled (HOPS-REC-1/2).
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

/** The stored plan is authoritative once it exists; a caller snapshot is used only before the first save. */
async function authoritative(plan: HopPlan, deps: HopDeps): Promise<HopPlan> {
  const stored = await deps.store.load(plan.id);
  const base = stored ?? plan;
  assertTestnet(base.chainId);
  validatePlan(base);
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
    if (await deps.chain.nonceUsed(leg.from, a.nonce)) return commit(reduce(plan, { type: 'confirmed', leg: i, nowMs }), deps);
  }
  const nowS = BigInt(Math.floor(nowMs / 1000));
  if (earlier.some((a) => nowS <= a.deadlineS + BigInt(DEADLINE_SKEW_S))) {
    throw new HopError('ATTEMPT_PENDING', 'an earlier order of this leg may still land');
  }
  return null;
}

/** Rejects malformed or unsafe relayer quotes before anything is persisted or signed (HOPS-FIN-2/6). */
function checkQuote(q: HopQuote, leg: HopPlan['legs'][number], token: Address, sweepRelayer: Address, nowMs: number): Address {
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
 * Executes one leg: fresh quote, balance read, persist-before-sign, sign inside the key scope, submit.
 *
 * @remarks Nothing is signed while waiting (Feature 6 rule); this runs only when the leg is `due`
 * and the session gate authorises it. Order: `owner = leg.from`, `destination = leg.to`,
 * `amount = on-chain balance now`, `deadline = now + 900 s`, fresh random nonce. Requests carry no
 * plan id and no reference to other legs (HOP-RLY-2). Calls for one plan id are serialised in this
 * realm and start from the stored plan when one exists, so a stale snapshot cannot sign twice. An
 * earlier order of the leg confirms it if it landed and blocks a new order while it could still
 * land. The relayer quote is validated, and both the per-leg (300 bps) and the plan's total fee
 * limit are enforced against the realised amounts, before the `signing` state is persisted.
 * @security The key exists only inside `addrs.withSecretAt`. Stored state never contains a signature.
 *
 * @param plan Plan (used only until the plan has been stored once).
 * @param legIndex Leg to run.
 * @param deps Ports.
 * @returns Updated plan (`submitted`, or `confirmed` from a landed earlier order), or the unchanged plan if the session gate declines.
 * @throws {HopError} `NOT_DUE`, `QUOTE_STALE`, `FEE_CAP`, `AMOUNT_TOO_SMALL`, `ILLEGAL_TRANSITION`, `DIRECT_UNSUPPORTED`, `ATTEMPT_PENDING`, `INVALID_INPUT`.
 */
export async function runHopLeg(plan: HopPlan, legIndex: number, deps: HopDeps): Promise<HopPlan> {
  assertTestnet(plan.chainId);
  return withPlanLock(plan.id, async () => {
    const base = await authoritative(plan, deps);
    const now0 = deps.wallClockMs();
    let cur = reduce(base, { type: 'tick', nowMs: now0 });
    const leg = cur.legs[legIndex];
    if (leg === undefined) throw new HopError('ILLEGAL_TRANSITION', 'no such leg');
    if (leg.state === 'waiting' || leg.state === 'planned') throw new HopError('NOT_DUE', 'leg is not due');
    if (leg.state !== 'due') throw new HopError('ILLEGAL_TRANSITION', 'leg is not due');
    if (leg.relayerId === DIRECT_RELAYER_ID) throw new HopError('DIRECT_UNSUPPORTED', 'direct submission is not implemented');
    const settled = await settleEarlier(cur, legIndex, deps, now0);
    if (settled !== null) return settled;
    if (!(await deps.signWithSession.authorize(leg))) return cur;

    const balance = await deps.chain.tokenBalance(base.token, leg.from);
    if (balance <= 0n) throw new HopError('AMOUNT_TOO_SMALL', 'nothing to sweep');
    const quote = await deps.relayer.quote(leg.relayerId, { chainId: base.chainId, token: base.token, amount: balance.toString() });
    const now1 = deps.wallClockMs();
    const feeTo = checkQuote(quote, leg, base.token, deps.sweepRelayer, now1);
    if (balance <= quote.fee) throw new HopError('AMOUNT_TOO_SMALL', 'balance does not exceed fee');
    if (quote.fee * BPS > balance * BigInt(MAX_LEG_FEE_BPS)) throw new HopError('FEE_CAP', 'leg fee above 300 bps');
    // Total limit (HOPS-FIN-1): fees realised so far plus this fee, against the plan's starting amount.
    // Leg 0 measures from its own balance; later legs only hold what earlier sweeps delivered (plus any extra deposit).
    const first = base.legs[0] as HopPlan['legs'][number];
    const start = legIndex === 0 ? balance : first.expectedAmountIn;
    const realised = start - (balance - quote.fee);
    if (realised * BPS > BigInt(base.maxTotalFeeBps ?? DEFAULT_MAX_TOTAL_FEE_BPS) * start) {
      throw new HopError('FEE_CAP', 'total fee above the plan limit');
    }

    const nonce = randomUint256(deps.rng);
    const deadlineS = BigInt(Math.floor(now1 / 1000) + DEADLINE_WINDOW_S);
    // Persist before sign.
    cur = await commit(reduce(cur, { type: 'beginSigning', leg: legIndex, nonce, deadlineS }), deps);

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
    const { txHash } = await deps.relayer.submit(leg.relayerId, submission);
    return commit(reduce(cur, { type: 'submitted', leg: legIndex, txHash }), deps);
  });
}

async function resumeLegUnlocked(plan: HopPlan, legIndex: number, deps: HopDeps): Promise<HopPlan> {
  const leg = plan.legs[legIndex];
  if (leg === undefined) throw new HopError('ILLEGAL_TRANSITION', 'no such leg');
  const now = deps.wallClockMs();
  if (leg.state === 'due' || leg.state === 'failed') {
    // An order given up earlier may have landed late: confirm from it (HOPS-REC-6, FIN-3).
    const earlier = [...(leg.attempts ?? [])];
    if (leg.nonce !== undefined) earlier.push({ nonce: leg.nonce, deadlineS: leg.deadlineS ?? 0n });
    for (const a of earlier) {
      if (await deps.chain.nonceUsed(leg.from, a.nonce)) return commit(reduce(plan, { type: 'confirmed', leg: legIndex, nowMs: now }), deps);
    }
    return plan;
  }
  if (leg.state !== 'signing' && leg.state !== 'submitted') return plan;
  if (leg.nonce === undefined || leg.deadlineS === undefined) throw new HopError('ILLEGAL_TRANSITION', 'missing nonce');
  for (const a of [...(leg.attempts ?? []), { nonce: leg.nonce }]) {
    if (await deps.chain.nonceUsed(leg.from, a.nonce)) return commit(reduce(plan, { type: 'confirmed', leg: legIndex, nowMs: now }), deps);
  }
  if (BigInt(Math.floor(now / 1000)) > leg.deadlineS + BigInt(DEADLINE_SKEW_S)) {
    return commit(reduce(plan, { type: 'revertToDue', leg: legIndex }), deps);
  }
  return plan;
}

/**
 * Crash recovery for a leg left in `signing` or `submitted`, or given up (`due`/`failed`) with an earlier order.
 *
 * @remarks Reads `nonceUsed(owner, nonce)` (reveals the address to the RPC; the UI flags this).
 * Any used nonce of the leg (current or earlier attempt): `confirmed`. Unused and past the order
 * deadline plus {@link DEADLINE_SKEW_S}: back to `due`, keeping the order in `attempts`. Unused and
 * still inside that window: unchanged (the signed order may still land). Starts from the stored plan
 * when one exists.
 *
 * @param plan Plan (used only until the plan has been stored once).
 * @param legIndex Leg.
 * @param deps Ports.
 * @returns Updated plan.
 */
export async function resumeLeg(plan: HopPlan, legIndex: number, deps: HopDeps): Promise<HopPlan> {
  assertTestnet(plan.chainId);
  return withPlanLock(plan.id, async () => {
    const stored = await deps.store.load(plan.id);
    if (stored === null) return resumeLegUnlocked(plan, legIndex, deps);
    validatePlan(stored);
    return resumeLegUnlocked(stored, legIndex, deps);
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
