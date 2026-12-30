// D1 build only. A dedicated worker takes its Content Security Policy from the response headers of its own script, so the
// local Privacy Pools build must allow WebAssembly there or it cannot prove. The page itself stays blocked: it also
// enforces the unchanged meta policy of index.html. The tracked public/_headers is never edited.
const STRICT = "script-src 'self';";
const WORKER_PROVING = "script-src 'self' 'wasm-unsafe-eval';";

export function allowWorkerWasm(headers) {
  if (headers.split(STRICT).length !== 2) throw new Error(`Expected exactly one "${STRICT}" policy in _headers.`);
  return headers.replace(STRICT, WORKER_PROVING);
}
