# Original #665 verifier self-test feasibility review

**Blocked before test execution by missing dependencies.** The unchanged 54-test source imports `viem` and `@noble/hashes/sha3.js`, both unavailable in the isolated source environment. It is not built-in-Node-only. One original test also uses a benign localhost fixture, so the complete suite falls outside root's narrower dependency-free, no-server discovery plan for this feasibility check. That plan is not an owner prohibition on loopback tests and does not create a user-approval requirement. No self-tests ran and no pass count is claimed.

Pinned candidate: `429dc6e4ae4a539c4be5c2c50b97f3e00e2df867`. [Original entry point](https://github.com/djshellshoxxx/GhostPay/blob/429dc6e4ae4a539c4be5c2c50b97f3e00e2df867/verification/independent-beta/harness/selftest.test.mjs), Git blob `25fe4d4920589ba05b961afe2b97b819a7d6f403`.

## Source/import review

Retrieved the entry point and its complete local import closure: eleven original `.mjs` files. All eleven bodies recompute to their Git blob identities. Static and literal dynamic local imports resolve within this preserved set; no imported file was modified. The entry point declares 54 tests and defaults `W5_PROPERTY_SCALE` to one, with an optional 20x maximum in the original source. No stress scaling or test execution occurred.

| Source | Git blob | Imported modules |
|---|---|---|
| [selftest.test.mjs](https://github.com/djshellshoxxx/GhostPay/blob/429dc6e4ae4a539c4be5c2c50b97f3e00e2df867/verification/independent-beta/harness/selftest.test.mjs) | `25fe4d4920589ba05b961afe2b97b819a7d6f403` | `node:assert/strict`, `node:test`, `./chain.mjs`, `./oracle.mjs`, `./prng.mjs`, `./rpc.mjs`, `./app.mjs`, `./router-model.mjs`, `viem`, `./seller-oracle.mjs`, `./serve.mjs`, `node:fs`, `node:os`, `node:path`, `./scenarios.mjs`, `./seller-scenarios.mjs` |
| [chain.mjs](https://github.com/djshellshoxxx/GhostPay/blob/429dc6e4ae4a539c4be5c2c50b97f3e00e2df867/verification/independent-beta/harness/chain.mjs) | `3ca34483c8f3501da83d6378131248f10c9fc459` |  |
| [oracle.mjs](https://github.com/djshellshoxxx/GhostPay/blob/429dc6e4ae4a539c4be5c2c50b97f3e00e2df867/verification/independent-beta/harness/oracle.mjs) | `d1ae972457c66432b267a6b66a763adb522a1d5d` | `./app.mjs` |
| [prng.mjs](https://github.com/djshellshoxxx/GhostPay/blob/429dc6e4ae4a539c4be5c2c50b97f3e00e2df867/verification/independent-beta/harness/prng.mjs) | `9fb6ebd93e499e9f65bcf3895c9f4b788855c46f` |  |
| [rpc.mjs](https://github.com/djshellshoxxx/GhostPay/blob/429dc6e4ae4a539c4be5c2c50b97f3e00e2df867/verification/independent-beta/harness/rpc.mjs) | `aa21595a5db2e54e1a5353ad13a158929f73af68` | `@noble/hashes/sha3.js`, `./chain.mjs`, `./router-model.mjs` |
| [app.mjs](https://github.com/djshellshoxxx/GhostPay/blob/429dc6e4ae4a539c4be5c2c50b97f3e00e2df867/verification/independent-beta/harness/app.mjs) | `592ba28467c89102c561f720a61091e93e22ee3e` | `./rpc.mjs` |
| [router-model.mjs](https://github.com/djshellshoxxx/GhostPay/blob/429dc6e4ae4a539c4be5c2c50b97f3e00e2df867/verification/independent-beta/harness/router-model.mjs) | `83bc3e79ddbf04190414a31207f09b39556200ce` | `viem`, `./rpc.mjs` |
| [seller-oracle.mjs](https://github.com/djshellshoxxx/GhostPay/blob/429dc6e4ae4a539c4be5c2c50b97f3e00e2df867/verification/independent-beta/harness/seller-oracle.mjs) | `f742f5daa9afe03274226e246e79f30c5cb8c669` |  |
| [serve.mjs](https://github.com/djshellshoxxx/GhostPay/blob/429dc6e4ae4a539c4be5c2c50b97f3e00e2df867/verification/independent-beta/harness/serve.mjs) | `0e75a4477a071927a729321b866990f00257afb1` | `node:http`, `node:fs/promises`, `node:path` |
| [scenarios.mjs](https://github.com/djshellshoxxx/GhostPay/blob/429dc6e4ae4a539c4be5c2c50b97f3e00e2df867/verification/independent-beta/harness/scenarios.mjs) | `93e9e1daf77c05671ea868439bbe5f77fac81bd7` | `./prng.mjs` |
| [seller-scenarios.mjs](https://github.com/djshellshoxxx/GhostPay/blob/429dc6e4ae4a539c4be5c2c50b97f3e00e2df867/verification/independent-beta/harness/seller-scenarios.mjs) | `e4d03c9ba484136d1f52d8d61f2fd85d9fb1f3b5` | `./prng.mjs` |

## Environment blocker and discovery scope

1. `selftest.test.mjs` imports `encodeFunctionData` from `viem`, and `router-model.mjs` also imports ABI/encoding/hash helpers from `viem`. `rpc.mjs` imports `keccak_256` from `@noble/hashes/sha3.js`. Node v24.22.3 module-resolution checks at the exact isolated entry point return `MODULE_NOT_FOUND` for both dependencies. They are not Node built-ins.

The unchanged test named `audit 19: serve answers 404 for a missing asset and never serves the build record` calls `serveDist(dir, { port: 0 })`, then performs three `fetch` calls to `127.0.0.1`. Its imported `serve.mjs` uses `node:http.createServer`. This is an ordinary benign loopback fixture. It falls outside root's narrower no-server discovery plan for this particular feasibility check; it is not an owner prohibition and does not itself require new user approval. Suppressing the case would change the original suite, so no filtered run was attempted.

The actual environment blocker is the absence of the two real dependencies. Root requested discovery of an unchanged built-in-only execution path and instructed this worker to report missing dependencies rather than substitute them. No emulation, package installation, test filtering, source patch, server start, browser execution, live RPC, real-funds action, remote edit or ownership change was performed. No further execution attempt is needed for this feasibility review.

## Commands and evidence

The intended original command was **not executed**:

```text
node --test verification/independent-beta/harness/selftest.test.mjs
```

The only execution was the bounded Node module-resolution check, using `createRequire(...).resolve(...)` without importing or running either dependency. It completed with exit zero because missing modules were recorded as structured results; that exit code does not denote a test pass.

Reproduce the resolution check from `source/` with:

```text
node ../resolve-dependencies.mjs
```

The actual captured command was `node --input-type=module -` with `resolve-dependencies.mjs` as standard input, a 15-second process timeout, and the isolated `source/` directory as cwd. The runtime source files were not executed. Exact command metadata is in `source-manifest.json`; `resolution.stdout.log`, `resolution.stderr.log`, and `module-resolution.json` retain its result.

The source manifest and `source-evidence.json` preserve all eleven paths, blobs, full bodies and source URLs. `result.json` records the suite as blocked before execution. A normal original-suite qualification run needs the real pinned dependency environment and includes the existing benign localhost case under the task's ordinary authorization. This report does not introduce a new owner-approval gate. The W5/#665 owner retains implementation and qualification ownership.
