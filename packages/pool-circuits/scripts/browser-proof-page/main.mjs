import { createProverWorker, proveInWorker } from '@ghostpay/pool-prover';
// Test fixture only. The runner passes synthetic inputs; do not log witness or proof material.
window.qualifyProof = request => proveInWorker(request, { timeoutMs: 180_000 });

let cancellation;
window.startCancellationProof = request => {
  if (cancellation) throw new Error('Cancellation case already started');
  const controller = new AbortController();
  const state = { controller, outcome: 'pending', replies: 0, abortAt: null, settledMs: null };
  cancellation = state;
  const settle = outcome => {
    state.outcome = outcome;
    if (state.abortAt !== null) state.settledMs = performance.now() - state.abortAt;
  };
  void proveInWorker(request, {
    signal: controller.signal, timeoutMs: 180_000,
    workerFactory: () => {
      const worker = createProverWorker();
      // Observe raw replies without replacing the real client's message handlers.
      worker.addEventListener('message', () => { state.replies++; });
      return worker;
    }
  }).then(() => settle('resolved'), error => settle(error?.code === 'ABORTED' ? 'ABORTED' : 'unexpected-error'));
};
window.abortCancellationProof = () => {
  if (!cancellation || cancellation.outcome !== 'pending' || cancellation.replies !== 0 || cancellation.abortAt !== null) {
    throw new Error('Proof is not pending at cancellation');
  }
  cancellation.abortAt = performance.now();
  cancellation.controller.abort();
};
window.cancellationSnapshot = () => {
  if (!cancellation) throw new Error('Cancellation case not started');
  const { outcome, replies, settledMs } = cancellation;
  return { outcome, replies, settledMs };
};
