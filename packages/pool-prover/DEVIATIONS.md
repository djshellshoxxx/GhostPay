# Deviations from the spec

1. Name/location: `packages/pool-prover` (spec: `@ghostpay/shielded-pool-prover`).
2. The default engine passes wasm and zkey to snarkjs as in-memory buffers (`{ type: 'mem' }`) after the hash check, so the bytes that
   were hashed are the bytes that are used.
3. The Worker entry (`src/worker.ts`) is thin glue excluded from unit coverage; its handler, browser loader and host lifecycle are tested. A separate browser smoke bundles the real entry; see the handoff for actual execution evidence.
4. Successful browser circuit proving and proving time remain unqualified. The browser smoke uses deliberately invalid synthetic artifact bytes to exercise transport and refusal; it is not a proving benchmark. Node timing is recorded in the audit doc if the e2e ran.
5. `snarkjs` has no type declarations; `src/snarkjs.d.ts` declares only the two functions used.
6. The browser entry fetches only same-origin HTTPS/loopback HTTP artifacts and resolves relative paths against its own URL. Node callers retain the existing filesystem loader. The shared module still contains a dynamic Node filesystem import; successful Vite bundling does not mean that import has been removed from the module graph.
7. The client defaults to a two-minute deadline and terminates its dedicated worker on all terminal paths. Callers can choose a longer bounded deadline. Cancellation does not erase caller-owned witness inputs or prove physical memory erasure.
