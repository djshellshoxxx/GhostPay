/**
 * Milestone F: deterministic seeded fast-check campaigns for @ghostpay/hops.
 *
 * Budget: `HOPS_FUZZ` unset runs a smoke budget (about 1.5 % of full, CI-safe); `HOPS_FUZZ=full` runs the
 * full budgets. Every `fc.assert` uses a fixed seed (0x484f5046 + campaign index) so a failure is
 * reproducible by simply re-running. Each campaign prints one `[hops-fuzz]` line.
 *
 * Generator domain notes (not weakened assertions): state-machine events use values the executor can
 * produce (uint256 nonces/deadlines, non-negative safe-integer clocks), because `reduce` is typed on
 * `bigint`/`number` and `serializePlan`/`parsePlan` legitimately restrict persisted values to those ranges.
 */
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { getAddress } from 'viem/utils';
import { secretScalarFromBytes, unsafeRevealSecret } from '@ghostpay/core-crypto';
import { planHops, validatePlan, fingerprintReport, previewCost } from './plan.js';
import { reduce, isComplete } from './machine.js';
import { runHopLeg, resumeLeg, resumePlan } from './execute.js';
import { parsePlan, serializePlan, assertNoPresign, createMemoryPlanStore } from './store.js';
import { SimEnv, seededRng } from './stub.testutil.js';
import { makePlan, TOKEN, DELAY } from './helpers.testutil.js';
import {
  DEADLINE_SKEW_S,
  HopError,
  MAX_ATTEMPTS,
  type Address,
  type Hex,
  type HopAddressSource,
  type HopEvent,
  type HopPlan,
  type HopPlanInput,
  type HopState,
  type PlanStore,
  type SweepSubmission,
} from './types.js';

const FULL = process.env['HOPS_FUZZ'] === 'full';
const SMOKE_FRACTION = 0.015;
const BASE_SEED = 0x484f5046;
const budget = (full: number): number => (FULL ? full : Math.max(20, Math.round(full * SMOKE_FRACTION)));
const metrics: Record<string, number> = {};
const bump = (k: string, n = 1): void => {
  metrics[k] = (metrics[k] ?? 0) + n;
};
const TEST_TIMEOUT = FULL ? 3_600_000 : 120_000;

/** Runs one campaign body, then prints the one-line report (also when the body throws). */
async function campaign(name: string, index: number, requested: number, body: (seed: number, tick: () => void) => void | Promise<void>): Promise<void> {
  const seed = BASE_SEED + index;
  const t0 = performance.now();
  let executed = 0;
  for (const k of Object.keys(metrics)) delete metrics[k];
  const protoBefore = Object.getOwnPropertyNames(Object.prototype).sort().join(',');
  try {
    await body(seed, () => {
      executed++;
    });
    expect(Object.getOwnPropertyNames(Object.prototype).sort().join(',')).toBe(protoBefore);
  } finally {
    process.stdout.write(`[hops-fuzz] ${name} seed=${seed} runs=${requested} ms=${Math.round(performance.now() - t0)} executed=${executed}${Object.entries(metrics).map(([k, v]) => ` ${k}=${v}`).join('')}\n`);
  }
}

function at<T>(arr: readonly T[], i: number): T {
  const v = arr[i];
  if (v === undefined) throw new Error(`index ${i} out of range`);
  return v;
}

function deepFreeze<T>(v: T): T {
  if (v !== null && typeof v === 'object' && !Object.isFrozen(v)) {
    Object.freeze(v);
    for (const x of Object.values(v)) deepFreeze(x);
  }
  return v;
}

const UINT256_MAX = (1n << 256n) - 1n;
const FORBIDDEN_KEY = /sig|signature|rawTx|privateKey|secret/i;
const HEX_TX: Hex = `0x${'ab'.repeat(32)}`;

function hexAddr(n: bigint): Address {
  return getAddress(`0x${n.toString(16).padStart(40, '0')}`);
}

/** Cheap deterministic address source: distinct checksummed addresses from a counter, never signs. */
function counterSource(startIndex = 0): HopAddressSource {
  let n = 0;
  return {
    next: () => {
      n++;
      return Promise.resolve({ index: startIndex + n, address: hexAddr((1n << 100n) + BigInt(n)) });
    },
    withSecretAt: () => Promise.reject(new Error('cheap source cannot sign')),
  };
}

const FAKE_SOURCE: Address = hexAddr(0xabcdef01n);

function collectKeys(v: unknown, out: string[]): void {
  if (v !== null && typeof v === 'object') {
    for (const [k, x] of Object.entries(v)) {
      out.push(k);
      collectKeys(x, out);
    }
  }
}

// ---------------------------------------------------------------------------------------------------------
// 1. parser
// ---------------------------------------------------------------------------------------------------------

/** Parser property: HopError or a fully consistent plan. Anything else is a failure. */
function checkParse(text: string): void {
  let parsed: HopPlan;
  try {
    parsed = parsePlan(text);
  } catch (e) {
    if (e instanceof HopError) {
      bump('hopError');
      return;
    }
    throw new Error(`parsePlan threw a non-HopError: ${e instanceof Error ? `${e.name}: ${e.message}` : String(e)}`, { cause: e });
  }
  bump('parsedOk');
  validatePlan(parsed);
  assertNoPresign(parsed);
  const again = serializePlan(parsed);
  expect(parsePlan(again)).toEqual(parsed);
  expect(serializePlan(parsePlan(again))).toBe(again);
  const keys: string[] = [];
  collectKeys(JSON.parse(again), keys);
  for (const k of keys) if (FORBIDDEN_KEY.test(k)) throw new Error(`serializePlan emitted forbidden key ${k}`);
}

type Json = unknown;

const ADD_KEYS = ['x', 'sig', 'signature', 'rawTx', 'privateKey', 'secret', 'Secret', '__proto__', 'constructor', 'prototype', 'toString', '__big__', 'nonce', 'attempts', 'txHash', 'deadlineS', 'legs', 'id', ''];
const SWAP_VALUES: readonly Json[] = [null, true, false, 0, -1, 1.5, 'str', '', [], {}, [[]], { a: 1 }, { __big__: '1' }, '0x', 'planned'];
const BOUNDARY_NUMBERS: readonly number[] = [0, -0, -1, 1, 2 ** 31 - 1, 2 ** 31, 2 ** 32, 2 ** 53 - 1, 2 ** 53, 2 ** 53 + 2, 1e21, 1e308, Number.MAX_VALUE, Number.MIN_VALUE, -(2 ** 53), 11155111, 84532, 31337, 1];
const BAD_BIG: readonly Json[] = [
  '', '-1', '+1', '1e5', '0x10', ' 1', '1 ', '01', '١٢٣', '9'.repeat(78), '9'.repeat(79), '1'.repeat(200), 5, null, ['1'], { __big__: '1' }, true,
  '115792089237316195423570985008687907853269984665640564039457584007913129639935',
  '115792089237316195423570985008687907853269984665640564039457584007913129639936',
];

const mutationArb = fc.record({
  kind: fc.integer({ min: 0, max: 9 }),
  c: fc.nat(1000),
  k: fc.nat(1000),
  v: fc.nat(1000),
  n: fc.nat(300_000),
});
type Mutation = typeof mutationArb extends fc.Arbitrary<infer T> ? T : never;

function containers(root: Json): { node: Record<string, unknown> | unknown[]; }[] {
  const out: { node: Record<string, unknown> | unknown[] }[] = [];
  const walk = (v: unknown): void => {
    if (v !== null && typeof v === 'object') {
      out.push({ node: v as Record<string, unknown> | unknown[] });
      for (const x of Object.values(v)) walk(x);
    }
  };
  walk(root);
  return out;
}

function setOwn(node: Record<string, unknown>, key: string, value: unknown): void {
  Object.defineProperty(node, key, { value: structuredClone(value), enumerable: true, writable: true, configurable: true });
}

function applyMutation(root: Json, m: Mutation): void {
  const cs = containers(root);
  if (cs.length === 0) return;
  const { node } = at(cs, m.c % cs.length);
  if (Array.isArray(node)) {
    if (node.length === 0) {
      node.push(structuredClone(at(SWAP_VALUES, m.v % SWAP_VALUES.length)));
      return;
    }
    const i = m.k % node.length;
    if (m.kind % 3 === 0) node.splice(i, 1);
    else if (m.kind % 3 === 1) node.splice(i, 0, structuredClone(node[i]));
    else node[i] = structuredClone(at(SWAP_VALUES, m.v % SWAP_VALUES.length));
    return;
  }
  const keys = Object.keys(node);
  const key = keys.length === 0 ? 'x' : at(keys, m.k % keys.length);
  switch (m.kind) {
    case 0:
      delete node[key];
      break;
    case 1:
      setOwn(node, at(ADD_KEYS, m.k % ADD_KEYS.length), at(SWAP_VALUES, m.v % SWAP_VALUES.length));
      break;
    case 2:
      setOwn(node, key, at(SWAP_VALUES, m.v % SWAP_VALUES.length));
      break;
    case 3:
      setOwn(node, key, at(BOUNDARY_NUMBERS, m.v % BOUNDARY_NUMBERS.length));
      break;
    case 4:
      setOwn(node, key, 'a'.repeat(m.n + 1));
      break;
    case 5:
      setOwn(node, key, { __big__: at(BAD_BIG, m.v % BAD_BIG.length) });
      break;
    case 6:
      setOwn(node, key, m.v % 2 === 0 ? { __big__: '1', extra: at(BAD_BIG, m.k % BAD_BIG.length) } : { [`__big__`]: '1', __proto__x: 1 });
      break;
    case 7:
      setOwn(node, m.v % 2 === 0 ? '__proto__' : 'constructor', m.k % 2 === 0 ? { polluted: true, prototype: { polluted: true } } : [1, 2]);
      break;
    case 8: {
      const other = keys.length === 0 ? 'x' : at(keys, m.v % keys.length);
      const a = node[key];
      setOwn(node, key, node[other]);
      setOwn(node, other, a);
      break;
    }
    default:
      setOwn(node, key, node[at(keys.length === 0 ? ['x'] : keys, m.v % Math.max(1, keys.length))]);
  }
}

const textMutArb = fc.record({ kind: fc.integer({ min: 0, max: 5 }), pos: fc.nat(100_000), ch: fc.string({ maxLength: 3, unit: 'binary' }) });

function applyTextMutation(text: string, t: { kind: number; pos: number; ch: string }): string {
  const p = text.length === 0 ? 0 : t.pos % text.length;
  switch (t.kind) {
    case 1:
      return text.slice(0, p);
    case 2:
      return text.slice(0, p) + t.ch + text.slice(p);
    case 3:
      return text.slice(0, p) + text.slice(p + 1);
    case 4:
      return text.replace('"id":', '"id":"00000000000000000000000000000000","id":');
    case 5:
      return `${text} ${t.ch}`;
    default:
      return text;
  }
}

async function richBaseTexts(): Promise<string[]> {
  const { env, plan } = await makePlan({ hops: 3 }, 1_000_000_000n, 'fuzz-parser');
  const fresh = serializePlan(plan);
  let p = reduce(plan, { type: 'tick', nowMs: Number.MAX_SAFE_INTEGER / 2 });
  p = reduce(p, { type: 'beginSigning', leg: 0, nonce: 7n, deadlineS: 1_700_000_900n });
  p = reduce(p, { type: 'submitted', leg: 0, txHash: HEX_TX });
  p = reduce(p, { type: 'revertToDue', leg: 0 });
  p = reduce(p, { type: 'beginSigning', leg: 0, nonce: UINT256_MAX, deadlineS: 1_700_001_900n });
  p = reduce(p, { type: 'submitted', leg: 0, txHash: HEX_TX });
  const mid = serializePlan(p);
  p = reduce(p, { type: 'confirmed', leg: 0, nowMs: env.nowMs });
  p = reduce(p, { type: 'tick', nowMs: Number.MAX_SAFE_INTEGER / 2 });
  p = reduce(p, { type: 'beginSigning', leg: 1, nonce: 99n, deadlineS: 1_700_002_000n });
  const rich = serializePlan(p);
  const failed = serializePlan(reduce(p, { type: 'fail', leg: 1 }));
  return [fresh, mid, rich, failed];
}

describe('hops fuzz campaigns', () => {
  it('1. parser: parsePlan is HopError-or-consistent on arbitrary and mutated input', async () => {
    const bases = await richBaseTexts();
    for (const b of bases) checkParse(b);
    const total = budget(50_000);
    const runsA = Math.round(total * 0.2);
    const runsB = Math.round(total * 0.2);
    const runsC = total - runsA - runsB;

    await campaign('parser-strings', 1, runsA, (seed, tick) => {
      const planish = fc.constantFrom(...bases).chain((b) => fc.record({ kind: fc.integer({ min: 0, max: 3 }), pos: fc.nat(100_000), ch: fc.string({ maxLength: 3 }) }).map((t) => applyTextMutation(b, t)));
      fc.assert(
        fc.property(fc.oneof(fc.string({ unit: 'binary' }), fc.string(), fc.json().map((j) => j), planish, fc.constantFrom('', '{}', '[]', 'null', '"x"', '{"legs":[]}', '{"__big__":"1"}')), (s) => {
          tick();
          checkParse(s);
        }),
        { seed, numRuns: runsA },
      );
    });

    await campaign('parser-json', 2, runsB, (seed, tick) => {
      const keyArb = fc.constantFrom('legs', 'chainId', '__big__', '__proto__', 'constructor', 'id', 'state', 'nonce', 'attempts', 'weak', 'x', 'delay');
      fc.assert(
        fc.property(
          fc.oneof(
            fc.jsonValue(),
            fc.object({ key: keyArb, maxDepth: 3, values: [fc.constantFrom(31337, true, '1', null, 'planned'), fc.array(fc.jsonValue(), { maxLength: 3 }), fc.jsonValue()] }),
          ),
          (v) => {
            tick();
            checkParse(JSON.stringify(v));
          },
        ),
        { seed, numRuns: runsB },
      );
    });

    await campaign('parser-mutated', 3, runsC, (seed, tick) => {
      fc.assert(
        fc.property(
          fc.nat(bases.length - 1),
          fc.array(mutationArb, { minLength: 0, maxLength: 4 }),
          fc.option(textMutArb, { nil: undefined, freq: 4 }),
          (bi, ms, tm) => {
            tick();
            const tree: Json = JSON.parse(at(bases, bi), (_k, v: unknown) => v);
            for (const m of ms) applyMutation(tree, m);
            let text = JSON.stringify(tree);
            if (tm !== undefined) text = applyTextMutation(text, tm);
            checkParse(text);
          },
        ),
        { seed, numRuns: runsC },
      );
    });
  }, TEST_TIMEOUT);

  // -------------------------------------------------------------------------------------------------------
  // 2. arithmetic
  // -------------------------------------------------------------------------------------------------------

  it('2. arithmetic: planHops matches an independent fee-ladder oracle', async () => {
    type FeeSpec =
      | { kind: 'bps'; bps: number }
      | { kind: 'abs'; fee: bigint }
      | { kind: 'rel'; delta: number }
      | { kind: 'cap'; delta: number };
    const feeOf = (s: FeeSpec, a: bigint): bigint => {
      const raw = s.kind === 'bps' ? (a * BigInt(s.bps)) / 10_000n : s.kind === 'abs' ? s.fee : s.kind === 'rel' ? a + BigInt(s.delta) : (a * 300n) / 10_000n + BigInt(s.delta);
      return raw < 0n ? 0n : raw;
    };
    const specArb: fc.Arbitrary<FeeSpec> = fc.oneof(
      { weight: 5, arbitrary: fc.integer({ min: 0, max: 400 }).map((bps): FeeSpec => ({ kind: 'bps', bps })) },
      { weight: 2, arbitrary: fc.oneof(fc.bigInt({ min: 0n, max: 50n }), fc.bigInt({ min: 0n, max: UINT256_MAX })).map((fee): FeeSpec => ({ kind: 'abs', fee })) },
      { weight: 2, arbitrary: fc.integer({ min: -3, max: 3 }).map((delta): FeeSpec => ({ kind: 'rel', delta })) },
      { weight: 3, arbitrary: fc.integer({ min: -2, max: 2 }).map((delta): FeeSpec => ({ kind: 'cap', delta })) },
    );
    const balanceArb = fc.oneof(
      { weight: 3, arbitrary: fc.bigInt({ min: 1n, max: 2000n }) },
      { weight: 2, arbitrary: fc.bigInt({ min: 1n, max: 10n ** 12n }) },
      { weight: 3, arbitrary: fc.record({ n: fc.integer({ min: 0, max: 255 }), d: fc.integer({ min: -2, max: 2 }) }).map(({ n, d }) => { const v = (1n << BigInt(n)) + BigInt(d); return v < 1n ? 1n : v > UINT256_MAX ? UINT256_MAX : v; }) },
      { weight: 2, arbitrary: fc.bigInt({ min: 1n, max: UINT256_MAX }) },
      { weight: 1, arbitrary: fc.bigInt({ min: UINT256_MAX - 5n, max: UINT256_MAX }) },
    );
    const capArb = fc.oneof({ weight: 3, arbitrary: fc.integer({ min: 0, max: 10_000 }) }, { weight: 2, arbitrary: fc.constantFrom(0, 1, 150, 299, 300, 301, 500, 600, 1200, 10_000) });
    const rng = seededRng('fuzz-arith');
    const total = budget(50_000);

    await campaign('arithmetic', 4, total, async (seed, tick) => {
      await fc.assert(
        fc.asyncProperty(
          balanceArb,
          fc.integer({ min: 1, max: 4 }),
          fc.array(specArb, { minLength: 4, maxLength: 4 }),
          capArb,
          fc.boolean(),
          async (balance, hops, specs, maxBps, external) => {
            tick();
            // Oracle (independent of plan.ts helpers).
            let a = balance;
            const ladder: bigint[] = [a];
            const fees: bigint[] = [];
            let expected: 'ok' | 'AMOUNT_TOO_SMALL' | 'FEE_CAP' = 'ok';
            for (let j = 0; j < hops && expected === 'ok'; j++) {
              const fee = feeOf(at(specs, j), a);
              if (a <= fee) expected = 'AMOUNT_TOO_SMALL';
              else if (fee * 10_000n > a * 300n) expected = 'FEE_CAP';
              else {
                fees.push(fee);
                a -= fee;
                ladder.push(a);
              }
            }
            if (expected === 'ok' && (balance - a) * 10_000n > BigInt(maxBps) * balance) expected = 'FEE_CAP';

            const quoteCalls: bigint[] = [];
            const input: HopPlanInput = {
              chainId: 31337,
              token: TOKEN,
              source: FAKE_SOURCE,
              sourceIndex: 0,
              sourceBalance: balance,
              hops: hops as 1 | 2 | 3 | 4,
              delay: DELAY,
              finalDestination: external ? { kind: 'external', address: hexAddr(0xe27e41n) } : { kind: 'self-derived' },
              relayers: [{ id: 'a', url: 'http://a' }, { id: 'b', url: 'http://b' }],
              relayerSelection: 'rotate',
              quotes: (leg, amountIn) => {
                quoteCalls.push(amountIn);
                return Promise.resolve({ fee: feeOf(at(specs, leg - 1), amountIn), feeTo: hexAddr(0xfee0n), expiresAtMs: 1 });
              },
              maxTotalFeeBps: maxBps,
              ackWeak: true,
              handoff: 'none',
              tokenSupportsPermit: true,
            };
            let plan: HopPlan | undefined;
            let thrown: unknown;
            try {
              plan = await planHops(input, { addrs: counterSource(), rng, nowMs: () => 1_700_000_000_000 });
            } catch (e) {
              thrown = e;
            }
            if (expected !== 'ok') {
              if (!(thrown instanceof HopError)) throw new Error(`expected ${expected}, got ${plan === undefined ? String(thrown) : 'a plan'} (balance=${balance} hops=${hops} specs=${JSON.stringify(specs, (_k, v: unknown) => (typeof v === 'bigint' ? v.toString() : v))} cap=${maxBps})`);
              expect(thrown.code).toBe(expected);
              bump(expected);
              return;
            }
            if (plan === undefined) throw new Error(`oracle expected success, planHops threw ${thrown instanceof HopError ? thrown.code : String(thrown)} (balance=${balance} hops=${hops} cap=${maxBps})`);
            bump('planned');
            expect(plan.legs.length).toBe(hops);
            plan.legs.forEach((l, j) => {
              expect(l.expectedAmountIn).toBe(at(ladder, j));
              expect(l.expectedFee).toBe(at(fees, j));
              expect(l.expectedAmountIn - l.expectedFee).toBe(at(ladder, j + 1));
            });
            expect(quoteCalls).toEqual(ladder.slice(0, hops));
            const finalAmount = at(ladder, hops);
            expect(balance).toBe(finalAmount + fees.reduce((x, y) => x + y, 0n));
            expect(fingerprintReport(plan).ladder).toEqual(ladder);
            expect(previewCost(plan).perLeg.map((l) => l.fee)).toEqual(fees);
            validatePlan(plan);
            expect(parsePlan(serializePlan(plan))).toEqual(plan);
          },
        ),
        { seed, numRuns: total },
      );
    });
  }, TEST_TIMEOUT);

  // -------------------------------------------------------------------------------------------------------
  // 3. state machine
  // -------------------------------------------------------------------------------------------------------

  it('3. state machine: reduce() agrees with a reference model and keeps its invariants', async () => {
    interface MAttempt { nonce: bigint; deadlineS: bigint; txHash?: Hex }
    interface MLeg { state: HopState; nonce?: bigint; deadlineS?: bigint; txHash?: Hex; attempts: MAttempt[]; dueAtMs: number; delayMs: number }
    const ILLEGAL = 'illegal' as const;
    const LIMIT = 'limit' as const;
    const CLOCK = 'clock' as const;

    const basePlans: HopPlan[] = [];
    for (let k = 1; k <= 4; k++) {
      const input: HopPlanInput = {
        chainId: 31337, token: TOKEN, source: FAKE_SOURCE, sourceIndex: 0, sourceBalance: 10_000_000n, hops: k as 1 | 2 | 3 | 4, delay: DELAY,
        finalDestination: { kind: 'self-derived' }, relayers: [{ id: 'a', url: 'http://a' }, { id: 'b', url: 'http://b' }], relayerSelection: 'rotate',
        quotes: (_l, amt) => Promise.resolve({ fee: amt / 100n, feeTo: hexAddr(0xfee0n), expiresAtMs: 1 }),
        maxTotalFeeBps: 500, ackWeak: true, handoff: 'none', tokenSupportsPermit: true,
      };
      basePlans.push(deepFreeze(await planHops(input, { addrs: counterSource(), rng: seededRng(`fuzz-sm:${k}`), nowMs: () => 1_700_000_000_000 })));
    }

    const toModel = (p: HopPlan): MLeg[] =>
      p.legs.map((l) => ({ state: l.state, attempts: [...(l.attempts ?? [])], dueAtMs: l.dueAtMs, delayMs: l.delayMs, ...(l.nonce === undefined ? {} : { nonce: l.nonce }), ...(l.deadlineS === undefined ? {} : { deadlineS: l.deadlineS }), ...(l.txHash === undefined ? {} : { txHash: l.txHash }) }));
    const copyLeg = (l: MLeg): MLeg => ({ ...l, attempts: l.attempts.map((x) => ({ ...x })) });

    /** Reference semantics (from the reduce() doc comment). */
    const modelStep = (legs: readonly MLeg[], ev: HopEvent): MLeg[] | typeof ILLEGAL | typeof LIMIT | typeof CLOCK => {
      const next = legs.map(copyLeg);
      if (ev.type === 'tick') {
        for (const l of next) if (l.state === 'waiting' && ev.nowMs >= l.dueAtMs) l.state = 'due';
        return next;
      }
      if (!Number.isInteger(ev.leg) || ev.leg < 0 || ev.leg >= next.length) return ILLEGAL;
      const l = at(next, ev.leg);
      const toDue = (): void => {
        if (l.nonce !== undefined && l.deadlineS !== undefined) l.attempts.push({ nonce: l.nonce, deadlineS: l.deadlineS, ...(l.txHash === undefined ? {} : { txHash: l.txHash }) });
        delete l.nonce;
        delete l.deadlineS;
        delete l.txHash;
        l.state = 'due';
      };
      switch (ev.type) {
        case 'beginSigning':
          if (l.state !== 'due') return ILLEGAL;
          if (ev.leg > 0 && at(next, ev.leg - 1).state !== 'confirmed') return ILLEGAL;
          if (ev.nonce < 0n || ev.nonce > UINT256_MAX || ev.deadlineS <= 0n || ev.deadlineS > UINT256_MAX) return ILLEGAL;
          if (l.attempts.length >= MAX_ATTEMPTS) return LIMIT;
          l.state = 'signing';
          l.nonce = ev.nonce;
          l.deadlineS = ev.deadlineS;
          return next;
        case 'submitted':
          if (l.state !== 'signing' || l.nonce === undefined) return ILLEGAL;
          l.state = 'submitted';
          if (ev.txHash !== undefined) l.txHash = ev.txHash;
          return next;
        case 'confirmed': {
          const inFlight = l.state === 'signing' || l.state === 'submitted';
          const given = l.state === 'due' || l.state === 'failed' || l.state === 'cancelled';
          if (!inFlight && !given) return ILLEGAL;
          if (!Number.isSafeInteger(ev.nowMs) || ev.nowMs < 0) return CLOCK;
          if (inFlight && l.nonce === undefined) return ILLEGAL;
          if (given && l.attempts.length === 0 && l.nonce === undefined) return ILLEGAL;
          const wasCancelled = l.state === 'cancelled';
          l.state = 'confirmed';
          const n = next[ev.leg + 1];
          if (n !== undefined && n.state === 'planned') {
            if (wasCancelled) n.state = 'cancelled';
            else {
              if (!Number.isSafeInteger(ev.nowMs + n.delayMs)) return CLOCK;
              n.state = 'waiting';
              n.dueAtMs = ev.nowMs + n.delayMs;
            }
          }
          return next;
        }
        case 'revertToDue':
          if (l.state !== 'signing' && l.state !== 'submitted') return ILLEGAL;
          toDue();
          return next;
        case 'retry':
          if (l.state !== 'failed') return ILLEGAL;
          toDue();
          return next;
        case 'fail':
          if (!(['planned', 'waiting', 'due', 'signing', 'submitted'] as HopState[]).includes(l.state)) return ILLEGAL;
          l.state = 'failed';
          return next;
        case 'cancel':
          if (l.state !== 'planned' && l.state !== 'waiting' && l.state !== 'due') return ILLEGAL;
          l.state = 'cancelled';
          return next;
      }
    };

    const view = (l: { state: HopState; nonce?: bigint | undefined; deadlineS?: bigint | undefined; txHash?: string | undefined; attempts?: readonly { nonce: bigint; deadlineS: bigint; txHash?: string | undefined }[] | undefined; dueAtMs: number }): string =>
      `${l.state}|n=${l.nonce ?? '-'}|d=${l.deadlineS ?? '-'}|t=${l.txHash ?? '-'}|due=${l.dueAtMs}|a=${(l.attempts ?? []).map((x) => `${x.nonce}/${x.deadlineS}/${x.txHash ?? '-'}`).join(',')}`;

    const KINDS = ['tick', 'beginSigning', 'submitted', 'confirmed', 'revertToDue', 'fail', 'retry', 'cancel'] as const;
    const descArb = fc.record({
      kind: fc.oneof(
        { weight: 4, arbitrary: fc.constant(0) }, { weight: 7, arbitrary: fc.constant(1) }, { weight: 5, arbitrary: fc.constant(2) }, { weight: 5, arbitrary: fc.constant(3) },
        { weight: 3, arbitrary: fc.constant(4) }, { weight: 1, arbitrary: fc.constant(5) }, { weight: 2, arbitrary: fc.constant(6) }, { weight: 1, arbitrary: fc.constant(7) },
      ),
      legMode: fc.integer({ min: 0, max: 11 }),
      pick: fc.nat(1000),
      tm: fc.integer({ min: 0, max: 5 }),
      nonceMode: fc.integer({ min: 0, max: 5 }),
      nonceRand: fc.bigInt({ min: 0n, max: UINT256_MAX }),
      dlMode: fc.integer({ min: 0, max: 5 }),
      dlRand: fc.bigInt({ min: 0n, max: UINT256_MAX }),
      txByte: fc.integer({ min: 0, max: 255 }),
    });
    type Desc = typeof descArb extends fc.Arbitrary<infer T> ? T : never;

    const total = budget(20_000);
    await campaign('state-machine', 5, total, (seed, tick) => {
      fc.assert(
        fc.property(fc.integer({ min: 0, max: 3 }), fc.array(descArb, { minLength: 1, maxLength: 40 }), (pi, descs) => {
          tick();
          let plan: HopPlan = at(basePlans, pi);
          let model = toModel(plan);
          const k = plan.legs.length;
          const resolve = (d: Desc): HopEvent => {
            let type = at(KINDS, d.kind);
            const mkEv = (leg: number): HopEvent => {
              switch (type) {
                case 'tick': return { type, nowMs: 0 };
                case 'beginSigning': {
                  const nonce = d.nonceMode === 0 ? 0n : d.nonceMode === 1 ? BigInt(d.pick % 5) : d.nonceMode === 2 ? UINT256_MAX : d.nonceMode === 3 ? -1n : d.nonceRand;
                  const deadlineS = d.dlMode === 0 ? 0n : d.dlMode === 1 ? 1n : d.dlMode === 2 ? -5n : d.dlMode === 3 ? UINT256_MAX : d.dlRand;
                  return { type, leg, nonce, deadlineS };
                }
                case 'submitted': return { type, leg, txHash: `0x${d.txByte.toString(16).padStart(2, '0').repeat(32)}` };
                case 'confirmed': return { type, leg, nowMs: 0 };
                default: return { type, leg };
              }
            };
            let legal: number[] = [];
            const scan = (): void => {
              legal = [];
              for (let i = 0; i < k; i++) if (modelStep(model, mkEv(i)) !== ILLEGAL) legal.push(i);
            };
            scan();
            // Steer: most of the time, an event with no legal leg is replaced by one that has (keeps sequences deep).
            if (legal.length === 0 && d.legMode <= 6) {
              for (const alt of [1, 2, 3, 4, 6, 0]) {
                type = at(KINDS, alt);
                scan();
                if (legal.length > 0) break;
              }
            }
            let leg: number;
            if (d.legMode <= 6 && legal.length > 0) leg = at(legal, d.pick % legal.length);
            else if (d.legMode <= 9) leg = d.pick % k;
            else leg = at([-1, k, k + 1, 0.5, 2 ** 31], d.pick % 5);
            const ev = mkEv(leg);
            const times = [d.pick, 0, 1_700_000_000_000 + d.pick, Number.MAX_SAFE_INTEGER / 4, 1_700_000_000_000 + at(model, d.pick % k).delayMs, at(model, d.pick % k).dueAtMs + (d.pick % 3) - 1];
            const nowMs = Math.max(0, at(times, d.tm));
            if (ev.type === 'tick' || ev.type === 'confirmed') return { ...ev, nowMs };
            return ev;
          };

          for (const d of descs) {
            const ev = resolve(d);
            const expected = modelStep(model, ev);
            let next: HopPlan | undefined;
            let thrown: unknown;
            try {
              next = reduce(plan, ev);
            } catch (e) {
              thrown = e;
            }
            const evStr = JSON.stringify(ev, (_k, v: unknown) => (typeof v === 'bigint' ? `${v}n` : v));
            if (expected === ILLEGAL) {
              if (next !== undefined) throw new Error(`model says illegal but reduce accepted ${evStr}`);
              bump('illegal');
              if (!(thrown instanceof HopError) || thrown.code !== 'ILLEGAL_TRANSITION') throw new Error(`illegal event ${evStr} threw ${thrown instanceof HopError ? thrown.code : String(thrown)}`);
              continue;
            }
            if (expected === LIMIT || expected === CLOCK) {
              const code = expected === LIMIT ? 'ATTEMPT_LIMIT' : 'INVALID_INPUT';
              if (next !== undefined || !(thrown instanceof HopError) || thrown.code !== code) throw new Error(`${evStr} should throw ${code}`);
              bump(expected);
              continue;
            }
            if (next === undefined) throw new Error(`model accepts ${evStr} but reduce threw ${thrown instanceof HopError ? thrown.code : String(thrown)}`);
            bump('accepted');
            bump(`ev:${ev.type}`);
            // Model agreement, leg by leg.
            expect(next.legs.length).toBe(plan.legs.length);
            next.legs.forEach((l, i) => {
              const m = at(expected, i);
              if (view(l) !== view(m)) throw new Error(`leg ${i} after ${evStr}: reduce=${view(l)} model=${view(m)}`);
              const old = at(plan.legs, i);
              // Terminal / frozen legs.
              // A cancelled leg only leaves `cancelled` when an earlier order of it landed (HOPS-E-7).
              if (old.state === 'cancelled' && l.state !== 'cancelled' && (l.state !== 'confirmed' || (ev.type === 'confirmed' && ev.leg !== i))) throw new Error('cancelled leg left cancelled');
              if (old.state === 'confirmed' && view(old) !== view(l)) throw new Error('confirmed leg changed');
              if ((l.state === 'signing' || l.state === 'submitted') && (l.nonce === undefined || l.deadlineS === undefined)) throw new Error('in-flight leg without nonce/deadline');
              if ((l.state === 'planned' || l.state === 'waiting') && (l.nonce !== undefined || (l.attempts ?? []).length > 0)) throw new Error('unsigned leg carries signing state');
              const oldA = old.attempts ?? [];
              const newA = l.attempts ?? [];
              if (newA.length < oldA.length || oldA.some((x, j) => x !== newA[j] && view({ state: 'due', dueAtMs: 0, attempts: [x] }) !== view({ state: 'due', dueAtMs: 0, attempts: [at(newA, j)] }))) throw new Error('attempts shrank or rewrote history');
            });
            for (const key of Object.keys(plan) as (keyof HopPlan)[]) if (key !== 'legs' && next[key] !== plan[key]) throw new Error(`non-leg field ${key} changed`);
            if (ev.type === 'beginSigning' && ev.leg > 0 && at(next.legs, ev.leg - 1).state !== 'confirmed') throw new Error('beginSigning accepted without confirmed predecessor');
            // Round trip through the store format.
            const text = serializePlan(next);
            expect(parsePlan(text)).toEqual(next);
            plan = deepFreeze(next);
            model = expected;
          }
        }),
        { seed, numRuns: total },
      );
    });
  }, TEST_TIMEOUT);

  // -------------------------------------------------------------------------------------------------------
  // 4. concurrency / recovery
  // -------------------------------------------------------------------------------------------------------

  it('4. concurrency/recovery: at most one sweep per owner, conservation, eventual completion', async () => {
    const INJECTED = /^(relayer down|injected store save failure \((before|after) write\)|lost response)$/;
    // Key pool: real secp256k1 keys derived once and copied into every sequence (cheap per-sequence setup).
    const pool = new SimEnv('fuzz-pool');
    for (let i = 0; i < 4; i++) await pool.addrs.next();

    const callArb = fc.record({ k: fc.constantFrom('run', 'leg', 'plan'), leg: fc.integer({ min: 0, max: 3 }), stale: fc.boolean() });
    const opArb = fc.oneof(
      { weight: 8, arbitrary: fc.record({ t: fc.constant('batch' as const), calls: fc.array(callArb, { minLength: 1, maxLength: 3 }) }) },
      { weight: 9, arbitrary: fc.record({ t: fc.constant('clock' as const), mode: fc.integer({ min: 0, max: 6 }), extra: fc.integer({ min: 1, max: 100_000 }), leg: fc.integer({ min: 0, max: 3 }) }) },
      { weight: 2, arbitrary: fc.record({ t: fc.constant('fail' as const) }) },
      { weight: 1, arbitrary: fc.record({ t: fc.constant('auth' as const) }) },
      { weight: 4, arbitrary: fc.record({ t: fc.constant('store' as const), p: fc.constantFrom(0, 0.1, 0.3, 0.6, 1) }) },
      { weight: 5, arbitrary: fc.record({ t: fc.constant('relayer' as const), lost: fc.constantFrom(0, 0.3, 1), withhold: fc.constantFrom(0, 0.4, 1), keep: fc.boolean() }) },
      { weight: 3, arbitrary: fc.record({ t: fc.constant('late' as const), pick: fc.nat(100) }) },
    );
    const seqArb = fc.record({
      hops: fc.integer({ min: 1, max: 3 }),
      balance: fc.bigInt({ min: 1_000_000n, max: 10n ** 12n }),
      feeBps: fc.integer({ min: 0, max: 150 }),
      drift: fc.constantFrom(0, 1000, DEADLINE_SKEW_S * 1000, 123_456),
      seed: fc.integer({ min: 0, max: 0x7fffffff }),
      ops: fc.array(opArb, { minLength: 1, maxLength: 30 }),
    });

    const requested = budget(10_000);
    let executedSweepsLanded = 0;
    await campaign('concurrency-recovery', 6, requested, (seed, tick) =>
      fc.assert(
        fc.asyncProperty(seqArb, async (s) => {
          tick();
          // Deterministic PRNG for fault decisions (mulberry32).
          let st = s.seed >>> 0;
          const rnd = (): number => {
            st = (st + 0x6d2b79f5) >>> 0;
            let t = st;
            t = Math.imul(t ^ (t >>> 15), t | 1);
            t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
            return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
          };

          const env = new SimEnv(`fuzz4:${s.seed}`);
          for (let i = 0; i < 4; i++) {
            env.keys.push(secretScalarFromBytes(unsafeRevealSecret(at(pool.keys, i))));
            env.addrList.push(at(pool.addrList, i));
          }
          env.feeBps = BigInt(s.feeBps);
          env.quoteTtlMs = 10 ** 12;
          const wall = (): number => env.nowMs + s.drift;
          const source = at(env.addrList, 0);
          env.fund(TOKEN, source, s.balance);
          const initialSupply = s.balance;
          let nextIdx = 0;
          const planSource: HopAddressSource = {
            next: () => {
              nextIdx++;
              return Promise.resolve({ index: nextIdx, address: at(env.addrList, nextIdx) });
            },
            withSecretAt: (i, fn) => env.addrs.withSecretAt(i, fn),
          };
          const plan0 = await planHops(
            {
              chainId: 31337, token: TOKEN, source, sourceIndex: 0, sourceBalance: s.balance, hops: s.hops as 1 | 2 | 3, delay: DELAY,
              finalDestination: { kind: 'self-derived' }, relayers: [{ id: 'a', url: 'http://a' }, { id: 'b', url: 'http://b' }], relayerSelection: 'rotate',
              quotes: (_l, amt) => env.relayer.quote('a', { chainId: 31337, token: TOKEN, amount: String(amt) }),
              maxTotalFeeBps: 500, ackWeak: true, handoff: 'none', tokenSupportsPermit: true,
            },
            { addrs: planSource, rng: env.rng, nowMs: wall },
          );
          const inner: PlanStore = createMemoryPlanStore();
          await inner.save(plan0);

          // Fault injection state.
          let storeP = 0;
          let lostP = 0;
          let withholdP = 0;
          let withholdKeep = false;
          const withheld: { relayerId: string; body: SweepSubmission }[] = [];
          const landed: SweepSubmission[] = [];
          const faultyStore: PlanStore = {
            load: (id) => inner.load(id),
            save: async (p) => {
              const r = rnd();
              if (r < storeP) bump('storeFault');
              if (r < storeP / 2) throw new Error('injected store save failure (before write)');
              await inner.save(p);
              if (r < storeP) throw new Error('injected store save failure (after write)');
            },
          };
          const land = async (relayerId: string, body: SweepSubmission): Promise<{ txHash: Hex }> => {
            const r = await env.relayer.submit(relayerId, body);
            landed.push(body);
            return r;
          };
          const deps = env.deps({
            wallClockMs: wall,
            store: faultyStore,
            relayer: {
              quote: (id, req) => env.relayer.quote(id, req),
              submit: async (relayerId, body) => {
                const r = rnd();
                if (r < withholdP) {
                  bump('withheld');
                  withheld.push({ relayerId, body });
                  if (!withholdKeep) throw new Error('relayer down');
                  return { txHash: HEX_TX };
                }
                const res = await land(relayerId, body);
                if (rnd() < lostP) {
                  bump('lostResponse');
                  throw new Error('lost response');
                }
                return res;
              },
            },
          });

          const check = (e: unknown): void => {
            if (e instanceof HopError) {
              bump(`hop:${e.code}`);
              return;
            }
            if (e instanceof Error && INJECTED.test(e.message)) return;
            throw new Error(`unexpected error: ${e instanceof Error ? `${e.name}: ${e.message}` : String(e)}`);
          };
          const confirmedBefore = new Set<number>();
          const invariants = async (): Promise<HopPlan> => {
            const stored = await inner.load(plan0.id);
            if (stored === null) throw new Error('plan vanished from store');
            const usedByOwner = new Map<string, number>();
            for (const key of env.usedNonces) {
              const owner = key.split(':')[0] ?? '';
              usedByOwner.set(owner, (usedByOwner.get(owner) ?? 0) + 1);
            }
            for (const [owner, n] of usedByOwner) if (n > 1) throw new Error(`owner ${owner} executed ${n} sweeps`);
            let sum = 0n;
            for (const b of env.balances.values()) sum += b;
            if (sum !== initialSupply) throw new Error(`conservation broken: ${sum} != ${initialSupply}`);
            for (const l of stored.legs) {
              if (l.state === 'confirmed') {
                if (!(usedByOwner.get(l.from) ?? 0)) throw new Error(`leg ${l.index} confirmed but no nonce used for its owner`);
                confirmedBefore.add(l.index);
              } else if (confirmedBefore.has(l.index)) throw new Error(`leg ${l.index} left confirmed`);
            }
            return stored;
          };

          const applyLate = async (pick: number): Promise<void> => {
            if (withheld.length === 0) return;
            const [w] = withheld.splice(pick % withheld.length, 1);
            if (w === undefined) return;
            const o = w.body.order;
            const chainNowS = BigInt(Math.floor(env.nowMs / 1000));
            if (env.usedNonces.has(`${o.owner}:${o.nonce}`) || BigInt(o.deadline) <= chainNowS || (env.balances.get(o.owner) ?? 0n) < BigInt(o.amount)) return;
            const saved = env.failSubmit;
            env.failSubmit = false;
            try {
              bump('lateLanded');
              await land(w.relayerId, w.body);
            } finally {
              env.failSubmit = saved;
            }
          };

          let latest: HopPlan = plan0;
          for (const op of s.ops) {
            switch (op.t) {
              case 'batch': {
                const stalePlan = plan0;
                const results = await Promise.allSettled(
                  op.calls.map((c) => {
                    const base = c.stale ? stalePlan : latest;
                    const open = latest.legs.findIndex((l) => l.state !== 'confirmed');
                    const leg = c.leg % 2 === 0 && open >= 0 ? open : c.leg % (s.hops + 1); // often the open leg, sometimes one past the last
                    return c.k === 'run' ? runHopLeg(base, leg, deps) : c.k === 'leg' ? resumeLeg(base, leg, deps) : resumePlan(plan0.id, deps);
                  }),
                );
                for (const r of results) {
                  if (r.status === 'rejected') check(r.reason);
                  else if (r.value !== null) latest = r.value;
                }
                break;
              }
              case 'clock': {
                const stored = await inner.load(plan0.id);
                const legs = stored?.legs ?? plan0.legs;
                const firstOpen = legs.findIndex((l) => l.state !== 'confirmed');
                const target = at(legs, op.leg % 2 === 0 && firstOpen >= 0 ? firstOpen : op.leg % legs.length);
                const dl = target.deadlineS ?? (target.attempts ?? []).at(-1)?.deadlineS;
                const toChain = (wallMs: number): number => wallMs - s.drift;
                let t = env.nowMs + op.extra * 1000;
                if (op.mode === 1) t = toChain(target.dueAtMs);
                else if (dl !== undefined && op.mode === 2) t = toChain((Number(dl) + 1) * 1000);
                else if (dl !== undefined && op.mode === 3) t = toChain((Number(dl) + DEADLINE_SKEW_S) * 1000);
                else if (dl !== undefined && op.mode === 4) t = toChain((Number(dl) + DEADLINE_SKEW_S + 1) * 1000);
                else if (op.mode === 5) t = env.nowMs + 86_400_000;
                env.nowMs = Math.max(env.nowMs, t);
                break;
              }
              case 'fail':
                env.failSubmit = !env.failSubmit;
                break;
              case 'auth':
                env.authorize = !env.authorize;
                break;
              case 'store':
                storeP = op.p;
                break;
              case 'relayer':
                lostP = op.lost;
                withholdP = op.withhold;
                withholdKeep = op.keep;
                break;
              case 'late':
                await applyLate(op.pick);
                break;
            }
            await invariants();
          }

          bump('landedPreHeal', landed.length);
          if (landed.length > 0) bump('seqWithLanding');
          // Heal: no faults, session authorised, relayer reachable; late landings may still hit first.
          storeP = 0;
          lostP = 0;
          withholdP = 0;
          env.failSubmit = false;
          env.authorize = true;
          while (withheld.length > 0) await applyLate(0);
          let done: HopPlan | null = null;
          for (let iter = 0; iter < 40 && done === null; iter++) {
            let p: HopPlan | null;
            try {
              p = await resumePlan(plan0.id, deps);
            } catch (e) {
              check(e);
              throw e;
            }
            if (p === null) throw new Error('plan vanished while healing');
            if (isComplete(p)) {
              done = p;
              break;
            }
            const i = p.legs.findIndex((l) => l.state !== 'confirmed');
            const leg = at(p.legs, i);
            if (leg.state === 'waiting' || leg.state === 'due') {
              env.nowMs = Math.max(env.nowMs, leg.dueAtMs - s.drift + 1);
              try {
                await runHopLeg(p, i, deps);
              } catch (e) {
                if (!(e instanceof HopError && e.code === 'ATTEMPT_PENDING')) throw e;
                bump('healAttemptPending');
                env.nowMs += (DEADLINE_SKEW_S + 1000) * 1000;
              }
            } else env.nowMs += (DEADLINE_SKEW_S + 1000) * 1000; // signing/submitted: let the order die so recovery can re-issue
            await invariants();
          }
          if (done === null) throw new Error('plan did not complete after healing');
          if (done.legs.some((l) => (l.attempts ?? []).length > 0)) bump('seqWithAttempts');

          const finalPlan = await invariants();
          expect(isComplete(finalPlan)).toBe(true);
          expect(landed.length).toBe(s.hops);
          expect(env.usedNonces.size).toBe(s.hops);
          executedSweepsLanded += landed.length;
          const fees = landed.reduce((x, o) => x + BigInt(o.order.fee), 0n);
          const dest = at(finalPlan.legs, s.hops - 1).to;
          expect(env.balances.get(dest) ?? 0n).toBe(initialSupply - fees);
          expect(env.balances.get(env.feeTo) ?? 0n).toBe(fees);
          for (const l of finalPlan.legs) expect(env.balances.get(l.from) ?? 0n).toBe(0n);
          expect(env.zeroized.every(Boolean)).toBe(true);
          expect(serializePlan(finalPlan)).not.toMatch(/signature|privateKey|secret|rawTx/);
        }),
        { seed, numRuns: requested },
      ),
    );
    expect(executedSweepsLanded).toBeGreaterThan(0);
  }, TEST_TIMEOUT);
  // -------------------------------------------------------------------------------------------------------
  // Finding regression (found by campaign 3/4 probing): a relayer-supplied txHash is persisted unvalidated.
  // -------------------------------------------------------------------------------------------------------

  it.each(['0xbad', '0x', 'not-hex', `0x${'g'.repeat(64)}`])('5. a malformed relayer txHash (%s) never leaves the stored plan unloadable', async (txHash) => {
    const { env, plan } = await makePlan({ hops: 1 });
    env.nowMs = at(plan.legs, 0).dueAtMs;
    const deps = env.deps({
      relayer: {
        quote: (id, req) => env.relayer.quote(id, req),
        submit: async (id, body) => {
          await env.relayer.submit(id, body);
          return { txHash: txHash as Hex };
        },
      },
    });
    // Either the executor refuses the response up front, or what it persisted must still load.
    await runHopLeg(plan, 0, deps).catch((e: unknown) => {
      if (!(e instanceof HopError)) throw e;
    });
    await expect(resumePlan(plan.id, env.deps())).resolves.not.toBeNull();
  });
});
