# Offline browser SDK artifact qualification (Q-ART-3)

This isolated fixture builds a representative graph of the locked Zama browser SDK exports used by GhostPay's
candidate CT-1 adapter. It does **not** open an SDK session, instantiate a provider, execute a worker, import the SDK
into an application, or change network key pins or settlement gates. `runtimeExecuted` and `liveSdkQualified` are
always false. A successful run qualifies only the static artifact checks described here.

## Run

Use the repository's existing lockfile-matching dependencies. Missing optional SDK dependencies are an error,
not a skip or qualified result. Build the package first so the verifier consumes the current
`ZAMA_SDK_PROVENANCE` constants from `dist/backends/zama-artifacts.js`:

```sh
npm run build --workspace @ghostpay/confidential-amounts
node --test packages/confidential-amounts/qualification/browser-artifacts/verify.test.mjs
NODE_OPTIONS=--max-old-space-size=512 node packages/confidential-amounts/qualification/browser-artifacts/run.mjs
```

The runner creates a new temporary directory. An optional first argument specifies a **new** output directory;
an existing directory is refused. Output includes the generated SDK files in `dist/`, a small `report.json`, and
the detailed per-chunk source inventory in `build-provenance.json`. Generated binaries and bundles are not source
files and must not be committed. No download or SDK installation is performed by the fixture.

## What is checked

- Installed SDK/engine versions match GhostPay's existing provenance constants and the lockfile. Vite and Rolldown
  versions and lock integrities are recorded too.
- Vite's actual main and worker outputs are captured with their import graphs, byte lengths, hashes, and source
  module inventories. The published SDK worker and its transformed output have separate provenance hashes.
- The locked SDK emits gzip/base64 WASM inside JavaScript rather than standalone `.wasm` files. The verifier decodes
  the actual emitted string literals without executing code. It requires pinned TFHE WASM and its embedded thread
  worker in **both** the main graph and the offload worker graph, and pinned TKMS WASM in the main graph.
- TFHE and TKMS sizes/hashes come from the existing `ZAMA_SDK_PROVENANCE`. Other bundled versions and TFHE thread
  worker hashes are checked against the locked engine's version loaders and source bytes, and reported separately.
  Additional bundled versions are inventory, not evidence that GhostPay selected or executed them.
- Missing, modified, truncated, or unknown required artifacts fail. Bounded file sizes, decompression output,
  cumulative decoded bytes and literal counts limit inspection work. Output paths and symlink files are refused
  where they would leave the intended artifact boundary.
- Every actual build runs eight negative checks: missing, tampered and truncated main-TKMS/worker files, plus removal
  of each required WASM payload even after recomputing that file's inventory hash. Original output is restored and
  verified again. The separate Node regression suite covers graph separation, substitutions, malformed gzip,
  decompression limits, canonical encoding, path boundaries and worker references with synthetic local fixtures.

## What this does not establish

Static inspection proves that the required bytes are present in the specified build graphs and match their pins.
It does not prove runtime version selection, lazy initialization, worker/thread execution, cancellation latency,
provider egress, relayer/KMS behavior, or correct live settlement. The representative entry is not the actual app
build or the complete `loadZamaSdk('web')` entry; it includes SDK main/viem/web exports without a chain, wallet, key,
or relayer configuration. SDK/browser compatibility warnings remain in the report.

The local output inventory is not a signature, authenticated release manifest, or independent security audit.
Trusted source/lockfile review and later exact-application artifact and live-SDK qualification remain required.
Network public-key/CRS pins remain null. New GP-FP proposals stay future-only.
