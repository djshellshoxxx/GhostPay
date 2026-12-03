# Deviations from the spec

1. Name/location: `packages/pool-prover` (spec: `@ghostpay/shielded-pool-prover`).
2. The default engine passes wasm and zkey to snarkjs as in-memory buffers (`{ type: 'mem' }`) after the hash check, so the bytes that
   were hashed are the bytes that are used.
3. The Worker entry (`src/worker.ts`) is thin glue excluded from unit coverage; its handler, browser loader and host lifecycle are tested. A separate browser smoke bundles the real entry; see the handoff for actual execution evidence.
4. Real commitment/withdrawal proofs and direct browser signing have passed on Chromium, Firefox and WebKit in the local-only [#805 qualification run](https://github.com/djshellshoxxx/GhostPay/actions/runs/46614449286) at `9fa8fbbe89b0108a2d26092ac24450e70c75bef9`. This does not qualify production artifacts, supported-device proving time or memory, or application activation. The ordinary browser smoke still uses invalid synthetic artifacts and is not a proving benchmark. See the [source completion handoff](../../docs/handoffs/SHIELDED_SOURCE_COMPLETION_20261201.md) for the separate source-candidate gates.
5. `snarkjs` has no type declarations; `src/snarkjs.d.ts` declares only the two functions used.
6. The browser entry fetches only same-origin HTTPS/loopback HTTP artifacts and resolves relative paths against its own URL. Node callers retain the existing filesystem loader. The shared module still contains a dynamic Node filesystem import; successful Vite bundling does not mean that import has been removed from the module graph.
7. The client defaults to a two-minute deadline and terminates its dedicated worker on all terminal paths. Callers can choose a longer bounded deadline. Cancellation does not erase caller-owned witness inputs or prove physical memory erasure.
8. Transport-shape checks (`readProveResult`) require public signals below the BN254 scalar field and proof coordinates below the base field, so an unreduced worker or engine reply is refused even when the caller supplies no `expectedSignals`. This is still not cryptographic verification.
