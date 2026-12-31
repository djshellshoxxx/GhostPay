/** A {@link PrivacyPoolsCrypto} whose hashing stays on the page and whose proofs run in a one-job worker. */
import { fail } from '@ghostpay/external-pools';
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
): PrivacyPoolsCrypto {
  const run = async <T>(op: ProverOp, input: unknown): Promise<T> => {
    const circuit = op.endsWith('Ragequit') ? 'commitment' : 'withdraw';
    const files = Object.fromEntries(await Promise.all(
      (['wasm', 'zkey', 'vkey'] as const).map(async (kind) => [`${circuit}.${kind}`, await artifacts(circuit, kind)] as const),
    ));
    const worker = spawn();
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const reply = await new Promise<ProverReply>((resolve) => {
        timer = setTimeout(() => { resolve({ ok: false }); }, timeoutMs);
        worker.onmessage = (e) => { resolve(e.data); };
        worker.onerror = () => { resolve({ ok: false }); };
        worker.postMessage({ op, input, artifacts: files });
      });
      if (!reply.ok) return fail('PROOF_INVALID', 'proof generation or verification failed in the worker');
      return reply.value as T;
    } finally {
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
