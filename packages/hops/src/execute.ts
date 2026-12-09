import { getAddress, isAddress } from 'viem/utils';
import { buildPermitTypedData, buildSweepTypedData, signPermit, signSweep } from '@ghostpay/chain-adapters';
import { assertTestnet } from './guard.js';
import { reduce } from './machine.js';
import { totalFeeBps } from './plan.js';
import { randomUint256 } from './rand.js';
import { DIRECT_RELAYER_ID } from './relayerSelect.js';
import { assertNoPresign } from './store.js';
import { DEADLINE_WINDOW_S, HopError, MAX_LEG_FEE_BPS, type Address, type HopDeps, type HopLeg, type HopPlan, type HopQuote, type SweepSubmission } from './types.js';

/**
 * Total fee ceiling of a plan in bps. Plans stored before `maxTotalFeeBps` existed fall back to their modelled total,
 * which `planHops` accepted only when it did not exceed the cap the user chose.
 */
function feeBudgetBps(plan: HopPlan): bigint {
  const m = plan.maxTotalFeeBps;
  if (m === undefined) {
    const first = plan.legs[0] as HopLeg;
    return totalFeeBps(plan.legs.reduce((s, l) => s + l.expectedFee, 0n), first.expectedAmountIn);
  }
  if (!Number.isInteger(m) || m < 0 || m > 10_000) throw new HopError('INVALID_INPUT', 'maxTotalFeeBps');
  return BigInt(m);
}

/**
 * Highest fee this leg may have paid: its last signed order (`orderFee`, or the modelled fee on plans stored before that
 * was recorded) or any order dropped earlier by `revertToDue` that may still have landed (`maxOrderFee`).
 */
function highestFee(l: HopLeg): bigint {
  const last = l.orderFee ?? l.expectedFee;
  return l.maxOrderFee !== undefined && l.maxOrderFee > last ? l.maxOrderFee : last;
}

/**
 * Refuses a due-time quote that would push the fees paid by this plan past its total ceiling (same rounding as plan time).
 * Earlier legs are confirmed (legs run in order); each counts the highest fee it signed ({@link highestFee}). The source amount is what leg 1 carried (its balance now, when leg 1 is the one running).
 */
function assertFeeBudget(plan: HopPlan, legIndex: number, balance: bigint, fee: bigint): void {
  const first = plan.legs[0] as HopLeg;
  const source = legIndex === 0 ? balance : (first.orderAmount ?? first.expectedAmountIn);
  let paid = fee;
  for (const l of plan.legs.slice(0, legIndex)) paid += highestFee(l);
  if (totalFeeBps(paid, source) > feeBudgetBps(plan)) throw new HopError('FEE_CAP', 'total fee above limit');
}

/**
 * Due-time quote shape check, same rules as plan time (`fee` a bigint >= 0) and as the sweep builder
 * (`feeTo` distinct from owner, destination and the relayer contract); `expiresAtMs` a safe integer (a missing or NaN
 * expiry would otherwise never compare as stale). Runs before anything is persisted.
 */
function checkedQuote(q: HopQuote, from: Address, to: Address, sweepRelayer: Address): HopQuote {
  // Each field is read once: what is validated is exactly what is used (getters cannot change it afterwards).
  const fee: unknown = q.fee;
  const feeTo: unknown = q.feeTo;
  const expiresAtMs: unknown = q.expiresAtMs;
  if (typeof fee !== 'bigint' || fee < 0n) throw new HopError('INVALID_INPUT', 'quote');
  if (typeof expiresAtMs !== 'number' || !Number.isSafeInteger(expiresAtMs)) throw new HopError('INVALID_INPUT', 'quote');
  if (typeof feeTo !== 'string' || !isAddress(feeTo, { strict: false })) throw new HopError('INVALID_INPUT', 'quote');
  const payee = getAddress(feeTo);
  if ([from, to, sweepRelayer].some((a) => a.toLowerCase() === payee.toLowerCase())) throw new HopError('INVALID_INPUT', 'quote');
  return { fee, feeTo: payee, expiresAtMs };
}

async function commit(plan: HopPlan, deps: HopDeps): Promise<HopPlan> {
  assertNoPresign(plan);
  await deps.store.save(plan);
  return plan;
}

/**
 * Executes one leg: fresh quote, balance read, persist-before-sign, sign inside the key scope, submit.
 *
 * @remarks Nothing is signed while waiting (Feature 6 rule); this runs only when the leg is `due`
 * and the session gate authorises it. Order: `owner = leg.from`, `destination = leg.to`,
 * `amount = on-chain balance now`, `deadline = now + 900 s`, fresh random nonce. Requests carry no
 * plan id and no reference to other legs (HOP-RLY-2). The quote is checked against the 300 bps leg cap and the plan's
 * total ceiling: fees of the earlier legs plus this fee stay within `maxTotalFeeBps` of the source amount (plan-time rounding).
 * @security The key exists only inside `addrs.withSecretAt`. Stored state never contains a signature.
 *
 * @param plan Plan.
 * @param legIndex Leg to run.
 * @param deps Ports.
 * @returns Updated plan (`submitted`), or the unchanged plan if the session gate declines.
 * @throws {HopError} `NOT_DUE`, `QUOTE_STALE`, `FEE_CAP`, `AMOUNT_TOO_SMALL`, `ILLEGAL_TRANSITION`, `DIRECT_UNSUPPORTED`, `INVALID_INPUT`.
 */
export async function runHopLeg(plan: HopPlan, legIndex: number, deps: HopDeps): Promise<HopPlan> {
  assertTestnet(plan.chainId);
  const now0 = deps.wallClockMs();
  let cur = reduce(plan, { type: 'tick', nowMs: now0 });
  const leg = cur.legs[legIndex];
  if (leg === undefined) throw new HopError('ILLEGAL_TRANSITION', 'no such leg');
  if (leg.state === 'waiting' || leg.state === 'planned') throw new HopError('NOT_DUE', 'leg is not due');
  if (leg.state !== 'due') throw new HopError('ILLEGAL_TRANSITION', 'leg is not due');
  if (leg.relayerId === DIRECT_RELAYER_ID) throw new HopError('DIRECT_UNSUPPORTED', 'direct submission is not implemented');
  if (!(await deps.signWithSession.authorize(leg))) return cur;

  // Destination first: an older order landing between the two reads then shows as an empty source (refused below),
  // never as destination growth on top of this snapshot.
  const destBalance = await deps.chain.tokenBalance(plan.token, leg.to);
  const balance = await deps.chain.tokenBalance(plan.token, leg.from);
  if (balance <= 0n) throw new HopError('AMOUNT_TOO_SMALL', 'nothing to sweep');
  const quote = checkedQuote(
    await deps.relayer.quote(leg.relayerId, { chainId: plan.chainId, token: plan.token, amount: balance.toString() }),
    leg.from, leg.to, deps.sweepRelayer,
  );
  const now1 = deps.wallClockMs();
  if (quote.expiresAtMs <= now1) throw new HopError('QUOTE_STALE', 'quote expired');
  if (balance <= quote.fee) throw new HopError('AMOUNT_TOO_SMALL', 'balance does not exceed fee');
  if (quote.fee * 10_000n > balance * BigInt(MAX_LEG_FEE_BPS)) throw new HopError('FEE_CAP', 'leg fee above 300 bps');
  assertFeeBudget(cur, legIndex, balance, quote.fee);

  const nonce = randomUint256(deps.rng);
  const deadlineS = BigInt(Math.floor(now1 / 1000) + DEADLINE_WINDOW_S);
  // Persist before sign.
  cur = await commit(reduce(cur, { type: 'beginSigning', leg: legIndex, nonce, deadlineS, amount: balance, fee: quote.fee, destBalance }), deps);

  const order = {
    token: plan.token,
    owner: leg.from,
    destination: leg.to,
    feeTo: quote.feeTo,
    amount: balance,
    fee: quote.fee,
    deadline: deadlineS,
    nonce,
  };
  const submission = await deps.addrs.withSecretAt(leg.fromIndex, async (secret) => {
    const td = buildSweepTypedData(plan.chainId, deps.sweepRelayer, order);
    const permitTd = await buildPermitTypedData({
      chainId: plan.chainId,
      token: plan.token,
      owner: leg.from,
      spender: deps.sweepRelayer,
      value: balance,
      deadline: deadlineS,
      reader: deps.chain.permitReader,
    });
    const sig = await signSweep(td, secret);
    const pSig = await signPermit(permitTd, secret);
    const body: SweepSubmission = {
      chainId: plan.chainId,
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
}

/**
 * Spec 4.4 balance evidence that an earlier order for this leg landed under another nonce (two signed orders, the first
 * judged dead too early): the source is empty and the destination grew, since the snapshot taken before the last order was
 * signed, by at least what any order signed for this leg delivers (`orderAmount` minus {@link highestFee}). A destination that
 * already held funds (external address) or a source emptied elsewhere is therefore not taken for a landed sweep. Legs stored
 * without `orderAmount` or `destBalanceBefore` carry no evidence: false.
 */
async function landedElsewhere(token: Address, leg: HopLeg, deps: HopDeps): Promise<boolean> {
  const { orderAmount, destBalanceBefore } = leg;
  if (orderAmount === undefined || destBalanceBefore === undefined) return false;
  if ((await deps.chain.tokenBalance(token, leg.from)) !== 0n) return false;
  return (await deps.chain.tokenBalance(token, leg.to)) - destBalanceBefore >= orderAmount - highestFee(leg);
}

/**
 * Crash recovery for a leg left in `signing` or `submitted`.
 *
 * @remarks Reads `nonceUsed(owner, nonce)` (reveals the address to the RPC; the UI flags this).
 * Used nonce: `confirmed`. Unused and still inside the deadline: unchanged (the signed order may still land).
 * Unused and past the order deadline: reads the source and destination token balances (spec 4.4); `confirmed` only on
 * the evidence of {@link landedElsewhere}, otherwise back to `due` (no evidence: the leg is left for the user to check).
 *
 * @param plan Plan.
 * @param legIndex Leg.
 * @param deps Ports.
 * @returns Updated plan.
 */
export async function resumeLeg(plan: HopPlan, legIndex: number, deps: HopDeps): Promise<HopPlan> {
  assertTestnet(plan.chainId);
  const leg = plan.legs[legIndex];
  if (leg === undefined) throw new HopError('ILLEGAL_TRANSITION', 'no such leg');
  if (leg.state !== 'signing' && leg.state !== 'submitted') return plan;
  if (leg.nonce === undefined || leg.deadlineS === undefined) throw new HopError('ILLEGAL_TRANSITION', 'missing nonce');
  const now = deps.wallClockMs();
  if (await deps.chain.nonceUsed(leg.from, leg.nonce)) {
    return commit(reduce(plan, { type: 'confirmed', leg: legIndex, nowMs: now }), deps);
  }
  if (BigInt(Math.floor(now / 1000)) > leg.deadlineS) {
    const landed = await landedElsewhere(plan.token, leg, deps);
    return commit(reduce(plan, landed ? { type: 'confirmed', leg: legIndex, nowMs: now } : { type: 'revertToDue', leg: legIndex }), deps);
  }
  return plan;
}

/**
 * Loads a plan and resolves every `signing`/`submitted` leg.
 *
 * @param id Plan id.
 * @param deps Ports.
 * @returns Resumed plan, or null if not stored.
 */
export async function resumePlan(id: string, deps: HopDeps): Promise<HopPlan | null> {
  const loaded = await deps.store.load(id);
  if (loaded === null) return null;
  let plan = loaded;
  for (let i = 0; i < plan.legs.length; i++) plan = await resumeLeg(plan, i, deps);
  return plan;
}
