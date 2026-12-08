# Deviations from the spec

1. Name/location: `packages/pool-prover` (spec: `@ghostpay/shielded-pool-prover`).
2. The default engine passes wasm and zkey to snarkjs as in-memory buffers (`{ type: 'mem' }`) after the hash check, so the bytes that
   were hashed are the bytes that are used.
3. The Worker entry (`src/worker.ts`) is thin glue excluded from unit coverage; its handler, browser loader and host lifecycle are tested.
4. Real commitment and withdrawal proving in headless Chromium/Firefox/WebKit workers is verified separately from unit tests; browser proving remains dormant/disabled in production `apps/web` routes and Pages bundles.
5. `snarkjs` has no type declarations; `src/snarkjs.d.ts` declares only the two functions used.
6. The browser entry fetches only same-origin HTTPS/loopback HTTP artifacts and resolves relative paths against its own URL. Node callers retain the existing filesystem loader.
7. The worker client defaults to a two-minute deadline (`120_000` ms) and terminates its dedicated worker on all terminal paths. Cancellation does not erase caller-owned witness inputs or prove physical memory erasure.
