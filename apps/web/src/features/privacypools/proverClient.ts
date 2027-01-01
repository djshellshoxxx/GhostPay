/** A {@link PrivacyPoolsCrypto} whose hashing stays on the page and whose proofs run in a one-job worker. */
import { ExternalPoolError, fail } from '@ghostpay/external-pools';
import type { PrivacyPoolsCrypto } from '@ghostpay/external-pools-privacypools';
import type { ArtifactProvider } from '@ghostpay/external-pools-privacypools/sdk-crypto';
import type { ProverJob, ProverOp, ProverReply } from './proverProtocol';

export interface ProverWorker {
  onmessage: ((e: { readonly data: ProverReply }) => void) | null;
  onerror: ((e: unknown) => void) | null;
  postMessage(job: ProverJob): void;
  terminate(): void;
}

// A DOM Worker's handler types are wider than the two members used here.
export const spawnProver = (): ProverWorker => new Worker(new URL('./prover.worker.ts', import.meta.url), { type: 'module' }) as unknown as ProverWorker;

/** Single-threaded proving of the larger circuit takes seconds; this only stops a hung worker. */
const PROVE_TIMEOUT_MS = 5 * 60_000;

export function webCrypto(
  base: PrivacyPoolsCrypto,
  artifacts: ArtifactProvider,
  spawn: () => ProverWorker = spawnProver,
  timeoutMs = PROVE_TIMEOUT_MS,
  getSignal?: () => AbortSignal,
): PrivacyPoolsCrypto {
  const run = async <T>(op: ProverOp, input: unknown): Promise<T> => {
    const signal = getSignal?.();
    const assertOpen = (): void => {
      if (signal?.aborted === true) fail('VAULT_LOCKED', 'pool vault locked while proving');
    };
    assertOpen();
    const circuit = op.endsWith('Ragequit') ? 'commitment' : 'withdraw';
    const loadFiles = Promise.all(
      (['wasm', 'zkey', 'vkey'] as const).map(async (kind) => [`${circuit}.${kind}`, await artifacts(circuit, kind)] as const),
    );
    const entries = signal === undefined
      ? await loadFiles
      : await new Promise<readonly (readonly [string, Uint8Array])[]>((resolve, reject) => {
          const onAbort = (): void => { reject(new ExternalPoolError('VAULT_LOCKED', 'pool vault locked while proving')); };
          if (signal.aborted) { onAbort(); return; }
          signal.addEventListener('abort', onAbort, { once: true });
          loadFiles.then(
            (value) => { signal.removeEventListener('abort', onAbort); resolve(value); },
            (error: unknown) => { signal.removeEventListener('abort', onAbort); reject(error instanceof Error ? error : new Error('artifact load failed')); },
          );
        });
    const files = Object.fromEntries(entries);
    assertOpen();
    const worker = spawn();
    let timer: ReturnType<typeof setTimeout> | undefined;
    let onAbort: (() => void) | undefined;
    try {
      const reply = await new Promise<ProverReply>((resolve) => {
        timer = setTimeout(() => { resolve({ ok: false }); }, timeoutMs);
        onAbort = () => { resolve({ ok: false }); };
        signal?.addEventListener('abort', onAbort, { once: true });
        worker.onmessage = (e) => { resolve(e.data); };
        worker.onerror = () => { resolve({ ok: false }); };
        if (signal?.aborted === true) { resolve({ ok: false }); return; }
        worker.postMessage({ op, input, artifacts: files });
      });
      assertOpen();
      if (!reply.ok) return fail('PROOF_INVALID', 'proof generation or verification failed in the worker');
      return reply.value as T;
    } finally {
      if (onAbort !== undefined) signal?.removeEventListener('abort', onAbort);
      clearTimeout(timer);
      worker.terminate();
    }
  };
  return {
    ...base,
    proveWithdrawal: (i) => run('proveWithdrawal', i),
    verifyWithdrawal: (p) => run('verifyWithdrawal', p),
    proveRagequit: (i) => run('proveRagequit', i),
    verifyRagequit: (p) => run('verifyRagequit', p),
  };
}
