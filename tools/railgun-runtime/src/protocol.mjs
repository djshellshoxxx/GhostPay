// Protocol v1 on the worker side. This validator is written apart from the one in packages/settlement-railgun, so
// neither bundle holds the other's code. Both run the same test vectors.
//
// A message is a plain structured-clone object with exactly the listed keys. Anything else is refused.

export const P = 'ghostpay.railgun-runtime';
export const V = 1;
export const CHAIN_ID = 31337;
export const LIMITS = Object.freeze({ request: 64 * 1024, response: 1024 * 1024, depth: 6, id: 2 ** 31 - 1, seedBytes: 256, progress: 10_000 });

export const ERROR_CODES = Object.freeze(['bad-request', 'unsupported-op', 'not-booted', 'already-booted', 'busy', 'wrong-chain', 'proxy-mismatch',
  'csp-not-enforced', 'egress-refused', 'store-locked', 'store-corrupt', 'store-full', 'store-write', 'wallet-missing', 'wallet-exists',
  'wallet-mismatch', 'bad-mnemonic', 'rpc', 'sync-incomplete', 'estimate-failed', 'insufficient-balance', 'shape-unsupported', 'artifact-mismatch',
  'prove-failed', 'recipient-refused', 'poi-unavailable', 'fatal']);

/** An error that carries one of ERROR_CODES. Nothing else about it crosses the port. */
export class RuntimeError extends Error {
  constructor(code, detail = '') {
    super(detail === '' ? code : `${code}: ${detail}`);
    this.name = 'RuntimeError';
    this.code = ERROR_CODES.includes(code) ? code : 'fatal';
  }
}

// ------------------------------------------------------------------------------------------------------------ values

const BAD = Symbol('bad');
const own = Object.prototype.hasOwnProperty;

/** Reads the own data properties of a plain object without running any accessor. Null when it is something else. */
function fields(v) {
  if (typeof v !== 'object' || v === null || Array.isArray(v)) return null;
  const proto = Object.getPrototypeOf(v);
  if (proto !== null && proto !== Object.prototype) return null;
  const out = Object.create(null);
  for (const k of Reflect.ownKeys(v)) {
    const d = typeof k === 'string' ? Object.getOwnPropertyDescriptor(v, k) : undefined;
    if (d === undefined || !d.enumerable || !own.call(d, 'value')) return null;
    out[k] = d.value;
  }
  return out;
}
/** Items of a dense array without extra properties, or null. */
function items(v) {
  if (!Array.isArray(v) || Object.getPrototypeOf(v) !== Array.prototype || Reflect.ownKeys(v).length !== v.length + 1) return null;
  const out = [];
  for (let i = 0; i < v.length; i++) {
    const d = Object.getOwnPropertyDescriptor(v, i);
    if (d === undefined || !own.call(d, 'value')) return null;
    out.push(d.value);
  }
  return out;
}

/** Sum of string lengths and buffer sizes, or null when the message is too large, too deep or holds a foreign object. */
export function measure(root, limit) {
  let size = 0;
  const walk = (v, depth) => {
    if (typeof v === 'string') size += v.length;
    else if (typeof v === 'object' && v !== null) {
      if (v instanceof ArrayBuffer) size += v.byteLength;
      else {
        if (depth > LIMITS.depth) return false;
        const f = Array.isArray(v) ? items(v) : fields(v);
        if (f === null) return false;
        for (const x of Object.values(f)) if (!walk(x, depth + 1)) return false;
      }
    }
    return size <= limit;
  };
  return walk(root, 1) ? size : null;
}

// Each check returns the accepted value or BAD.
const is = (test) => (v) => (test(v) ? v : BAD);
const text = (re) => is((v) => typeof v === 'string' && re.test(v));
const lit = (x) => is((v) => v === x);
const oneOf = (...xs) => is((v) => xs.includes(v));
const bool = is((v) => typeof v === 'boolean');
const int = (min, max) => is((v) => Number.isSafeInteger(v) && !Object.is(v, -0) && v >= min && v <= max);
const nullable = (c) => (v) => (v === null ? null : c(v));
const buffer = (min, max) => is((v) => v instanceof ArrayBuffer && v.byteLength >= min && v.byteLength <= max);
const list = (c, min, max) => (v) => {
  const xs = items(v);
  if (xs === null || xs.length < min || xs.length > max) return BAD;
  const out = xs.map(c);
  return out.includes(BAD) ? BAD : out;
};
const obj = (shape, rule = () => true) => (v) => {
  const f = fields(v);
  if (f === null || Object.keys(f).length !== Object.keys(shape).length) return BAD;
  const out = {};
  for (const [k, c] of Object.entries(shape)) {
    if (!(k in f)) return BAD;
    const x = c(f[k]);
    if (x === BAD) return BAD;
    out[k] = x;
  }
  return rule(out) ? out : BAD;
};

const block = int(0, Number.MAX_SAFE_INTEGER);
const dec = text(/^(?:0|[1-9][0-9]{0,77})$(?!\n)/);
const addr = text(/^0x[0-9a-f]{40}$(?!\n)/);
const h32 = text(/^0x[0-9a-f]{64}$(?!\n)/);
const r16 = text(/^0x[0-9a-f]{32}$(?!\n)/);
const hexData = text(/^0x(?:[0-9a-f]{2})*$(?!\n)/);
const digest = text(/^[0-9a-f]{64}$(?!\n)/);
const zk = text(/^0zk1[a-z0-9]{123}$(?!\n)/);
const semver = text(/^(?:0|[1-9][0-9]{0,5})\.(?:0|[1-9][0-9]{0,5})\.(?:0|[1-9][0-9]{0,5})$(?!\n)/);
const shape = text(/^(?:0[1-9]|1[0-3])x(?:0[1-9]|1[0-3])$(?!\n)/);
const seed = buffer(1, LIMITS.seedBytes);
const chainId = lit(CHAIN_ID);
/** JSON text of an object. The text is passed on unchanged. */
const jsonObject = is((v) => {
  if (typeof v !== 'string') return false;
  try {
    const x = JSON.parse(v);
    return typeof x === 'object' && x !== null && !Array.isArray(x);
  } catch {
    return false;
  }
});
const address = obj({ address: zk });
const scanned = obj({ scannedToBlock: block });
const gas = obj({ maxFeePerGas: dec, maxPriorityFeePerGas: dec });
const tx = obj({ chainId, to: addr, data: hexData, value: dec, gasLimit: dec, maxFeePerGas: dec, maxPriorityFeePerGas: dec });
const proved = obj({
  transaction: tx,
  nullifiers: list(h32, 1, 13),
  outputs: list(obj({ role: oneOf('recipient', 'change'), commitmentIndex: int(0, 12), random: r16, value: dec }), 1, 13),
});
const self = lit(true);
const spend = (recipient) => obj({ chainId, token: addr, amount: dec, recipient, sendWithPublicWallet: self, gas });

const TABLE = new Map([
  ['boot', { heavy: true, args: obj({ chainId, proxy: addr, deploymentBlock: block, rpcPath: lit('/rpc'), storeKey: buffer(32, 32) }),
    value: obj({ runtime: semver, sdk: obj({ wallet: semver, engine: semver, sharedModels: semver, snarkjs: semver }), store: oneOf('empty', 'opened'), wallet: bool, shapes: list(shape, 1, 169) }) }],
  ['wallet.create', { heavy: true, args: obj({ creationBlock: block }), value: obj({ address: zk, mnemonic: seed }) }],
  ['wallet.import', { heavy: true, args: obj({ mnemonic: seed, creationBlock: block, expectedAddress: nullable(zk) }), value: address }],
  ['wallet.load', { heavy: true, args: obj({ expectedAddress: zk }), value: address }],
  ['wallet.derive', { heavy: true, args: obj({ mnemonic: seed }), value: address }],
  ['wallet.wipe', { heavy: true, args: obj({}), value: obj({}) }],
  ['engine.status', { args: obj({}), value: obj({ ready: bool, chainId: int(1, Number.MAX_SAFE_INTEGER), proxy: addr, poiRequired: bool }) }],
  ['engine.walletAddress', { args: obj({}), value: address }],
  ['engine.sync', { heavy: true, event: 'progress', args: obj({ chainId }), value: scanned }],
  ['engine.balances', { args: obj({ chainId, token: addr }),
    value: obj({ Spendable: dec, ShieldPending: dec, ProofSubmitted: dec, MissingInternalPOI: dec, MissingExternalPOI: dec, ShieldBlocked: dec, Spent: dec }) }],
  ['engine.estimateGas', { heavy: true,
    args: obj({ operation: oneOf('shield', 'transfer', 'unshield'), chainId, token: addr, amount: dec, recipient: is((v) => zk(v) !== BAD || addr(v) !== BAD), sendWithPublicWallet: self },
      (a) => (a.operation === 'unshield' ? addr : zk)(a.recipient) !== BAD),
    value: obj({ gasLimit: dec, maxFeePerGas: dec, maxPriorityFeePerGas: dec }) }],
  ['engine.populateShield', { heavy: true, args: obj({ chainId, token: addr, amount: dec, recipient: zk, from: addr }), value: obj({ approval: nullable(tx), shield: tx, random: r16 }) }],
  ['engine.proveTransfer', { heavy: true, event: 'progress', args: spend(zk), value: proved }],
  ['engine.proveUnshield', { heavy: true, event: 'progress', args: spend(addr), value: proved }],
  ['engine.artifacts', { args: obj({ nullifiers: int(1, 13), commitments: int(1, 13) }), value: obj({ vkey: jsonObject, zkeySha256: digest, wasmSha256: digest }) }],
  ['engine.poiNodeStatus', { args: obj({ chainId }), value: obj({ status: lit('not-configured') }) }],
  ['engine.activity', { args: obj({ chainId }),
    value: nullable(obj({ firstBlock: block, lastBlock: block, scannedFromBlock: block }, (v) => v.scannedFromBlock <= v.firstBlock && v.firstBlock <= v.lastBlock)) }],
  ['restore.localState', { args: obj({ chainId }),
    value: obj({ walletLoaded: bool, scannedToBlock: nullable(block), scannedAt: nullable(int(1, Number.MAX_SAFE_INTEGER)), address: nullable(zk), scannedFromBlock: nullable(block) },
      (v) => v.scannedToBlock === null || v.scannedFromBlock === null || v.scannedFromBlock <= v.scannedToBlock) }],
  ['restore.scan', { heavy: true, event: 'checkpoint', args: obj({ chainId, fromBlock: block }), value: scanned }],
  ['prover.verify', { heavy: true, args: obj({ vkey: jsonObject, publicSignals: list(dec, 1, 64), proof: jsonObject }), value: obj({ valid: bool }) }],
]);

export const OPS = Object.freeze([...TABLE.keys()]);
/** Only one of these runs at a time. */
export const HEAVY_OPS = Object.freeze(OPS.filter((op) => TABLE.get(op).heavy === true));

const EPOCH = text(/^[0-9a-f]{32}$(?!\n)/);
const callId = int(1, LIMITS.id);

/**
 * Checks one request. `id` is 0 when the message cannot be answered.
 * @returns {{ok:true,id:number,op:string,args:object}|{ok:false,id:number,code:string}}
 */
export function decodeRequest(data, epoch) {
  const refuse = (id, code = 'bad-request') => ({ ok: false, id, code });
  const m = fields(data);
  if (m === null || EPOCH(epoch) === BAD || m.p !== P || m.v !== V || m.epoch !== epoch || m.t !== 'req' || callId(m.id) === BAD) return refuse(0);
  if (Object.keys(m).some((k) => !['p', 'v', 'epoch', 'id', 't', 'op', 'args'].includes(k))) return refuse(0);
  if (typeof m.op !== 'string') return refuse(m.id);
  const row = TABLE.get(m.op);
  if (row === undefined) return refuse(m.id, 'unsupported-op');
  if (measure(data, LIMITS.request) === null) return refuse(m.id);
  const args = row.args(m.args);
  return args === BAD ? refuse(m.id) : { ok: true, id: m.id, op: m.op, args };
}

// ----------------------------------------------------------------------------------------------------------- replies

const broken = () => {
  throw new Error('reply breaks the protocol');
};

/** Checks a result against the table. Throws instead of letting a malformed result leave the worker. */
export function checkValue(op, value) {
  const out = TABLE.has(op) && measure(value, LIMITS.response) !== null ? TABLE.get(op).value(value) : BAD;
  return out === BAD ? broken() : out;
}

const envelope = { p: lit(P), v: lit(V), epoch: EPOCH, id: callId };
const code = oneOf(...ERROR_CODES);
const REPLY = {
  ok: (op) => obj({ ...envelope, t: lit('res'), ok: lit(true), value: TABLE.get(op).value }),
  no: () => obj({ ...envelope, t: lit('res'), ok: lit(false), code }),
  evt: (op) => obj({ ...envelope, t: lit('evt'), kind: lit(TABLE.get(op).event ?? BAD), n: TABLE.get(op).event === 'progress' ? int(0, LIMITS.progress) : block }),
  fatal: () => obj({ ...envelope, id: lit(0), t: lit('fatal'), code }),
};

/** Checks one outgoing message for the open call `{epoch, id, op}`. Every message passes here before it is sent. */
export function checkReply(message, { epoch, id, op }) {
  const m = fields(message);
  if (m === null || m.epoch !== epoch || measure(message, LIMITS.response) === null) return broken();
  if (m.t === 'fatal') return REPLY.fatal()(message) === BAD ? broken() : message;
  if (m.id !== id || !TABLE.has(op)) return broken();
  const check = m.t === 'evt' ? REPLY.evt(op) : m.ok === true ? REPLY.ok(op) : REPLY.no();
  return check(message) === BAD ? broken() : message;
}

/** Event kind that an op may send, or null. */
export const eventKind = (op) => TABLE.get(op)?.event ?? null;
