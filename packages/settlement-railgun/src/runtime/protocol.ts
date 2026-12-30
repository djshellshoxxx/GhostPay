import { isObj, type Hex } from '../util.js';

/**
 * Message protocol between the app and the RAILGUN runtime worker, version 1. Every message is a plain structured-clone
 * object with exactly the listed keys. The app side treats the worker as untrusted and the worker does the same with the
 * app. A change to any key, type or meaning raises the version; both sides refuse another version.
 *
 * `protocol.vectors.json` holds the shared cases. The worker has its own validator and runs the same cases.
 */
export const RUNTIME_PROTOCOL = 'ghostpay.railgun-runtime';
export const RUNTIME_PROTOCOL_VERSION = 1;
/** The only chain of runtime v1: a local anvil chain. */
export const RUNTIME_CHAIN_ID = 31337;
/** Largest request and reply: length of all string values plus the size of all buffers. Keys are not counted. */
export const MAX_REQUEST_UNITS = 64 * 1024;
export const MAX_REPLY_UNITS = 1024 * 1024;
/** Nested objects and lists, the message itself included. */
export const MAX_MESSAGE_DEPTH = 6;
/** Every object field and every list item counts one, at every level. The largest real message has about 100. */
export const MAX_MESSAGE_VALUES = 512;
/** `progress` events count from 0 to this number, for a scan and for a proof. */
export const PROGRESS_STEPS = 10_000;

export const RUNTIME_ERROR_CODES = Object.freeze([
  'bad-request', 'unsupported-op', 'not-booted', 'already-booted', 'busy', 'wrong-chain', 'proxy-mismatch', 'csp-not-enforced', 'egress-refused', 'store-locked',
  'store-corrupt', 'store-full', 'store-write', 'wallet-missing', 'wallet-exists', 'wallet-mismatch', 'bad-mnemonic', 'rpc', 'sync-incomplete', 'estimate-failed',
  'insufficient-balance', 'shape-unsupported', 'artifact-mismatch', 'prove-failed', 'recipient-refused', 'poi-unavailable', 'fatal',
] as const);
export type RuntimeErrorCode = (typeof RUNTIME_ERROR_CODES)[number];
/** `aborted`, `timeout`, `stopped` and `protocol` come from the client and never cross the port. */
export type RuntimeClientErrorCode = RuntimeErrorCode | 'aborted' | 'timeout' | 'stopped' | 'protocol';

/** @security The message is the code only. No value and no upstream error text is ever attached. */
export class RailgunRuntimeError extends Error {
  public readonly code: RuntimeClientErrorCode;
  public constructor(code: RuntimeClientErrorCode) {
    super(`RAILGUN runtime: ${code}`);
    this.name = 'RailgunRuntimeError';
    this.code = code;
  }
}

/** Returns the checked value or throws. Input is always a {@link snapshot}, so it holds plain data only. */
type Check<T> = (v: unknown) => T;
type Of<C> = C extends Check<infer T> ? T : never;

/** Internal signal. The decoders turn every throw into a {@link RailgunRuntimeError}. */
function refuse(): never {
  throw new Error('refused');
}

/** Reads the size with the getter of the prototype, so an own `byteLength` is never used. */
const sizeOf = (b: ArrayBuffer): number => Reflect.get<ArrayBuffer, 'byteLength'>(ArrayBuffer.prototype, 'byteLength', b);

/**
 * Copy of an untrusted message that holds own data properties only: accessors are refused, not run. Lists have no holes
 * and no other keys. Counts the size, the depth and the number of values on the way. The number is checked before an
 * object is read, because a small message can stand for very many values: structured clone keeps shared references.
 */
function snapshot(message: unknown, maxUnits: number): unknown {
  let units = 0;
  let values = 0;
  const hold = (n: number): void => {
    values += n;
    if (values > MAX_MESSAGE_VALUES) refuse();
  };
  const count = (n: number): void => {
    units += n;
    if (units > maxUnits) refuse();
  };
  const dataOf = (o: object, k: string): unknown => {
    const p = Object.getOwnPropertyDescriptor(o, k);
    return p !== undefined && 'value' in p ? p.value : refuse();
  };
  const copy = (v: unknown, depth: number): unknown => {
    if (typeof v === 'string') count(v.length);
    if (v === null || typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean') return v;
    if (typeof v !== 'object') return refuse();
    if (v instanceof ArrayBuffer) {
      count(sizeOf(v));
      return v;
    }
    if (depth > MAX_MESSAGE_DEPTH) return refuse();
    if (Array.isArray(v)) {
      hold(v.length);
      if (Reflect.ownKeys(v).length !== v.length + 1) refuse();
      return Array.from({ length: v.length }, (_, i) => copy(dataOf(v, String(i)), depth + 1));
    }
    const proto = Object.getPrototypeOf(v) as unknown;
    if (proto !== Object.prototype && proto !== null) return refuse();
    const out = Object.create(null) as Record<string, unknown>;
    const keys = Reflect.ownKeys(v);
    hold(keys.length);
    for (const k of keys) {
      if (typeof k !== 'string') return refuse();
      out[k] = copy(dataOf(v, k), depth + 1);
    }
    return out;
  };
  return copy(message, 1);
}

// ------------------------------------------------------------------------------------------------ field checks

const one = <const T extends readonly (string | number | boolean)[]>(...values: T): Check<T[number]> => (v) => (values.includes(v as T[number]) ? (v as T[number]) : refuse());
const text = <T extends string = string>(re: RegExp): Check<T> => (v) => (typeof v === 'string' && re.test(v) ? (v as T) : refuse());
const int = (min: number, max: number): Check<number> => (v) => (typeof v === 'number' && Number.isSafeInteger(v) && v >= min && v <= max ? v : refuse());
const flag = one(true, false);
const buffer = (min: number, max: number): Check<ArrayBuffer> => (v) => (v instanceof ArrayBuffer && sizeOf(v) >= min && sizeOf(v) <= max ? v : refuse());
const orNull = <T>(c: Check<T>): Check<T | null> => (v) => (v === null ? null : c(v));
const list = <T>(c: Check<T>, min: number, max: number): Check<readonly T[]> => (v) => (Array.isArray(v) && v.length >= min && v.length <= max ? v.map(c) : refuse());
/** An object with exactly these keys. `also` checks fields against each other. */
const rec = <S extends Readonly<Record<string, Check<unknown>>>>(shape: S, also: (v: { readonly [K in keyof S]: Of<S[K]> }) => boolean = () => true): Check<{ readonly [K in keyof S]: Of<S[K]> }> => {
  const fields = Object.entries(shape);
  return (v) => {
    // A snapshot object has no prototype. A buffer has one.
    if (!isObj(v) || Object.getPrototypeOf(v) !== null || Object.keys(v).length !== fields.length) return refuse();
    const out = Object.fromEntries(fields.map(([k, c]) => [k, k in v ? c(v[k]) : refuse()])) as { readonly [K in keyof S]: Of<S[K]> };
    return also(out) ? out : refuse();
  };
};

const CHAIN = one(RUNTIME_CHAIN_ID);
/** Unsigned decimal without leading zeros, at most 78 digits. */
const DEC = text(/^(?:0|[1-9][0-9]{0,77})$/);
const HEX: Check<Hex> = (v) => (typeof v === 'string' && v.length % 2 === 0 && /^0x[0-9a-f]*$/.test(v) ? (v as Hex) : refuse());
const ADDR = text<Hex>(/^0x[0-9a-f]{40}$/);
const H32 = text<Hex>(/^0x[0-9a-f]{64}$/);
const R16 = text<Hex>(/^0x[0-9a-f]{32}$/);
const SHA = text(/^[0-9a-f]{64}$/);
const ZK = text(/^0zk1[a-z0-9]{123}$/);
const BLOCK = int(0, Number.MAX_SAFE_INTEGER);
const POSITIVE = int(1, Number.MAX_SAFE_INTEGER);
const SEMVER = text(/^(?:0|[1-9][0-9]{0,5})(?:\.(?:0|[1-9][0-9]{0,5})){2}$/);
/** UTF-8 seed words. */
const SEED = buffer(1, 256);
/** Text of one JSON object. */
const JSON_TEXT: Check<string> = (v) => (typeof v === 'string' && isObj(JSON.parse(v)) ? v : refuse());
const NONE = rec({});
const G1 = list(DEC, 3, 3);
const FP2 = list(DEC, 2, 2);
const G2 = list(FP2, 3, 3);
/** The fields of a snarkjs `vkey.json`. The provider checks the values against its pin. */
const VKEY = rec({
  protocol: one('groth16'), curve: one('bn128'), nPublic: int(1, 63), vk_alpha_1: G1, vk_beta_2: G2, vk_gamma_2: G2, vk_delta_2: G2, vk_alphabeta_12: list(G2, 2, 2), IC: list(G1, 2, 64),
});
/** Written again from the checked fields, so that nothing else in the text gets through, such as a key that is there twice. */
const VKEY_TEXT: Check<string> = (v) => JSON.stringify(VKEY(snapshot(JSON.parse(text(/^/)(v)), MAX_REPLY_UNITS)));

const GAS = rec({ maxFeePerGas: DEC, maxPriorityFeePerGas: DEC });
const TX = rec({ chainId: CHAIN, to: ADDR, data: HEX, value: DEC, gasLimit: DEC, maxFeePerGas: DEC, maxPriorityFeePerGas: DEC });
const PROVED = rec({
  transaction: TX, nullifiers: list(H32, 1, 13),
  outputs: list(rec({ role: one('recipient', 'change'), commitmentIndex: int(0, 12), random: R16, value: DEC }), 1, 13),
});
/** `sendWithPublicWallet` is always true. Relayed submission has no field on the wire. */
const spend = { chainId: CHAIN, token: ADDR, amount: DEC, sendWithPublicWallet: one(true), gas: GAS };
const ADDRESS = rec({ address: ZK });
const ON_CHAIN = rec({ chainId: CHAIN });
const SCANNED = rec({ scannedToBlock: BLOCK });

const ARGS = {
  boot: rec({ chainId: CHAIN, proxy: ADDR, deploymentBlock: BLOCK, rpcPath: one('/rpc'), storeKey: buffer(32, 32) }),
  'wallet.create': rec({ creationBlock: BLOCK }),
  'wallet.import': rec({ mnemonic: SEED, creationBlock: BLOCK, expectedAddress: orNull(ZK) }),
  'wallet.load': rec({ expectedAddress: ZK }),
  'wallet.derive': rec({ mnemonic: SEED }),
  'wallet.wipe': NONE,
  'engine.status': NONE,
  'engine.walletAddress': NONE,
  'engine.sync': ON_CHAIN,
  'engine.balances': rec({ chainId: CHAIN, token: ADDR }),
  'engine.estimateGas': rec(
    { operation: one('shield', 'transfer', 'unshield'), chainId: CHAIN, token: ADDR, amount: DEC, recipient: text(/^0(?:zk1[a-z0-9]{123}|x[0-9a-f]{40})$/), sendWithPublicWallet: one(true) },
    (a) => a.recipient.startsWith('0x') === (a.operation === 'unshield'),
  ),
  'engine.populateShield': rec({ chainId: CHAIN, token: ADDR, amount: DEC, recipient: ZK, from: ADDR }),
  'engine.proveTransfer': rec({ ...spend, recipient: ZK }),
  'engine.proveUnshield': rec({ ...spend, recipient: ADDR }),
  'engine.artifacts': rec({ nullifiers: int(1, 13), commitments: int(1, 13) }),
  'engine.poiNodeStatus': ON_CHAIN,
  'engine.activity': ON_CHAIN,
  'restore.localState': ON_CHAIN,
  'restore.scan': rec({ chainId: CHAIN, fromBlock: BLOCK }),
  'prover.verify': rec({ vkey: JSON_TEXT, publicSignals: list(DEC, 1, 64), proof: JSON_TEXT }),
};

export type RuntimeOp = keyof typeof ARGS;
export const RUNTIME_OPS = Object.freeze(Object.keys(ARGS) as RuntimeOp[]);

const VALUES = {
  boot: rec({
    runtime: SEMVER, sdk: rec({ wallet: SEMVER, engine: SEMVER, sharedModels: SEMVER, snarkjs: SEMVER }), store: one('empty', 'opened'), wallet: flag,
    shapes: list(text(/^(?:0[1-9]|1[0-3])x(?:0[1-9]|1[0-3])$/), 1, 64),
  }),
  /**
   * The only reply that carries seed words. No other reply has a field for free text, bytes or a list of words. A hostile
   * worker could still write them as numbers or calldata; no schema can stop that.
   */
  'wallet.create': rec({ address: ZK, mnemonic: SEED }),
  'wallet.import': ADDRESS,
  'wallet.load': ADDRESS,
  'wallet.derive': ADDRESS,
  'wallet.wipe': NONE,
  'engine.status': rec({ ready: flag, chainId: POSITIVE, proxy: ADDR, poiRequired: flag }),
  'engine.walletAddress': ADDRESS,
  'engine.sync': SCANNED,
  'engine.balances': rec({ Spendable: DEC, ShieldPending: DEC, ProofSubmitted: DEC, MissingInternalPOI: DEC, MissingExternalPOI: DEC, ShieldBlocked: DEC, Spent: DEC }),
  'engine.estimateGas': rec({ gasLimit: DEC, maxFeePerGas: DEC, maxPriorityFeePerGas: DEC }),
  'engine.populateShield': rec({ approval: orNull(TX), shield: TX, random: R16 }),
  'engine.proveTransfer': PROVED,
  'engine.proveUnshield': PROVED,
  'engine.artifacts': rec({ vkey: VKEY_TEXT, zkeySha256: SHA, wasmSha256: SHA }),
  'engine.poiNodeStatus': rec({ status: one('not-configured') }),
  'engine.activity': orNull(rec({ firstBlock: BLOCK, lastBlock: BLOCK, scannedFromBlock: BLOCK }, (a) => a.scannedFromBlock <= a.firstBlock && a.firstBlock <= a.lastBlock)),
  'restore.localState': rec(
    { walletLoaded: flag, scannedToBlock: orNull(BLOCK), scannedAt: orNull(POSITIVE), address: orNull(ZK), scannedFromBlock: orNull(BLOCK) },
    (s) => s.scannedFromBlock === null || s.scannedToBlock === null || s.scannedFromBlock <= s.scannedToBlock,
  ),
  'restore.scan': SCANNED,
  'prover.verify': rec({ valid: flag }),
} satisfies Record<RuntimeOp, Check<unknown>>;

export type RuntimeArgs = { readonly [O in RuntimeOp]: Of<(typeof ARGS)[O]> };
export type RuntimeValues = { readonly [O in RuntimeOp]: Of<(typeof VALUES)[O]> };

// ------------------------------------------------------------------------------------------------ messages

interface Base {
  readonly p: typeof RUNTIME_PROTOCOL;
  readonly v: typeof RUNTIME_PROTOCOL_VERSION;
  /** 32 lowercase hex, new for every started worker. */
  readonly epoch: string;
  readonly id: number;
}
export type RuntimeRequest = { readonly [O in RuntimeOp]: Base & { readonly t: 'req'; readonly op: O; readonly args: RuntimeArgs[O] } }[RuntimeOp];
/** The one answer to a request. No event follows it. */
export type RuntimeResponse =
  | (Base & { readonly t: 'res'; readonly ok: true; readonly value: RuntimeValues[RuntimeOp] })
  | (Base & { readonly t: 'res'; readonly ok: false; readonly code: RuntimeErrorCode });
/** `progress`: 0 to {@link PROGRESS_STEPS}. `checkpoint`: highest block that is stored for good. */
export interface RuntimeEvent extends Base {
  readonly t: 'evt';
  readonly kind: 'progress' | 'checkpoint';
  readonly n: number;
}
/** Sent once with id 0 when the worker latches a failure. The client ends the worker. */
export interface RuntimeFatal extends Base {
  readonly t: 'fatal';
  readonly code: RuntimeErrorCode;
}
export type RuntimeReply = RuntimeResponse | RuntimeEvent | RuntimeFatal;

const head = (epoch: string): { readonly p: Check<typeof RUNTIME_PROTOCOL>; readonly v: Check<typeof RUNTIME_PROTOCOL_VERSION>; readonly epoch: Check<string> } => {
  const own = text(/^[0-9a-f]{32}$/)(epoch);
  return { p: one(RUNTIME_PROTOCOL), v: one(RUNTIME_PROTOCOL_VERSION), epoch: one(own) };
};
const CALL_ID = int(1, 2 ** 31 - 1);
const CODE = one(...RUNTIME_ERROR_CODES);
const EVENTS: Readonly<Partial<Record<RuntimeOp, Pick<RuntimeEvent, 'kind'> & { readonly n: Check<number> }>>> = Object.freeze({
  'engine.sync': { kind: 'progress', n: int(0, PROGRESS_STEPS) },
  'engine.proveTransfer': { kind: 'progress', n: int(0, PROGRESS_STEPS) },
  'engine.proveUnshield': { kind: 'progress', n: int(0, PROGRESS_STEPS) },
  'restore.scan': { kind: 'checkpoint', n: BLOCK },
});
const accept: Check<unknown> = (v) => v;

/**
 * Checks one message from the app for the worker with `epoch`.
 * @throws RailgunRuntimeError `unsupported-op` for a well-formed request with another op, else `bad-request`.
 */
export function decodeRuntimeRequest(message: unknown, epoch: string): RuntimeRequest {
  let known = true;
  try {
    const m = rec({ ...head(epoch), id: CALL_ID, t: one('req'), op: text(/^/), args: accept })(snapshot(message, MAX_REQUEST_UNITS));
    known = Object.hasOwn(ARGS, m.op);
    return { ...m, args: known ? ARGS[m.op as RuntimeOp](m.args) : refuse() } as RuntimeRequest;
  } catch {
    throw new RailgunRuntimeError(known ? 'bad-request' : 'unsupported-op');
  }
}

/** Builds a request and checks it like the worker will. @throws RailgunRuntimeError. */
export const encodeRuntimeRequest = <O extends RuntimeOp>(epoch: string, id: number, op: O, args: RuntimeArgs[O]): RuntimeRequest =>
  decodeRuntimeRequest({ p: RUNTIME_PROTOCOL, v: RUNTIME_PROTOCOL_VERSION, epoch, id, t: 'req', op, args }, epoch);

/**
 * Checks one message from the worker. `opOf` names the op of an open call; an answer or event for any other id is refused.
 * @throws RailgunRuntimeError `protocol`.
 */
export function decodeRuntimeReply(message: unknown, epoch: string, opOf: (id: number) => RuntimeOp | undefined): RuntimeReply {
  try {
    const m = snapshot(message, MAX_REPLY_UNITS);
    const base = head(epoch);
    if (!isObj(m)) return refuse();
    if (m['t'] === 'fatal') return rec({ ...base, id: one(0), t: one('fatal'), code: CODE })(m);
    const op = opOf(CALL_ID(m['id'])) ?? refuse();
    if (m['t'] === 'evt') {
      const { kind, n } = EVENTS[op] ?? refuse();
      return rec({ ...base, id: CALL_ID, t: one('evt'), kind: one(kind), n })(m);
    }
    const res = { ...base, id: CALL_ID, t: one('res') };
    return m['ok'] === true ? rec({ ...res, ok: one(true), value: VALUES[op] })(m) : rec({ ...res, ok: one(false), code: CODE })(m);
  } catch {
    throw new RailgunRuntimeError('protocol');
  }
}
