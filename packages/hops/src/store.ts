import { getAddress, isAddress } from 'viem/utils';
import { assertTestnet } from './guard.js';
import { validatePlan } from './plan.js';
import { HopError, MAX_ATTEMPTS, MAX_RELAYER_ID_LENGTH, type HopAttempt, type HopLeg, type HopPlan, type HopState, type PlanStore } from './types.js';

const FORBIDDEN_KEY = /sig|signature|rawTx|privateKey|secret/i;
const BIG = '__big__';
/** Upper bound on stored plan text; a real plan is a few kB (resource-exhaustion guard). */
const MAX_PLAN_TEXT = 262_144;
const UINT256_MAX = (1n << 256n) - 1n;

function bad(what: string): never {
  throw new HopError('INVALID_INPUT', what);
}

/**
 * Serialises a plan to JSON (bigints as decimal strings).
 *
 * @remarks HOP-REQ-7: refuses any key matching `sig|signature|rawTx|privateKey|secret` anywhere in
 * the object graph, so no signed payload or key can reach storage through this path.
 *
 * @param plan Plan.
 * @returns JSON text.
 * @throws {HopError} `PRESIGN_FORBIDDEN`, and every code {@link parsePlan} throws for a plan it could not read back
 * (`INVALID_INPUT`, `MAINNET_FORBIDDEN`, `NOT_ACKED` and the structural codes of `validatePlan`).
 */
export function serializePlan(plan: HopPlan): string {
  assertTestnet(plan.chainId);
  const seen = new WeakSet<object>();
  const walk = (v: unknown): void => {
    if (v !== null && typeof v === 'object') {
      if (seen.has(v)) bad('cyclic plan');
      seen.add(v);
      for (const [k, x] of Object.entries(v)) {
        if (FORBIDDEN_KEY.test(k)) throw new HopError('PRESIGN_FORBIDDEN', 'signed material must not be persisted');
        walk(x);
      }
    }
  };
  walk(plan);
  if (!Array.isArray(plan.legs)) bad('plan shape');
  // Leg whitelist on every store path, not only in the executor (HOPS-SER-2).
  assertNoPresign(plan);
  const text = JSON.stringify(plan, (_k, v: unknown) => (typeof v === 'bigint' ? { [BIG]: v.toString() } : v));
  // Write what can be read back (HOPS-E-1/2/5): a plan parsePlan would refuse is refused here, before
  // it reaches storage, so a save can never leave a stored plan that no longer loads.
  parsePlan(text);
  return text;
}

const PLAN_KEYS: ReadonlySet<string> = new Set<keyof HopPlan>([
  'id', 'chainId', 'token', 'source', 'sourceIndex', 'legs', 'createdAtMs', 'weak', 'ackWeakAtMs', 'handoff',
  'delay', 'relayerSelection', 'relayerCount', 'externalDestination', 'maxTotalFeeBps',
]);
const STATES: ReadonlySet<string> = new Set<HopState>(['planned', 'waiting', 'due', 'signing', 'submitted', 'confirmed', 'failed', 'cancelled']);
const ATTEMPT_KEYS: ReadonlySet<string> = new Set<keyof HopAttempt>(['nonce', 'deadlineS', 'txHash', 'amount', 'fee']);

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => v !== null && typeof v === 'object' && !Array.isArray(v);
const int = (v: unknown, min: number, what: string): number => (Number.isSafeInteger(v) && (v as number) >= min ? (v as number) : bad(what));
const big = (v: unknown, what: string): bigint => (typeof v === 'bigint' && v >= 0n && v <= UINT256_MAX ? v : bad(what));
const addr = (v: unknown, what: string): HopPlan['token'] => {
  if (typeof v !== 'string' || !isAddress(v, { strict: false })) bad(what);
  const a = getAddress(v);
  // Stored addresses are always checksummed by planHops; anything else was not written by this package.
  return a === v ? a : bad(what);
};
const hash = (v: unknown, what: string): `0x${string}` => (typeof v === 'string' && /^0x[0-9a-fA-F]{64}$/.test(v) ? (v as `0x${string}`) : bad(what));
const onlyKeys = (o: Obj, allowed: ReadonlySet<string>, what: string): void => {
  for (const k of Object.keys(o)) if (!allowed.has(k)) bad(what);
};

/** Optional order amount and fee: both or neither, fee below amount. */
function order(v: Obj, what: string): [bigint | undefined, bigint | undefined] {
  if (v['amount'] === undefined && v['fee'] === undefined) return [undefined, undefined];
  const amount = big(v['amount'], `${what} amount`);
  const fee = big(v['fee'], `${what} fee`);
  return amount > fee ? [amount, fee] : bad(`${what} fee`);
}

function decodeAttempt(v: unknown): HopAttempt {
  if (!isObj(v)) bad('attempt');
  onlyKeys(v, ATTEMPT_KEYS, 'attempt field');
  const nonce = big(v['nonce'], 'attempt nonce');
  const deadlineS = big(v['deadlineS'], 'attempt deadline');
  let a: HopAttempt = { nonce, deadlineS };
  if (v['txHash'] !== undefined) a = { ...a, txHash: hash(v['txHash'], 'attempt tx') };
  const [amount, fee] = order(v, 'attempt');
  if (amount !== undefined && fee !== undefined) a = { ...a, amount, fee };
  return a;
}

function decodeLeg(v: unknown): HopLeg {
  if (!isObj(v)) bad('leg');
  onlyKeys(v, LEG_KEYS, 'leg field');
  const state = v['state'];
  if (typeof state !== 'string' || !STATES.has(state)) bad('leg state');
  const relayerId = v['relayerId'];
  if (typeof relayerId !== 'string' || relayerId.length === 0 || relayerId.length > MAX_RELAYER_ID_LENGTH) bad('relayer id');
  const toIndex = v['toIndex'] === null ? null : int(v['toIndex'], 0, 'toIndex');
  let leg: HopLeg = {
    index: int(v['index'], 0, 'leg index'),
    from: addr(v['from'], 'leg from'),
    to: addr(v['to'], 'leg to'),
    fromIndex: int(v['fromIndex'], -1, 'fromIndex'),
    toIndex,
    delayMs: int(v['delayMs'], 0, 'delayMs'),
    dueAtMs: int(v['dueAtMs'], 0, 'dueAtMs'),
    relayerId,
    expectedAmountIn: big(v['expectedAmountIn'], 'amount'),
    expectedFee: big(v['expectedFee'], 'fee'),
    state: state as HopState,
  };
  if (v['nonce'] !== undefined) leg = { ...leg, nonce: big(v['nonce'], 'nonce') };
  if (v['deadlineS'] !== undefined) leg = { ...leg, deadlineS: big(v['deadlineS'], 'deadline') };
  if (v['txHash'] !== undefined) leg = { ...leg, txHash: hash(v['txHash'], 'tx hash') };
  const [amount, fee] = order(v, 'order');
  if (amount !== undefined && fee !== undefined) leg = { ...leg, amount, fee };
  if (v['attempts'] !== undefined) {
    const a = v['attempts'];
    if (!Array.isArray(a) || a.length > MAX_ATTEMPTS) bad('attempts');
    leg = { ...leg, attempts: a.map(decodeAttempt) };
  }
  return leg;
}

/**
 * Parses text produced by {@link serializePlan} into a structurally valid plan.
 *
 * @remarks Fails closed (GP-HOPS-FINAL, HOPS-SER-1/FIN-5): every field is type-checked, unknown keys
 * are refused, bigint markers must be exactly `{ "__big__": "<decimal digits>" }`, addresses must be
 * checksummed, and the result must pass {@link assertNoPresign} and {@link validatePlan}. Plans
 * written before GP-HOPS-FINAL (no `attempts`, no `maxTotalFeeBps`) still parse.
 *
 * @param text JSON.
 * @returns Plan.
 * @throws {HopError} `INVALID_INPUT` on malformed data, `PRESIGN_FORBIDDEN` on forbidden keys or signing state on an unsigned leg,
 * `MAINNET_FORBIDDEN`, and the structural codes of {@link validatePlan}.
 */
export function parsePlan(text: string): HopPlan {
  if (typeof text !== 'string' || text.length > MAX_PLAN_TEXT) bad('plan size');
  let raw: unknown;
  try {
    raw = JSON.parse(text, (_k, v: unknown) => {
      if (isObj(v) && BIG in v) {
        const s = v[BIG];
        if (Object.keys(v).length !== 1 || typeof s !== 'string' || !/^[0-9]{1,78}$/.test(s)) throw new Error('bigint marker');
        return BigInt(s);
      }
      return v;
    });
  } catch {
    bad('plan JSON');
  }
  if (!isObj(raw) || !Array.isArray(raw['legs']) || typeof raw['chainId'] !== 'number') bad('plan shape');
  for (const k of Object.keys(raw)) if (FORBIDDEN_KEY.test(k)) throw new HopError('PRESIGN_FORBIDDEN', 'signed material must not be persisted');
  onlyKeys(raw, PLAN_KEYS, 'plan field');
  const chainId = int(raw['chainId'], 1, 'chain id');
  assertTestnet(chainId);
  const id = raw['id'];
  if (typeof id !== 'string' || !/^[0-9a-f]{32}$/.test(id)) bad('plan id');
  const legsRaw = raw['legs'] as unknown[];
  if (legsRaw.length > 4) bad('hop count');
  const delay = raw['delay'];
  if (!isObj(delay)) bad('delay');
  onlyKeys(delay, new Set(['minMs', 'maxMs']), 'delay field');
  const handoff = raw['handoff'];
  if (handoff !== 'none' && handoff !== 'pool-exit') bad('handoff');
  const sel = raw['relayerSelection'];
  if (sel !== 'rotate' && sel !== 'same' && sel !== 'direct') bad('relayer selection');
  if (raw['weak'] !== true) throw new HopError('NOT_ACKED', 'weak-mode acknowledgement missing');
  if (typeof raw['externalDestination'] !== 'boolean') bad('external flag');
  let plan: HopPlan = {
    id,
    chainId,
    token: addr(raw['token'], 'token'),
    source: addr(raw['source'], 'source'),
    sourceIndex: int(raw['sourceIndex'], 0, 'source index'),
    legs: legsRaw.map(decodeLeg),
    createdAtMs: int(raw['createdAtMs'], 0, 'createdAtMs'),
    weak: true,
    ackWeakAtMs: int(raw['ackWeakAtMs'], 1, 'ackWeakAtMs'),
    handoff,
    delay: { minMs: int(delay['minMs'], 0, 'delay'), maxMs: int(delay['maxMs'], 0, 'delay') },
    relayerSelection: sel,
    relayerCount: int(raw['relayerCount'], 0, 'relayer count'),
    externalDestination: raw['externalDestination'],
  };
  if (raw['maxTotalFeeBps'] !== undefined) plan = { ...plan, maxTotalFeeBps: int(raw['maxTotalFeeBps'], 0, 'maxTotalFeeBps') };
  assertNoPresign(plan);
  validatePlan(plan);
  return plan;
}

/** In-memory store (tests, previews). */
export function createMemoryPlanStore(): PlanStore & { readonly raw: Map<string, string> } {
  const raw = new Map<string, string>();
  return {
    raw,
    // async: a refused plan rejects the returned promise instead of throwing synchronously.
    save: async (plan) => {
      raw.set(plan.id, serializePlan(plan));
      return Promise.resolve();
    },
    load: async (id) => {
      const t = raw.get(id);
      return Promise.resolve(t === undefined ? null : parsePlan(t));
    },
  };
}

/** Abstract sealing port, e.g. a wrapper over `@ghostpay/secret-box`. Optional: this package does not depend on it. */
export interface Sealer {
  seal(plain: Uint8Array): Promise<Uint8Array>;
  open(sealed: Uint8Array): Promise<Uint8Array>;
}

/** Abstract blob storage (keystore export, IndexedDB). */
export interface BlobStore {
  put(key: string, value: Uint8Array): Promise<void>;
  get(key: string): Promise<Uint8Array | null>;
}

/**
 * Plan store that seals the serialised plan through an injected {@link Sealer} before it reaches `blobs`.
 *
 * @param blobs Blob storage.
 * @param sealer Encryption port.
 * @returns Store.
 */
export function createSealedPlanStore(blobs: BlobStore, sealer: Sealer): PlanStore {
  const enc = new TextEncoder();
  const dec = new TextDecoder();
  return {
    save: async (plan) => {
      await blobs.put(`hops/${plan.id}`, await sealer.seal(enc.encode(serializePlan(plan))));
    },
    load: async (id) => {
      const b = await blobs.get(`hops/${id}`);
      return b === null ? null : parsePlan(dec.decode(await sealer.open(b)));
    },
  };
}

/** Whitelisted leg keys (anything else is a presign smell). */
const LEG_KEYS: ReadonlySet<string> = new Set<keyof HopLeg>([
  'index', 'from', 'to', 'fromIndex', 'toIndex', 'delayMs', 'dueAtMs', 'relayerId',
  'expectedAmountIn', 'expectedFee', 'state', 'nonce', 'deadlineS', 'txHash', 'amount', 'fee', 'attempts',
]);

/**
 * Asserts waiting/planned legs carry no signing state and every leg only has whitelisted keys.
 *
 * @param plan Plan.
 * @throws {HopError} `PRESIGN_FORBIDDEN`.
 */
export function assertNoPresign(plan: HopPlan): void {
  for (const l of plan.legs) {
    for (const k of Object.keys(l)) if (!LEG_KEYS.has(k)) throw new HopError('PRESIGN_FORBIDDEN', 'unexpected leg field');
    if ((l.state === 'planned' || l.state === 'waiting' || l.state === 'due') && (l.nonce !== undefined || l.txHash !== undefined || l.amount !== undefined || l.fee !== undefined)) {
      throw new HopError('PRESIGN_FORBIDDEN', 'signing state on an unsigned leg');
    }
    if ((l.state === 'planned' || l.state === 'waiting') && (l.attempts ?? []).length > 0) {
      throw new HopError('PRESIGN_FORBIDDEN', 'signing history on a leg that was never due');
    }
    for (const a of l.attempts ?? []) {
      for (const k of Object.keys(a)) if (!ATTEMPT_KEYS.has(k)) throw new HopError('PRESIGN_FORBIDDEN', 'unexpected attempt field');
    }
  }
}
