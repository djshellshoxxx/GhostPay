import { proveInWorker } from '@ghostpay/pool-prover';
// Test fixture only. The runner passes synthetic inputs; do not log witness or proof material.
window.qualifyProof = request => proveInWorker(request, { timeoutMs: 180_000 });
