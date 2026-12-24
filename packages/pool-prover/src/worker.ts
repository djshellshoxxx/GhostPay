import { createSnarkjsEngine, handleWorkerRequest, type WorkerRequest } from './prover.js';
import { createBrowserArtifactLoader } from './browserArtifacts.js';

/**
 * Browser Web Worker entry: receives `{ id, req }`, replies `{ id, ok, ... }`.
 * Excluded from coverage (thin glue); the logic is `handleWorkerRequest`.
 */
const scope = globalThis as unknown as {
  onmessage: ((e: { data: WorkerRequest }) => void) | null;
  location: { href: string };
  postMessage(m: unknown): void;
};
const loader = createBrowserArtifactLoader(scope.location.href);
// Keep parallelism at the dedicated-worker boundary; no blob/data worker CSP exception.
const engine = createSnarkjsEngine(true);
scope.onmessage = (e) => {
  void handleWorkerRequest(e.data, { loader, engine }).then((r) => {
    scope.postMessage(r);
  });
};
