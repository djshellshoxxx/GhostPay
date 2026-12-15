import { ProverError, readProveResult, validateProveRequest, type ProveRequest, type ProveResult, type ProverErrorCode, type WorkerRequest } from './prover.js';

/** Small browser port, injectable for deterministic lifecycle tests. */
export interface ProverWorker {
  onmessage: ((event: { data: unknown }) => void) | null;
  onerror: ((event: { preventDefault(): void }) => void) | null;
  onmessageerror: (() => void) | null;
  postMessage(message: WorkerRequest): void;
  terminate(): void;
}

export type ProverWorkerFactory = () => ProverWorker;

/** Bundle the built package with an ES module worker output (for example, Vite worker.format = 'es'). */
export function createProverWorker(): ProverWorker {
  return new Worker(new URL('./worker.js', import.meta.url), { type: 'module' }) as unknown as ProverWorker;
}

export const DEFAULT_PROVER_TIMEOUT_MS = 120_000;

export interface WorkerProverOptions {
  readonly signal?: AbortSignal;
  /** Positive integer, at most 2^31 - 1; defaults to two minutes. */
  readonly timeoutMs?: number;
  /** Must create a fresh dedicated worker for each call. */
  readonly workerFactory?: ProverWorkerFactory;
}

const ERROR_CODES: readonly ProverErrorCode[] = [
  'WRONG_CHAIN', 'ARTIFACT_HASH', 'ARTIFACT_LABEL', 'ARTIFACT_LOAD', 'PROVE_FAILED',
  'BAD_PROOF', 'BAD_REQUEST', 'ABORTED', 'TIMEOUT', 'WORKER_UNAVAILABLE', 'WORKER_FAILED',
];

const failure = (code: ProverErrorCode): ProverError => new ProverError(code, `proof worker failed: ${code}`);
let nextId = 0;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const proto: unknown = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function cloneSafeGraph(value: unknown, seen = new WeakSet<object>()): unknown {
  if (typeof value === 'function' || typeof value === 'symbol') {
    throw failure('BAD_REQUEST');
  }
  if (typeof value !== 'object' || value === null) return value;
  if (seen.has(value)) throw failure('BAD_REQUEST');
  seen.add(value);
  if (ArrayBuffer.isView(value)) {
    // SharedArrayBuffer views share backing memory across structuredClone / worker boundaries.
    throw failure('BAD_REQUEST');
  }
  if (value instanceof ArrayBuffer || (typeof SharedArrayBuffer !== 'undefined' && value instanceof SharedArrayBuffer)) {
    throw failure('BAD_REQUEST');
  }
  if (Array.isArray(value)) {
    if (Object.getPrototypeOf(value) !== Array.prototype) throw failure('BAD_REQUEST');
    const descs: Record<string, PropertyDescriptor> = Object.getOwnPropertyDescriptors(value);
    const len = descs['length']?.value as unknown;
    if (typeof len !== 'number' || !Number.isSafeInteger(len) || len < 0) throw failure('BAD_REQUEST');
    if (Reflect.ownKeys(descs).length !== len + 1) throw failure('BAD_REQUEST');
    const arr: unknown[] = [];
    for (let i = 0; i < len; i += 1) {
      const d = descs[String(i)];
      if (d === undefined || !('value' in d)) throw failure('BAD_REQUEST');
      arr.push(cloneSafeGraph(d.value, seen));
    }
    return arr;
  }
  if (!isPlainObject(value)) throw failure('BAD_REQUEST');
  const descs: Record<string, PropertyDescriptor> = Object.getOwnPropertyDescriptors(value);
  if (Reflect.ownKeys(descs).some((k) => typeof k !== 'string')) throw failure('BAD_REQUEST');
  const out: Record<string, unknown> = {};
  for (const [key, d] of Object.entries(descs)) {
    if (!('value' in d)) throw failure('BAD_REQUEST');
    if (d.enumerable) out[key] = cloneSafeGraph(d.value, seen);
  }
  return out;
}

function capturePlainGraph<T>(value: unknown): T {
  try {
    const safe = cloneSafeGraph(value);
    // Descriptor traversal cannot distinguish a transparent Proxy from a plain object; structuredClone rejects Proxies natively.
    structuredClone(value);
    return safe as T;
  } catch (error) {
    if (error instanceof ProverError) throw error;
    throw failure('BAD_REQUEST');
  }
}

function captureExpectedSignals(rawExpected: unknown): readonly string[] | undefined {
  if (rawExpected === undefined) return undefined;
  try {
    if (!Array.isArray(rawExpected) || Object.getPrototypeOf(rawExpected) !== Array.prototype) {
      throw failure('BAD_REQUEST');
    }
    const descs: Record<string, PropertyDescriptor> = Object.getOwnPropertyDescriptors(rawExpected);
    const len = descs['length']?.value as unknown;
    if (typeof len !== 'number' || !Number.isSafeInteger(len) || len < 0) throw failure('BAD_REQUEST');
    if (Reflect.ownKeys(descs).length !== len + 1) throw failure('BAD_REQUEST');
    const out: string[] = [];
    for (let i = 0; i < len; i += 1) {
      const d = descs[String(i)];
      if (d === undefined || !('value' in d) || typeof d.value !== 'string') throw failure('BAD_REQUEST');
      out.push(d.value);
    }
    structuredClone(rawExpected);
    return out;
  } catch (error) {
    if (error instanceof ProverError) throw error;
    throw failure('BAD_REQUEST');
  }
}

function captureRequest(req: ProveRequest): ProveRequest {
  let rawKind: ProveRequest['kind'];
  let rawChainId: number;
  let rawInputs: unknown;
  let rawArtifacts: unknown;
  let rawExpected: unknown;
  try {
    if (!isPlainObject(req)) throw failure('BAD_REQUEST');
    rawKind = req.kind;
    rawChainId = req.chainId;
    rawInputs = req.inputs;
    rawArtifacts = req.artifacts;
    rawExpected = req.expectedSignals;
    if (!isPlainObject(rawInputs)) throw failure('BAD_REQUEST');
  } catch (error) {
    if (error instanceof ProverError) throw error;
    throw failure('BAD_REQUEST');
  }
  const expectedCopy = captureExpectedSignals(rawExpected);
  const inputsSnapshot = capturePlainGraph<Record<string, unknown>>(rawInputs);
  const artifactsSnapshot = capturePlainGraph<ProveRequest['artifacts']>(rawArtifacts);
  const snapshot: ProveRequest = {
    kind: rawKind,
    chainId: rawChainId,
    inputs: inputsSnapshot,
    artifacts: artifactsSnapshot,
    ...(expectedCopy === undefined ? {} : { expectedSignals: expectedCopy }),
  };
  validateProveRequest(snapshot);
  return snapshot;
}

/**
 * Generate a proof in a dedicated browser worker. All terminal paths terminate it.
 * Cancellation stops the worker, including ongoing artifact loading and proving;
 * it does not send witness material or arbitrary error text back to the caller.
 * Caller-owned inputs are not erased. Worker termination is not a memory-erasure guarantee.
 */
export async function proveInWorker(req: ProveRequest, opts: WorkerProverOptions = {}): Promise<ProveResult> {
  let signal: AbortSignal | undefined;
  let timeoutMs: number | undefined;
  let workerFactory: ProverWorkerFactory | undefined;
  try {
    if (typeof opts !== 'object' || opts === null || Array.isArray(opts)) throw failure('BAD_REQUEST');
    signal = opts.signal;
    timeoutMs = opts.timeoutMs;
    workerFactory = opts.workerFactory;
  } catch (error) {
    if (error instanceof ProverError) throw error;
    throw failure('BAD_REQUEST');
  }
  if (signal?.aborted === true) throw failure('ABORTED');
  const snapshot = captureRequest(req);
  const resolvedTimeoutMs = timeoutMs ?? DEFAULT_PROVER_TIMEOUT_MS;
  if (!Number.isSafeInteger(resolvedTimeoutMs) || resolvedTimeoutMs <= 0 || resolvedTimeoutMs > 2_147_483_647) {
    throw failure('BAD_REQUEST');
  }

  const kind = snapshot.kind;
  const expectedSignals = snapshot.expectedSignals;
  const id = nextId = (nextId + 1) % 0xffff_ffff;
  let worker: ProverWorker;
  try { worker = (workerFactory ?? createProverWorker)(); }
  catch { throw failure('WORKER_UNAVAILABLE'); }

  return new Promise<ProveResult>((resolve, reject) => {
    let closed = false;
    const timer = setTimeout(() => { finish(failure('TIMEOUT')); }, resolvedTimeoutMs);
    const finish = (error?: ProverError, result?: ProveResult): void => {
      if (closed) return;
      closed = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', abort);
      worker.onmessage = null;
      worker.onerror = null;
      worker.onmessageerror = null;
      // A broken custom port must not strand the caller's promise during cleanup.
      try { worker.terminate(); } catch { /* Best-effort termination of a custom port. */ }
      if (result !== undefined) resolve(result);
      else reject(error ?? failure('WORKER_FAILED'));
    };
    const abort = (): void => { finish(failure('ABORTED')); };
    worker.onerror = (event): void => {
      event.preventDefault();
      finish(failure('WORKER_FAILED'));
    };
    worker.onmessageerror = (): void => { finish(failure('WORKER_FAILED')); };
    worker.onmessage = ({ data }): void => {
      if (closed) return;
      try {
        if (typeof data !== 'object' || data === null) throw failure('BAD_PROOF');
        const reply = data as Record<string, unknown>;
        if (reply['id'] !== id) throw failure('BAD_PROOF');
        if (reply['ok'] === true) {
          finish(undefined, readProveResult(reply['result'], kind, expectedSignals));
        } else if (reply['ok'] === false) {
          const code = reply['code'];
          finish(failure(typeof code === 'string' && ERROR_CODES.includes(code as ProverErrorCode) ? code as ProverErrorCode : 'WORKER_FAILED'));
        } else throw failure('BAD_PROOF');
      } catch (error) {
        finish(error instanceof ProverError ? error : failure('BAD_PROOF'));
      }
    };
    signal?.addEventListener('abort', abort, { once: true });
    // Covers an abort during factory creation, before the listener existed.
    if (signal?.aborted === true) { abort(); return; }
    try { worker.postMessage({ id, req: snapshot }); }
    catch { finish(failure('WORKER_FAILED')); }
  });
}
