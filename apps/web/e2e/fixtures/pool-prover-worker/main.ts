import { proveInWorker, ProverError, type ProveRequest } from '@ghostpay/pool-prover';

export interface SmokeResult {
  readonly ok: boolean;
  readonly code: string;
  readonly message: string;
}

export interface PoolProverSmoke {
  ticks: number;
  clicks: number;
  result: SmokeResult | null;
  start(request: ProveRequest): void;
  cancel(): void;
}

declare global {
  interface Window {
    __poolProverSmoke: PoolProverSmoke;
  }
}

// Test-only entry: Vite emits this fixture into a temporary directory, never the application artifact.
let controller: AbortController | undefined;
const state: PoolProverSmoke = {
  ticks: 0,
  clicks: 0,
  result: null,
  start(request) {
    controller = new AbortController();
    state.result = null;
    // Deliberately use the real package's default factory and engine, with no injected Worker or prover.
    void proveInWorker(request, { signal: controller.signal, timeoutMs: 15_000 }).then(
      () => { state.result = { ok: true, code: '', message: '' }; },
      (error: unknown) => {
        state.result = {
          ok: false,
          code: error instanceof ProverError ? error.code : 'UNEXPECTED_ERROR',
          message: error instanceof Error ? error.message : 'unexpected non-error rejection',
        };
      },
    );
  },
  cancel() { controller?.abort(); },
};
window.__poolProverSmoke = state;
setInterval(() => { state.ticks++; }, 10);
document.getElementById('responsive')?.addEventListener('click', () => { state.clicks++; });
