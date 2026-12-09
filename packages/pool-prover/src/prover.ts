import { sha256 } from '@noble/hashes/sha2.js';
import { bytesToHex } from '@noble/hashes/utils.js';

/** Which circuit to prove. */
export type CircuitKind = 'withdraw' | 'commitment';

/** Number of public signals per circuit (packages/pool-circuits/INTERFACE.md). */
export const PUBLIC_SIGNAL_COUNT: Readonly<Record<CircuitKind, number>> = Object.freeze({ withdraw: 9, commitment: 4 });

/** Ceremony labels the prover accepts (SP-CIR-7). */
export type CeremonyLabel = 'INSECURE-LOCAL' | 'TESTNET-CEREMONY';

/** Error codes of the prover. */
export type ProverErrorCode = 'WRONG_CHAIN' | 'ARTIFACT_HASH' | 'ARTIFACT_LABEL' | 'ARTIFACT_LOAD' | 'PROVE_FAILED' | 'BAD_PROOF' | 'BAD_REQUEST' | 'ABORTED' | 'TIMEOUT' | 'WORKER_UNAVAILABLE' | 'WORKER_FAILED';

/** Typed prover error; messages never contain witness data. */
export class ProverError extends Error {
  public readonly code: ProverErrorCode;

  public constructor(code: ProverErrorCode, message: string) {
    super(message);
    this.name = 'ProverError';
    this.code = code;
  }
}

/** Where to find the circuit files and what they must hash to. */
export interface ProverArtifacts {
  /** `https:`, `http:` (loopback), `file:` URL or absolute path. */
  readonly wasmUrl: string;
  readonly zkeyUrl: string;
  /** Lower-case hex SHA-256 of the files. Mandatory. */
  readonly sha256: { readonly wasm: string; readonly zkey: string };
  /** Every artifact set must carry a ceremony label. */
  readonly label: CeremonyLabel;
}

/** snarkjs Groth16 proof JSON. */
export interface Groth16Proof {
  readonly pi_a: string[];
  readonly pi_b: string[][];
  readonly pi_c: string[];
  readonly protocol?: string;
  readonly curve?: string;
}

/** Proof plus public signals. */
export interface ProveResult {
  readonly proof: Groth16Proof;
  readonly publicSignals: string[];
}

/** Swappable Groth16 engine (the default wraps snarkjs; tests inject a stub). */
export interface Groth16Engine {
  fullProve(input: Record<string, unknown>, wasm: Uint8Array, zkey: Uint8Array): Promise<{ proof: unknown; publicSignals: string[] }>;
  verify(vkey: unknown, publicSignals: readonly string[], proof: unknown): Promise<boolean>;
}

/** Byte loader (swappable for tests and workers). */
export type ArtifactLoader = (url: string) => Promise<Uint8Array>;

const TESTNETS = [31337, 11155111, 84532];

function assertChain(chainId: number): void {
  if (!Number.isSafeInteger(chainId) || !TESTNETS.includes(chainId)) throw new ProverError('WRONG_CHAIN', 'chain is not a supported testnet');
}

let snarkjsMod: Promise<typeof import('snarkjs')> | undefined;
let bn128Init: Promise<unknown> | undefined;
let bn128Terminate: Promise<void> | undefined;
let activeSnarkOps = 0;
/** Resolvers of terminateProver() calls that arrived while operations ran; the last operation to finish drains the pool and settles them. */
const pendingTerminate: (() => void)[] = [];

function loadSnarkjs(): Promise<typeof import('snarkjs')> {
  if (snarkjsMod === undefined) {
    snarkjsMod = import('snarkjs').catch((err: unknown) => {
      snarkjsMod = undefined;
      throw err;
    });
  }
  return snarkjsMod;
}

/** Only called with no tracked operation running, so no pool initialization can be pending (GPZK-12). */
async function terminateCurveNow(): Promise<void> {
  if (bn128Terminate !== undefined) return bn128Terminate;
  bn128Terminate = (async () => {
    const c = (globalThis as { curve_bn128?: { terminate?: () => Promise<void> } | null }).curve_bn128;
    if (c?.terminate !== undefined) await c.terminate();
  })().finally(() => {
    bn128Terminate = undefined;
  });
  return bn128Terminate;
}

async function ensureBn128Pool(snarkjs: typeof import('snarkjs')): Promise<void> {
  if (bn128Terminate !== undefined) await bn128Terminate.catch(() => undefined);
  const g = globalThis as { curve_bn128?: unknown };
  if (g.curve_bn128 !== undefined && g.curve_bn128 !== null) return;
  if (snarkjs.curves === undefined) return;
  bn128Init ??= snarkjs.curves.getCurveFromName('bn128').finally(() => {
    bn128Init = undefined;
  });
  await bn128Init;
}

async function runTracked<T>(initPool: boolean, fn: (snarkjs: typeof import('snarkjs')) => Promise<T>): Promise<T> {
  activeSnarkOps++;
  try {
    const snarkjs = await loadSnarkjs();
    if (initPool) await ensureBn128Pool(snarkjs);
    return await fn(snarkjs);
  } finally {
    activeSnarkOps--;
    if (pendingTerminate.length > 0 && activeSnarkOps === 0) {
      const waiting = pendingTerminate.splice(0);
      // Not awaited here: the operation returns without waiting for the teardown, and the waiters settle on a later
      // macrotask, after every operation promise (and its callers' continuations) has settled. A caller that awaits
      // terminateProver() and then exits cannot lose a result that was already computed (stress S3).
      void terminateCurveNow().catch(() => undefined).then(() => {
        setTimeout(() => { for (const settle of waiting) settle(); }, 0);
      });
    }
  }
}

/** Lazily load the pinned engine. A dedicated browser worker must not spawn nested blob workers. */
export function createSnarkjsEngine(singleThread?: true): Groth16Engine {
  return {
    fullProve(input, wasm, zkey) {
      return runTracked(singleThread !== true, ({ groth16 }) => {
        return groth16.fullProve(input, { type: 'mem', data: wasm }, { type: 'mem', data: zkey },
          undefined, undefined, singleThread === true ? { singleThread: true } : undefined);
      });
    },
    verify(vkey, signals, proof) {
      return runTracked(true, ({ groth16 }) => groth16.verify(vkey, signals, proof));
    },
  };
}

/** Default native engine retains the dependency's normal thread selection. */
export const snarkjsEngine = createSnarkjsEngine();

const LOOPBACK = /^(localhost|127\.0\.0\.1|\[::1\])$/;

/**
 * Default loader: `https:`, loopback `http:`, `file:` and absolute paths.
 *
 * @security Refuses remote plain `http`. Content is hash-checked by the caller regardless of source.
 */
export const defaultLoader: ArtifactLoader = async (url) => {
  try {
    const win32 = typeof process !== 'undefined' && process.platform === 'win32';
    // On Windows, `//host`, `\\host` (and mixed) paths and file: URLs naming a host reach SMB servers: refuse them.
    if (win32 && (/^[\\/]{2}/.test(url) || (url.startsWith('file:') && (new URL(url).hostname !== '' || new URL(url).pathname.startsWith('//'))))) {
      throw new Error('unc');
    }
    // Windows drive paths (C:\x or C:/x) are filesystem paths, not URLs with a "c:" scheme.
    const windowsDrivePath = win32 && /^[A-Za-z]:[\\/](?![\\/])/.test(url);
    if (url.startsWith('/') || url.startsWith('file:') || windowsDrivePath) {
      const { readFile } = await import('node:fs/promises');
      const path = url.startsWith('file:') ? new URL(url) : url;
      return new Uint8Array(await readFile(path));
    }
    const MAX_ARTIFACT_BYTES = 64 * 1024 * 1024;
    const u = new URL(url);
    if (u.protocol !== 'https:' && !(u.protocol === 'http:' && LOOPBACK.test(u.hostname))) throw new Error('scheme');
    // Never follow a redirect or leak credentials/referrer: the artifact host is the only origin the caller chose.
    const res = await fetch(u, {
      redirect: 'error',
      credentials: 'omit',
      referrerPolicy: 'no-referrer',
      cache: 'no-store',
    });
    if (!res.ok || res.redirected) throw new Error('status');
    const cl = res.headers.get('content-length');
    if (cl !== null && (!/^[0-9]+$/.test(cl.trim()) || Number(cl) > MAX_ARTIFACT_BYTES)) throw new Error('size');
    if (res.body !== null) {
      const reader = res.body.getReader();
      const chunks: Uint8Array[] = [];
      let total = 0;
      try {
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          total += value.byteLength;
          if (total > MAX_ARTIFACT_BYTES) {
            try { await reader.cancel(); } catch { /* ignore */ }
            throw new Error('size');
          }
          chunks.push(value);
        }
      } finally {
        reader.releaseLock();
      }
      const out = new Uint8Array(total);
      let off = 0;
      for (const c of chunks) {
        out.set(c, off);
        off += c.byteLength;
      }
      return out;
    }
    const buf = new Uint8Array(await res.arrayBuffer());
    if (buf.byteLength > MAX_ARTIFACT_BYTES) throw new Error('size');
    return buf;
  } catch {
    throw new ProverError('ARTIFACT_LOAD', 'could not load circuit artifact');
  }
};

/** Constant-time-ish lower-case hex compare of two digests (public data, but avoids early exit habits). */
function sameHex(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let d = 0;
  for (let i = 0; i < a.length; i++) d |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return d === 0;
}

/** Options shared by {@link prove} and {@link loadArtifacts}. */
export interface ProverOptions {
  readonly loader?: ArtifactLoader;
  readonly engine?: Groth16Engine;
}

/** Verified circuit bytes. */
export interface LoadedArtifacts {
  readonly wasm: Uint8Array;
  readonly zkey: Uint8Array;
  readonly label: CeremonyLabel;
}

/**
 * Loads and hash-verifies circuit artifacts (SP-SDK-5, SP-CIR-7).
 *
 * @throws ProverError `ARTIFACT_LABEL` without a known ceremony label, `ARTIFACT_HASH` on a SHA-256
 *   mismatch, `ARTIFACT_LOAD` on I/O failure.
 * @security The hashes are the trust anchor (published in the circuits package `SHA256SUMS`). A mismatch
 *   means the files are not the ones the on-chain verifier was generated from; refuse to prove with them.
 */
export async function loadArtifacts(a: ProverArtifacts, opts: ProverOptions = {}): Promise<LoadedArtifacts> {
  if (typeof a !== 'object' || a === null || Array.isArray(a)) throw new ProverError('BAD_REQUEST', 'artifacts must be an object');
  if (typeof opts !== 'object' || opts === null || Array.isArray(opts)) throw new ProverError('BAD_REQUEST', 'invalid prover options');
  // Snapshot URLs, label and pins before any await, so a caller or loader mutating the request cannot change them.
  const { label, wasmUrl, zkeyUrl, sha256: hashes } = a;
  if (label !== 'INSECURE-LOCAL' && label !== 'TESTNET-CEREMONY') throw new ProverError('ARTIFACT_LABEL', 'artifacts must be labelled INSECURE-LOCAL or TESTNET-CEREMONY');
  if (typeof wasmUrl !== 'string' || wasmUrl.length === 0 || typeof zkeyUrl !== 'string' || zkeyUrl.length === 0) {
    throw new ProverError('BAD_REQUEST', 'artifact URLs must be non-empty strings');
  }
  if (typeof hashes !== 'object' || hashes === null || Array.isArray(hashes) || typeof hashes.wasm !== 'string' || typeof hashes.zkey !== 'string') {
    throw new ProverError('BAD_REQUEST', 'artifact sha256 pins must be strings');
  }
  const wasmHash = hashes.wasm.toLowerCase();
  const zkeyHash = hashes.zkey.toLowerCase();
  const load = opts.loader ?? defaultLoader;
  const [rawWasm, rawZkey] = await Promise.all([load(wasmUrl), load(zkeyUrl)]);
  // An ArrayBuffer (or anything else) would make the copy below a shared view; refuse it.
  if (!(rawWasm instanceof Uint8Array) || !(rawZkey instanceof Uint8Array)) throw new ProverError('ARTIFACT_LOAD', 'artifact loader must return a Uint8Array');
  // Own copies: the bytes that are hashed are the bytes used, even if the loader later mutates its buffers.
  const wasm = new Uint8Array(rawWasm);
  const zkey = new Uint8Array(rawZkey);
  if (!sameHex(bytesToHex(sha256(wasm)), wasmHash)) throw new ProverError('ARTIFACT_HASH', 'wasm hash mismatch');
  if (!sameHex(bytesToHex(sha256(zkey)), zkeyHash)) throw new ProverError('ARTIFACT_HASH', 'zkey hash mismatch');
  return { wasm, zkey, label };
}

/** Parameters of {@link prove}. */
export interface ProveRequest {
  readonly kind: CircuitKind;
  readonly chainId: number;
  /** Witness input (decimal strings). Contains note secrets: never log. */
  readonly inputs: Record<string, unknown>;
  readonly artifacts: ProverArtifacts;
  /** If given, the output public signals must equal these decimal strings (client-side SP-CIR-5 check). */
  readonly expectedSignals?: readonly string[];
}

/** Check the request's routing before starting a worker or loading artifacts. */
export function validateProveRequest(req: ProveRequest): void {
  if (typeof req !== 'object' || req === null || Array.isArray(req)) throw new ProverError('BAD_REQUEST', 'invalid proof request');
  assertChain(req.chainId);
  if (req.kind !== 'withdraw' && req.kind !== 'commitment') throw new ProverError('BAD_REQUEST', 'unknown circuit');
  const expected: unknown = req.expectedSignals;
  if (expected !== undefined && !Array.isArray(expected)) throw new ProverError('BAD_REQUEST', 'expectedSignals must be an array');
}

/** BN254 scalar field (public signals) and base field (proof coordinates). Values must be canonical and reduced. */
const SCALAR_FIELD = 21888242871839275222246405745257275088548364400416034343698204186575808495617n;
const BASE_FIELD = 21888242871839275222246405745257275088696311157297823662689037894645226208583n;

function isDecimalVector(value: unknown, length: number, modulus: bigint): value is string[] {
  if (!Array.isArray(value) || value.length !== length) return false;
  // for..of also visits sparse entries, unlike Array.every.
  for (const item of value as unknown[]) {
    if (typeof item !== 'string' || !/^(0|[1-9][0-9]{0,76})$/.test(item) || BigInt(item) >= modulus) return false;
  }
  return true;
}

/**
 * Affine snarkjs proof JSON only (GPZK-11): z = 1 for pi_a and pi_c, and [1, 0] for pi_b. snarkjs emits exactly this,
 * and the calldata keeps only x and y, while ffjavascript would also accept other projective representatives
 * (and z = 0, the point at infinity) that the chain verifier would then receive as different points.
 */
function isProof(p: unknown): p is Groth16Proof {
  if (typeof p !== 'object' || p === null) return false;
  const o = p as Record<string, unknown>;
  const a = o['pi_a'];
  const b = o['pi_b'];
  const c = o['pi_c'];
  if (!isDecimalVector(a, 3, BASE_FIELD) || !isDecimalVector(c, 3, BASE_FIELD) || !Array.isArray(b) || b.length !== 3) return false;
  const rows = [...b as unknown[]];
  if (!rows.every((row) => isDecimalVector(row, 2, BASE_FIELD))) return false;
  const bz = rows[2] as string[];
  return a[2] === '1' && c[2] === '1' && bz[0] === '1' && bz[1] === '0' &&
    (o['protocol'] === undefined || o['protocol'] === 'groth16') &&
    (o['curve'] === undefined || o['curve'] === 'bn128');
}

/** Validate and copy the transport shape; this is not cryptographic verification. */
function snapshotArray(raw: unknown, maxLen: number): unknown[] | null {
  if (!Array.isArray(raw)) return null;
  const list = raw as readonly unknown[];
  const len = list.length;
  if (len > maxLen) return null;
  const out: unknown[] = [];
  for (let i = 0; i < len; i += 1) out.push(list[i]);
  return out;
}

function snapshotProof(raw: unknown): unknown {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return null;
  const r = raw as Record<string, unknown>;
  const piA = snapshotArray(r['pi_a'], 16);
  const piBRows = snapshotArray(r['pi_b'], 16);
  const piC = snapshotArray(r['pi_c'], 16);
  if (piA === null || piBRows === null || piC === null) return null;
  const piB: unknown[] = [];
  for (const row of piBRows) {
    const snapRow = snapshotArray(row, 16);
    if (snapRow === null) return null;
    piB.push(snapRow);
  }
  const protocol = r['protocol'];
  const curve = r['curve'];
  return {
    pi_a: piA,
    pi_b: piB,
    pi_c: piC,
    ...(protocol === undefined ? {} : { protocol }),
    ...(curve === undefined ? {} : { curve }),
  };
}

export function readProveResult(value: unknown, kind: CircuitKind, expectedSignals?: readonly string[]): ProveResult {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new ProverError('BAD_PROOF', 'prover output has an unexpected shape');
  }
  const out = value as Record<string, unknown>;
  const proofSnap = snapshotProof(out['proof']);
  const signalCount = PUBLIC_SIGNAL_COUNT[kind];
  const publicSignalsSnap = snapshotArray(out['publicSignals'], signalCount);
  if (proofSnap === null || publicSignalsSnap === null || !isProof(proofSnap) || !isDecimalVector(publicSignalsSnap, signalCount, SCALAR_FIELD)) {
    throw new ProverError('BAD_PROOF', 'prover output has an unexpected shape');
  }
  const expectedUnknown: unknown = expectedSignals;
  if (expectedUnknown !== undefined) {
    if (!Array.isArray(expectedUnknown)) {
      throw new ProverError('BAD_REQUEST', 'expectedSignals must be an array');
    }
    const expectedList = expectedUnknown as readonly unknown[];
    const expectedLen = expectedList.length;
    if (expectedLen !== publicSignalsSnap.length) {
      throw new ProverError('BAD_PROOF', 'public signals differ from the request');
    }
    for (let i = 0; i < expectedLen; i += 1) {
      if (expectedList[i] !== publicSignalsSnap[i]) {
        throw new ProverError('BAD_PROOF', 'public signals differ from the request');
      }
    }
  }
  // Do not pass through unexpected fields from an engine or worker reply.
  return { proof: proofSnap, publicSignals: publicSignalsSnap };
}

/** Own the complete circuit-data graph, including arrays, before artifact loading can yield. */
function captureWitness(input: Record<string, unknown>): Record<string, unknown> {
  try {
    const owned = structuredClone(input);
    if (typeof owned !== 'object' || owned === null || Array.isArray(owned)) throw new Error('shape');
    // Circuit inputs are plain data, arrays and scalar values. In particular, structuredClone preserves
    // SharedArrayBuffer backing memory, so accepting arbitrary built-ins would not provide ownership.
    const pending: unknown[] = [owned];
    const seen = new WeakSet<object>();
    while (pending.length > 0) {
      const value = pending.pop();
      if (typeof value !== 'object' || value === null || seen.has(value)) continue;
      seen.add(value);
      const proto: unknown = Object.getPrototypeOf(value);
      if (!Array.isArray(value) && proto !== Object.prototype && proto !== null) throw new Error('shape');
      pending.push(...Object.values(value as Record<string, unknown>));
    }
    return owned;
  } catch {
    throw new ProverError('BAD_REQUEST', 'could not capture witness inputs');
  }
}

/**
 * Generates a Groth16 proof locally. Nothing leaves the process: witnesses and secrets stay in memory.
 *
 * @throws ProverError `WRONG_CHAIN`, artifact errors, `PROVE_FAILED` (unsatisfied constraint or engine
 *   error; the message carries no witness data), `BAD_PROOF` (unexpected output shape or signals).
 * @security Runs in the caller's process (Web Worker or Node). Error messages deliberately omit inputs.
 */
export async function prove(req: ProveRequest, opts: ProverOptions = {}): Promise<ProveResult> {
  if (typeof req !== 'object' || req === null || Array.isArray(req)) throw new ProverError('BAD_REQUEST', 'invalid proof request');
  if (typeof opts !== 'object' || opts === null || Array.isArray(opts)) throw new ProverError('BAD_REQUEST', 'invalid prover options');
  // Read every request field and the engine once, before validation and before any await: later mutation of the
  // request or options cannot change the circuit, inputs, artifacts, expected signals or engine used.
  const { kind, chainId, inputs: input, artifacts, expectedSignals: expected } = req;
  const engine = opts.engine ?? snarkjsEngine;
  validateProveRequest({ kind, chainId, inputs: input, artifacts, ...(expected === undefined ? {} : { expectedSignals: expected }) });
  const inputs = captureWitness(input);
  const expectedSignals = expected === undefined ? undefined : Array.from(expected);
  const { wasm, zkey } = await loadArtifacts(artifacts, opts);
  let out: { proof: unknown; publicSignals: string[] };
  try {
    out = await engine.fullProve(inputs, wasm, zkey);
  } catch {
    throw new ProverError('PROVE_FAILED', 'proof generation failed (inputs violate a circuit constraint or artifacts are invalid)');
  }
  return readProveResult(out, kind, expectedSignals);
}

/**
 * Verifies a proof against a verification key (cheap pre-check used by the relayer).
 *
 * @returns False for an invalid proof or any engine error (fail closed).
 */
export async function verify(kind: CircuitKind, vkey: unknown, proof: Groth16Proof, publicSignals: readonly string[], opts: ProverOptions = {}): Promise<boolean> {
  // Everything runs inside try, so hostile input (throwing getters, proxies) fails closed. The caller's signals and
  // proof are copied once, then only the copies are checked and passed to the engine: mutating the originals while
  // the engine loads cannot deliver an unchecked value (no check-then-use across the await).
  // Public signals use the scalar field; proof coordinates use the base field (see isProof).
  try {
    const engine = opts.engine ?? snarkjsEngine;
    if (kind !== 'withdraw' && kind !== 'commitment') return false;
    const signals: unknown = Array.isArray(publicSignals) ? Array.from(publicSignals as readonly unknown[]) : undefined;
    const owned = copyProof(proof);
    if (owned === undefined || !isDecimalVector(signals, PUBLIC_SIGNAL_COUNT[kind], SCALAR_FIELD) || !isProof(owned)) return false;
    return (await engine.verify(vkey, signals, owned)) === true;
  } catch {
    return false;
  }
}

/** One read of each proof field, copied into fresh arrays; shape and range are checked afterwards by isProof. */
function copyProof(p: unknown): Record<string, unknown> | undefined {
  if (typeof p !== 'object' || p === null) return undefined;
  const { pi_a, pi_b, pi_c, protocol, curve } = p as Record<string, unknown>;
  if (!Array.isArray(pi_a) || !Array.isArray(pi_b) || !Array.isArray(pi_c)) return undefined;
  return {
    pi_a: Array.from(pi_a as unknown[]),
    pi_b: Array.from(pi_b as unknown[], (row) => (Array.isArray(row) ? Array.from(row as unknown[]) : row)),
    pi_c: Array.from(pi_c as unknown[]),
    ...(protocol === undefined ? {} : { protocol }),
    ...(curve === undefined ? {} : { curve }),
  };
}

/** Message protocol for the Web Worker entry (`worker.ts`). */
export type WorkerRequest = { readonly id: number; readonly req: ProveRequest };
/** Worker reply. Failures carry only a fixed code, never arbitrary error text. */
export type WorkerResponse = { readonly id: number; readonly ok: true; readonly result: ProveResult } | { readonly id: number; readonly ok: false; readonly code: ProverErrorCode | 'UNKNOWN' };

/** Handles one worker message; shared by the worker entry and tests. */
export async function handleWorkerRequest(m: WorkerRequest, opts: ProverOptions = {}): Promise<WorkerResponse> {
  if (typeof m !== 'object' || m === null || Array.isArray(m)) {
    return { id: -1, ok: false, code: 'BAD_REQUEST' };
  }
  let id = -1;
  try {
    const rawId: unknown = m.id;
    if (typeof rawId !== 'number' || !Number.isFinite(rawId)) return { id: -1, ok: false, code: 'BAD_REQUEST' };
    id = rawId;
    const req = m.req;
    return { id, ok: true, result: await prove(req, opts) };
  } catch (e) {
    return { id, ok: false, code: e instanceof ProverError ? e.code : 'UNKNOWN' };
  }
}

/**
 * Stops snarkjs/ffjavascript worker threads so a Node process can exit.
 *
 * While operations started through this package's engines are running, the pool is not torn down under them
 * (ffjavascript would never settle their worker tasks): the call resolves once they have all finished, operations
 * started in the meantime included, and the pool has been drained. A failed teardown during that drain is ignored.
 * Later calls rebuild the pool.
 *
 * @remarks ffjavascript keeps `curve_bn128` on `globalThis`. Direct snarkjs use outside this package is not tracked.
 */
export async function terminateProver(): Promise<void> {
  if (activeSnarkOps === 0) return terminateCurveNow();
  return new Promise<void>((resolve) => { pendingTerminate.push(resolve); });
}
