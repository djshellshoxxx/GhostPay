# @ghostpay/pool-prover

> **Owner scope 2026-12-15:** Custom P14 shielded-pool circuits, settlement protocol and contracts are frozen. Existing code, tests and evidence are preserved; no new development, no activation, and no new cryptographic protocol without explicit owner approval. See the [owner scope](../../docs/ai/OWNER_SCOPE_20261215_PPV2_HOLD.md) and the [reconciliation](../../docs/ai/SCOPE_RECONCILIATION_20261216.md). Content below is preserved as history and may predate this decision.

Local Groth16 prover wrapper (snarkjs 0.7.6) for the GhostPay testnet pool. **GPL-3.0 isolated package**: snarkjs is
GPL-3.0; the repo is `UNLICENSED`. That is an OWNER DECISION and is not resolved here. Keep this package out of any bundle that
is not the pool option chunk.

- `prove({ kind: 'withdraw' | 'commitment', chainId, inputs, artifacts, expectedSignals? })`: witness stays in process; errors never contain inputs.
- `verify(kind, vkey, proof, publicSignals)`: false on any problem (fail closed); used by the relayer as a cheap pre-check.
- `loadArtifacts`: loads wasm and zkey (https, loopback http, `file:`, absolute path; HTTP redirects are refused), requires the loader to return a `Uint8Array`, checks SHA-256 against the supplied hashes and requires a ceremony label `INSECURE-LOCAL` or `TESTNET-CEREMONY` (SP-CIR-7). No hash, no proof.
- `proveInWorker(request, { signal?, timeoutMs?, workerFactory? })`: dedicated browser Worker with cancellation, a deadline, checked replies and cleanup on every terminal path.
- `createBrowserArtifactLoader(baseUrl, fetchFn?)`: same-origin HTTPS or loopback HTTP artifact reads, without cookies, referrers or redirects. Relative URLs resolve against `baseUrl`.
- `handleWorkerRequest` + `src/worker.ts`: browser Worker protocol (`{ id, req }` in, `{ id, ok, result | code }` out). The browser entry uses the browser loader; direct Node callers retain filesystem loading through `prove`.
- `readProveResult`: checks and copies proof/public-signal shapes and optional expected signals; this is not cryptographic proof verification.
- `terminateProver()`: stops ffjavascript threads so a Node process can exit.
- Chain guard: `WRONG_CHAIN` for anything but 31337 / 11155111 / 84532.

Circuit contract: `packages/pool-circuits/INTERFACE.md` (9 withdraw signals, 4 ragequit signals).

## Browser integration

Build the package before consuming it. The default factory uses the emitted `dist/worker.js`; bundlers must emit an ES module worker. For Vite, set `worker: { format: 'es' }` in the consuming build. The explicit worker entry is also exported as `@ghostpay/pool-prover/worker` for a caller-supplied dedicated-worker factory. No worker is started by importing the package.

```ts
import { proveInWorker, type ProveRequest } from '@ghostpay/pool-prover';

async function prepareProof(request: ProveRequest, signal: AbortSignal) {
  return proveInWorker(request, { signal, timeoutMs: 120_000 });
}
```

The caller owns its `AbortController` and should abort when the operation is cancelled or its vault/session is locked. Each call owns a fresh worker; success, rejection, cancellation and timeout terminate it, remove handlers/listeners and clear the deadline. The browser entry runs the pinned engine in single-thread mode inside this worker, avoiding nested prover workers. The default deadline is 120 seconds, with a caller-selected positive integer up to `2^31 - 1` milliseconds. A custom factory must return a new dedicated worker, not a shared worker.

The request must carry the existing testnet chain ID, circuit kind, reviewed witness inputs, SHA-256 artifact hashes and ceremony label. Supply `expectedSignals` whenever the caller has the expected public values; the client snapshots them before dispatch and checks exact equality when the reply arrives. This result-shape check does not replace `verify` or the on-chain verifier.

Serve the wasm and zkey from the **same origin as the worker**. A root-relative URL such as `/GhostPay/circuits/withdraw.wasm` works; a relative URL such as `../circuits/withdraw.wasm` resolves relative to the worker's emitted URL, not the page. Other origins, remote plain HTTP, filesystem/data URLs, URL credentials, fragments and redirects are rejected. Artifact requests omit credentials and referrers and request no-store caching. Hosting still observes artifact requests; this does not provide network anonymity. The ordinary Node loader now refuses every HTTP redirect and, on Windows only, reads drive-letter paths (`C:\...`, `C:/...`) as files while refusing UNC paths (`//host`, `\\host`) and `file:` URLs that name a host; see DEVIATIONS 9.

Failures use `ProverError.code`. In addition to the existing prover codes, the client uses `ABORTED`, `TIMEOUT`, `WORKER_UNAVAILABLE` and `WORKER_FAILED`. Arbitrary Worker error text, abort reasons and unexpected result properties are not returned. The caller retains ownership of its input objects: this API does not erase them, and terminating a Worker is not a guarantee of physical memory erasure.

## Reuse and qualification boundary

This continues the existing pinned `snarkjs@0.7.6` Groth16 engine and artifact verification. Worker ownership/cleanup follows GhostPay's existing `apps/web/src/features/btc/scanWorkerClient.ts` pattern without importing its Bitcoin functionality. No dependency, circuit, cryptographic primitive or contract was added. Existing third-party attribution and GPL distribution decisions remain in `THIRD_PARTY.md` and the pool package documentation.

Unit tests cover the worker lifecycle, reply validation and browser loader. The isolated `packages/pool-circuits/e2e/pool-prover-worker.spec.ts` (run with `npm run test:browser-e2e -w @ghostpay/pool-circuits`, not part of the app build) bundles the real entry and tests browser transport, pending-fetch cancellation and refusal of synthetic invalid artifacts. That smoke alone does **not** establish successful circuit proving, usable proving times, recovery, shielded transfers or deployment readiness.

The separate [#805 qualification run](https://github.com/djshellshoxxx/GhostPay/actions/runs/46614449286), at exact carrier head `9fa8fbbe89b0108a2d26092ac24450e70c75bef9`, passed real commitment and withdrawal proofs, independent verification and negative controls, cancellation/worker closure, fresh-context encrypted recovery, and direct browser signing against existing local Anvil contracts on Chromium, Firefox and WebKit. Each browser matrix job passed the 82-case Node circuit suite and separately ran the real-browser proof, signing and recovery harness. Chromium additionally ran the existing six-case Node local-chain harness with zero skips. These are synthetic local-chain results. Since 2026-12-03 the same harness (`packages/pool-circuits/scripts/`, with #803 fixture provenance and #804 independent verification and negative control) and the `pool-browser-qualification` workflow are carried by the source candidate #816. The workflow runs on pull requests and pushes to `main` that touch the pool packages, weekly, and on manual dispatch. The workflow uses insecure local artifacts and local Anvil only.

The feature remains outside the released application. Exact source-candidate CI and integration, production artifacts/ceremony and distribution-license decisions, supported-device resource measurements, and application activation remain separate gates. See the [source completion handoff](https://github.com/djshellshoxxx/GhostPay/blob/53682bf34a0da7c3caaba217d8bd701659b9ddf0/docs/handoffs/SHIELDED_SOURCE_COMPLETION_20261201.md) for reviewed source identities and current evidence; the November 28 handoff is retained as a historical record.
