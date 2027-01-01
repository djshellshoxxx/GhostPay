# RAILGUN SDK browser measurement (GP-RAILGUN-01, Worker 5)

Bundles the pinned upstream SDK from `../node_modules` (wallet 11.3.5, engine 9.9.1, snarkjs 0.7.6) for the browser
with esbuild, serves it on loopback, deploys the unmodified upstream contracts on a local anvil (chain 31337) with
`../src/contracts.mjs`, and drives headless Chromium through the pre-installed Playwright. Synthetic keys and test
tokens only. No public-chain writes. Proof files come from a local mirror of the upstream IPFS paths; every other
outbound request is refused and recorded.

Status since 2026-12-30: this fixture is a measurement, not a product path. `tools/railgun-runtime` supersedes it for
everything that the app uses: the SDK in its own worker under a strict policy, the encrypted store, the shield, scan,
transfer and withdrawal with real proofs, and the failure cases. It stays because it alone measures:

- proving on the main thread and with the worker pool of the prover, next to a single worker, with the time that the page
  is blocked;
- the same flow with an emulated slow CPU (`throttle4`, `throttle6`);
- the SDK under the production policy of the web app, which refuses WebAssembly, and in a browser without WebAssembly;
- memory and CPU time of the browser processes, and the runtime detection of the settlement provider.

`evidence/browser-perf.json` is from the date in the file. It was not made again on a later commit. Its times say nothing
about the runtime, which proves in one thread.

```sh
npm install --ignore-scripts      # esbuild 0.28.2 and level-js 6.1.0, exact pins, this folder only
node src/build.mjs                # dist/ + dist/build-report.json (sizes raw/gzip/brotli, inputs, shims)
STEP_TIMEOUT_MS=90000 node src/measure.mjs   # writes evidence/browser-perf.json
node src/measure.mjs --skip-build --only baseline,csp,nowasm --out .cache/x.json
```

Needs: anvil on PATH, `../node_modules` installed (the harness lockfile), Playwright resolvable through `NODE_PATH`
or `PLAYWRIGHT_MODULE`, and the mirror in `.cache/mirror/<IPFS hash>/` filled by hand from
`https://ipfs-lb.com/ipfs/QmUsmnK4PFc7zDp2cmC4wBZxYLjNyRgWfs5GNcJJ2uLcpU/` (`circuits/01x02/{vkey.json,zkey.br}`,
`prover/snarkjs/01x02.wasm.br`). `measure.mjs` checks every file (brotli, SHA-256 against the wallet table, vkey
derived from the zkey) before use and stops on any mismatch.

What it measures, per scenario: bundle and artifact bytes, engine start, wallet creation, artifact fetch and store,
shield, scan, 01x02 transfer proof on the main thread (snarkjs default: ffjavascript Web Worker pool), on the main
thread with snarkjs `singleThread` (no worker receives the witness), and in a module worker (`src/prove-worker.mjs`), long tasks
and a 16 ms heartbeat during proving, JS heap (CDP `Performance.getMetrics`), Chromium process-tree RSS and CPU,
and the settlement-provider runtime detection result (`src/runtime-probe.mjs`).

Scenarios: `baseline`; `throttle4`/`throttle6` (CDP CPU throttling + mobile viewport: EMULATION ONLY, not a phone);
`csp` (the GhostPay production CSP, then with `'wasm-unsafe-eval'`, then also with `worker-src blob:`); `nowasm`
(`--js-flags=--noexpose_wasm`, which has no effect in Chromium 158, and `--js-flags=--jitless`, which removes
WebAssembly).

NOT TESTED: Firefox, WebKit/Safari, Tor Browser, physical mobile devices, headed Chromium.

Browser-specific choices, all from upstream documentation or upstream package metadata:
- Storage: `level-js` (RAILGUN docs, "Database" for browser). It is deprecated upstream in favour of `browser-level`,
  but the engine 9.9.1 database layer expects the abstract-leveldown 7 API that level-js 6 implements.
- `useNativeArtifacts = false` (RAILGUN docs, browser); artifacts stored in IndexedDB by the harness ArtifactStore.
- Node built-ins mapped to the browserify packages the SDK already depends on (crypto-browserify, stream-browserify,
  path-browserify, buffer, process); unused ones (fs, http, https, zlib, url, os) map to an empty module.
- poseidon-hash-wasm and curve25519-scalarmult-wasm use their own `--target web` ESM builds (package `module` field).
