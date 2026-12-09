import { assertTestnet } from './guard.js';
import { HopError, MAX_ATTEMPTS, OVERDUE_MS, type HopAttempt, type HopEvent, type HopLeg, type HopPlan, type HopState } from './types.js';

function illegal(): never {
  throw new HopError('ILLEGAL_TRANSITION', 'illegal leg transition');
}

const UINT256_MAX = (1n << 256n) - 1n;

/** Clock values the machine writes must survive `parsePlan` (non-negative safe integers, HOPS-E-5). */
function clockMs(v: number): number {
  if (!Number.isSafeInteger(v) || v < 0) throw new HopError('INVALID_INPUT', 'clock value');
  return v;
}

/** The leg's current order as an attempt record (or null when it has none). */
function currentOrder(l: HopLeg): HopAttempt | null {
  if (l.nonce === undefined || l.deadlineS === undefined) return null;
  let a: HopAttempt = { nonce: l.nonce, deadlineS: l.deadlineS };
  if (l.txHash !== undefined) a = { ...a, txHash: l.txHash };
  if (l.amount !== undefined) a = { ...a, amount: l.amount };
  if (l.fee !== undefined) a = { ...a, fee: l.fee };
  return a;
}

const ORDER_KEYS: ReadonlySet<string> = new Set(['nonce', 'deadlineS', 'txHash', 'amount', 'fee', 'attempts']);

/** The leg without its current order and history (the base for rewriting both). */
function withoutOrder(l: HopLeg): HopLeg {
  return Object.fromEntries(Object.entries(l).filter(([k]) => !ORDER_KEYS.has(k))) as unknown as HopLeg;
}

function setLeg(plan: HopPlan, i: number, patch: Partial<HopLeg>): HopPlan {
  const legs = plan.legs.map((l, idx) => (idx === i ? { ...l, ...patch } : l));
  return { ...plan, legs };
}

/**
 * Puts a leg back to `due`. Its current order (if any) moves to `attempts`, so a late landing can
 * still be detected and no evidence of a signed order is discarded (HOPS-REC-4/5/6).
 */
function backToDue(plan: HopPlan, i: number): HopPlan {
  const legs = plan.legs.map((x, idx): HopLeg => {
    if (idx !== i) return x;
    const cur = currentOrder(x);
    const rest = withoutOrder(x);
    const prior: HopAttempt[] = [...(x.attempts ?? [])];
    if (cur !== null) prior.push(cur);
    return prior.length > 0 ? { ...rest, state: 'due', attempts: prior } : { ...rest, state: 'due' };
  });
  return { ...plan, legs };
}

function legAt(plan: HopPlan, i: number): HopLeg {
  const l = plan.legs[i];
  if (l === undefined) return illegal();
  return l;
}

function expect(l: HopLeg, ...states: HopState[]): void {
  if (!states.includes(l.state)) illegal();
}

/**
 * Confirms leg `i`. When the landed order is known and is an earlier attempt, it becomes the leg's
 * current order (its amount and fee feed the total fee limit of later legs) and the previous current
 * order moves to `attempts`, so no evidence is dropped.
 */
function confirmLeg(plan: HopPlan, i: number, landed: bigint | undefined): HopPlan {
  const l = legAt(plan, i);
  const k = landed === undefined ? -1 : (l.attempts ?? []).findIndex((a) => a.nonce === landed);
  if (k < 0) return setLeg(plan, i, { state: 'confirmed' });
  const attempts = [...(l.attempts ?? [])];
  const [hit] = attempts.splice(k, 1) as [HopAttempt];
  const cur = currentOrder(l);
  if (cur !== null) attempts.push(cur);
  const rest = withoutOrder(l);
  const leg: HopLeg = { ...rest, ...hit, state: 'confirmed', ...(attempts.length > 0 ? { attempts } : {}) };
  return { ...plan, legs: plan.legs.map((x, idx) => (idx === i ? leg : x)) };
}

/**
 * Pure leg state machine. Total: every event either returns a new plan or throws
 * `ILLEGAL_TRANSITION`; the input plan is never mutated.
 *
 * @remarks Persist-before-sign (HOP-REQ-8): `beginSigning` stores the nonce and deadline; `submitted`
 * is refused without a stored nonce. Legs run strictly in order: `beginSigning` on leg `j` needs leg
 * `j-1` confirmed. When a leg confirms, the next leg's due time is `confirmedAt + its drawn delay`
 * (only if that leg is still `planned`). `revertToDue` and `retry` keep the abandoned order in
 * `attempts`; `confirmed` is also accepted from `due`/`failed`/`cancelled` when such an attempt (or a
 * kept nonce) exists, for an order that landed after it was given up or cancelled. A leg signs at
 * most {@link MAX_ATTEMPTS} orders (`ATTEMPT_LIMIT`). Clock values it writes (`confirmed`) must be non-negative safe integers.
 *
 * @param plan Current plan.
 * @param ev Event.
 * @returns Next plan.
 * @throws {HopError} `ILLEGAL_TRANSITION`, `ATTEMPT_LIMIT`, `INVALID_INPUT` (clock), `MAINNET_FORBIDDEN`.
 */
export function reduce(plan: HopPlan, ev: HopEvent): HopPlan {
  assertTestnet(plan.chainId);
  if (ev.type === 'tick') {
    // A tick only compares; it writes no clock value.
    const legs = plan.legs.map((l) => (l.state === 'waiting' && ev.nowMs >= l.dueAtMs ? { ...l, state: 'due' as const } : l));
    return { ...plan, legs };
  }
  const l = legAt(plan, ev.leg);
  switch (ev.type) {
    case 'beginSigning': {
      expect(l, 'due');
      if (ev.leg > 0 && legAt(plan, ev.leg - 1).state !== 'confirmed') illegal();
      if (ev.nonce < 0n || ev.nonce > UINT256_MAX || ev.deadlineS <= 0n || ev.deadlineS > UINT256_MAX) illegal();
      // Bounded history (HOPS-E-2): a leg that has signed MAX_ATTEMPTS orders signs no more; cancel it.
      if ((l.attempts ?? []).length >= MAX_ATTEMPTS) throw new HopError('ATTEMPT_LIMIT', 'too many orders for one leg');
      const order: Partial<HopLeg> = { state: 'signing', nonce: ev.nonce, deadlineS: ev.deadlineS };
      if (ev.amount === undefined && ev.fee === undefined) return setLeg(plan, ev.leg, order);
      if (ev.amount === undefined || ev.fee === undefined || ev.fee < 0n || ev.amount <= ev.fee || ev.amount > UINT256_MAX) illegal();
      return setLeg(plan, ev.leg, { ...order, amount: ev.amount, fee: ev.fee });
    }
    case 'submitted':
      expect(l, 'signing');
      if (l.nonce === undefined) illegal();
      return setLeg(plan, ev.leg, ev.txHash === undefined ? { state: 'submitted' } : { state: 'submitted', txHash: ev.txHash });
    case 'confirmed': {
      // From an in-flight order (needs its nonce), or from `due`/`failed`/`cancelled` when an earlier
      // order landed after it was given up or cancelled (HOPS-REC-6, HOPS-E-7).
      expect(l, 'signing', 'submitted', 'due', 'failed', 'cancelled');
      clockMs(ev.nowMs);
      if ((l.state === 'signing' || l.state === 'submitted') && l.nonce === undefined) illegal();
      if ((l.state === 'due' || l.state === 'failed' || l.state === 'cancelled') && (l.attempts ?? []).length === 0 && l.nonce === undefined) illegal();
      let next = confirmLeg(plan, ev.leg, ev.nonce);
      const n = plan.legs[ev.leg + 1];
      // Only an untouched successor starts its timer: a cancelled or failed leg stays as it is (HOPS-REC-3).
      // A cancelled leg whose order landed anyway does not restart forwarding: its successor is cancelled.
      if (n?.state === 'planned') {
        next = l.state === 'cancelled'
          ? setLeg(next, ev.leg + 1, { state: 'cancelled' })
          : setLeg(next, ev.leg + 1, { state: 'waiting', dueAtMs: clockMs(ev.nowMs + n.delayMs) });
      }
      return next;
    }
    case 'revertToDue':
      expect(l, 'signing', 'submitted');
      return backToDue(plan, ev.leg);
    case 'retry':
      expect(l, 'failed');
      return backToDue(plan, ev.leg);
    case 'fail':
      expect(l, 'planned', 'waiting', 'due', 'signing', 'submitted');
      return setLeg(plan, ev.leg, { state: 'failed' });
    case 'cancel':
      expect(l, 'planned', 'waiting', 'due');
      return setLeg(plan, ev.leg, { state: 'cancelled' });
  }
}

/**
 * Legs that are `due` more than one hour past `dueAtMs` (HOP-UX-4 overdue notice).
 *
 * @param plan Plan.
 * @param nowMs Wall clock.
 * @returns Overdue legs.
 */
export function overdueLegs(plan: HopPlan, nowMs: number): HopLeg[] {
  return plan.legs.filter((l) => (l.state === 'due' || l.state === 'waiting') && nowMs > l.dueAtMs + OVERDUE_MS);
}

/**
 * True when every leg is confirmed.
 *
 * @param plan Plan.
 * @returns Completion flag.
 */
export function isComplete(plan: HopPlan): boolean {
  return plan.legs.every((l) => l.state === 'confirmed');
}
