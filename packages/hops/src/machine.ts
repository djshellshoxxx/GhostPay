import { assertTestnet } from './guard.js';
import { HopError, OVERDUE_MS, type HopAttempt, type HopEvent, type HopLeg, type HopPlan, type HopState } from './types.js';

function illegal(): never {
  throw new HopError('ILLEGAL_TRANSITION', 'illegal leg transition');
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
    const { nonce, deadlineS, txHash, attempts, ...rest } = x;
    const prior: HopAttempt[] = [...(attempts ?? [])];
    if (nonce !== undefined && deadlineS !== undefined) prior.push(txHash === undefined ? { nonce, deadlineS } : { nonce, deadlineS, txHash });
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
 * Pure leg state machine. Total: every event either returns a new plan or throws
 * `ILLEGAL_TRANSITION`; the input plan is never mutated.
 *
 * @remarks Persist-before-sign (HOP-REQ-8): `beginSigning` stores the nonce and deadline; `submitted`
 * is refused without a stored nonce. Legs run strictly in order: `beginSigning` on leg `j` needs leg
 * `j-1` confirmed. When a leg confirms, the next leg's due time is `confirmedAt + its drawn delay`
 * (only if that leg is still `planned`). `revertToDue` and `retry` keep the abandoned order in
 * `attempts`; `confirmed` is also accepted from `due`/`failed` when such an attempt (or a kept
 * nonce) exists, for an order that landed after it was given up.
 *
 * @param plan Current plan.
 * @param ev Event.
 * @returns Next plan.
 * @throws {HopError} `ILLEGAL_TRANSITION`, `MAINNET_FORBIDDEN`.
 */
export function reduce(plan: HopPlan, ev: HopEvent): HopPlan {
  assertTestnet(plan.chainId);
  if (ev.type === 'tick') {
    const legs = plan.legs.map((l) => (l.state === 'waiting' && ev.nowMs >= l.dueAtMs ? { ...l, state: 'due' as const } : l));
    return { ...plan, legs };
  }
  const l = legAt(plan, ev.leg);
  switch (ev.type) {
    case 'beginSigning': {
      expect(l, 'due');
      if (ev.leg > 0 && legAt(plan, ev.leg - 1).state !== 'confirmed') illegal();
      if (ev.nonce < 0n || ev.deadlineS <= 0n) illegal();
      return setLeg(plan, ev.leg, { state: 'signing', nonce: ev.nonce, deadlineS: ev.deadlineS });
    }
    case 'submitted':
      expect(l, 'signing');
      if (l.nonce === undefined) illegal();
      return setLeg(plan, ev.leg, { state: 'submitted', txHash: ev.txHash });
    case 'confirmed': {
      // From an in-flight order (needs its nonce), or from `due`/`failed` when an earlier attempt landed.
      expect(l, 'signing', 'submitted', 'due', 'failed');
      if ((l.state === 'signing' || l.state === 'submitted') && l.nonce === undefined) illegal();
      if ((l.state === 'due' || l.state === 'failed') && (l.attempts ?? []).length === 0 && l.nonce === undefined) illegal();
      let next = setLeg(plan, ev.leg, { state: 'confirmed' });
      const n = plan.legs[ev.leg + 1];
      // Only an untouched successor starts its timer: a cancelled or failed leg stays as it is (HOPS-REC-3).
      if (n?.state === 'planned') next = setLeg(next, ev.leg + 1, { state: 'waiting', dueAtMs: ev.nowMs + n.delayMs });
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
