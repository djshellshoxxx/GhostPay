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

/**
 * Generate a proof in a dedicated browser worker. All terminal paths terminate it.
 * Cancellation stops the worker, including ongoing artifact loading and proving;
 * it does not send witness material or arbitrary error text back to the caller.
 * Caller-owned inputs are not erased. Worker termination is not a memory-erasure guarantee.
 */
export async function proveInWorker(req: ProveRequest, opts: WorkerProverOptions = {}): Promise<ProveResult> {
  const signal = opts.signal;
  if (signal?.aborted === true) throw failure('ABORTED');
  validateProveRequest(req);
  const timeoutMs = opts.timeoutMs ?? DEFAULT_PROVER_TIMEOUT_MS;
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs <= 0 || timeoutMs > 2_147_483_647) throw failure('BAD_REQUEST');

  // Snapshot acceptance criteria before user-supplied factory code or asynchronous work.
  const kind = req.kind;
  const expectedSignals = req.expectedSignals === undefined ? undefined : [...req.expectedSignals];
  const id = nextId = (nextId + 1) % 0xffff_ffff;
  let worker: ProverWorker;
  try { worker = (opts.workerFactory ?? createProverWorker)(); }
  catch { throw failure('WORKER_UNAVAILABLE'); }

  return new Promise<ProveResult>((resolve, reject) => {
    let closed = false;
    const timer = setTimeout(() => { finish(failure('TIMEOUT')); }, timeoutMs);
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
    try { worker.postMessage({ id, req }); }
    catch { finish(failure('WORKER_FAILED')); }
  });
}
