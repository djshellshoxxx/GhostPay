# RAILGUN SDK qualification harness (local anvil 31337)

This harness checks one question: can the authentic, version-pinned upstream RAILGUN SDK complete a full synthetic
private settlement? The test path is shield, scan, private transfer with change, on-chain verification, rescan, then
unshield to a fresh EOA. The proofs are real Groth16/BN254 proofs, and unmodified upstream RAILGUN contracts verify
them on a local anvil chain.

Scope limits:

- Local chain 31337 only. Synthetic token, random synthetic keys. Nothing is broadcast to a public chain.
- The optional `--sepolia-vkey-check` sends one read-only `eth_call` to a public Sepolia RPC.
- This is an isolated npm project with its own lockfile. It is **not** a workspace, is **not** shipped, and adds
  nothing to `packages/*`. RAILGUN stays disabled by default in the product.
- No claim of anonymity or untraceability is made or tested.

## Pinned versions

| What | Version / source |
|---|---|
| @railgun-community/wallet / engine / shared-models | 11.3.5 / 9.9.1 / 8.2.3 (exact) |
| snarkjs | 0.7.6 (wallet devDeps `^0.7.1`, engine `^0.7.0`) |
| circomlibjs | 0.1.7 (upstream contract yarn.lock, used for real Poseidon bytecode, as upstream `tasks/overrides.ts` does) |
| ethers / memdown | 6.14.3 / 6.1.1 |
| RAILGUN contracts | https://github.com/Railgun-Privacy/contract @ `36bcf5ed7cf94bfafb6e1a303e1832c769c16780` (clean checkout, verified each run) |
| Compiler | solc 0.8.17, optimizer 200 runs (upstream hardhat.config.ts), OpenZeppelin 4.9.6 |
| Circuits | wallet IPFS root `QmUsmnK4PFc7zDp2cmC4wBZxYLjNyRgWfs5GNcJJ2uLcpU`, SHA-256 checked against the wallet's `artifact-v2-hashes.json` |

## Prerequisites

- Node >= 22 (tested on v22.23.5).
- `anvil` and `forge` 1.8.5 on `PATH` (or set `ANVIL_BIN` and `FORGE_BIN` to the executables). When a variable is
  set but does not name an executable file, the harness refuses; it never falls back to another binary.
- Repo integration fixtures at `<repo>/.integration-fixtures` (override with `RG_FIXTURES`), made by
  `scripts/integration/prepare-external-fixtures.mjs`. They provide the upstream contract checkout, OZ 4.9.6 and `TestToken`.
- solc 0.8.17. forge installs it through svm on first build.
- Network: the first run downloads about 10.1 MB of circuit artifacts from `ipfs-lb.com`. Behind an HTTPS proxy, set
  `NODE_USE_ENV_PROXY=1` (the npm scripts do this). Later runs use `.cache/artifacts`.

## Commands

```sh
cd tools/railgun-qualification
npm ci --ignore-scripts --no-audit --no-fund        # exact lockfile install; .npmrc also sets ignore-scripts / workspaces=false
npm test                                            # offline tests; the E2E test is SKIPPED (a skip is not a pass)
npm run test:e2e                                    # REQUIRE_ANVIL=1: runs the full E2E as a node:test
npm run e2e                                         # single entrypoint -> evidence/local-e2e.json
npm run e2e:clean                                   # wipe .cache/{artifacts,rg-build}, + read-only Sepolia vkey check
node src/licence-report.mjs                         # -> evidence/licences.json
```

The single entrypoint in full:

```sh
NODE_USE_ENV_PROXY=1 node --disable-warning=UNDICI-EHPA src/e2e.mjs --out evidence/local-e2e.json \
  [--clean-cache] [--sepolia-vkey-check] [--label NAME] [--debug]
```

Exit code 0 only when every check passes (`result: "PASS"`). The evidence JSON holds no mnemonics or private keys.
Wallet addresses in it are truncated.

## What one run does

1. Proves that the upstream checkout is the pinned commit and clean, and hashes the key sources.
2. `forge build` of `RailgunSmartWallet`, `Proxy` and `ProxyAdmin` with the upstream compiler settings.
3. Starts anvil (`--chain-id 31337`, default EIP-170 limit) and deploys in upstream order from dev account 0:
   PoseidonT3/T4 (circomlibjs bytecode, known-answer tested), ProxyAdmin, the proxy at nonce 10
   (= shared-models Hardhat `proxyContract`), the implementation, then upgrade, unpause, and
   `initializeRailgunLogic(treasury, 25, 25, 25, owner)`.
4. Fetches artifacts through the wallet SDK, checks the zkey/wasm SHA-256, checks that `vkey.json` equals the key
   exported from the zkey, then sets it on-chain with upstream `formatVKey` and the upstream `artifactsIPFSHash`.
5. Starts the engine (MemDown, Hardhat network), creates payer and payee wallets, shields 1,000,000, scans, and checks
   that the balance equals value minus the 25 bps fee.
6. Transfers 250,000 with change (01x02 proof), runs negatives a1-a6, d1-d3 and e1, submits, then runs replays b1-b3.
7. Unshields 100,000 from the payee to a fresh EOA (submitted by a third EOA) after negatives u1-u3. Shows that a
   proof against an older root is still accepted (stale-root behaviour, by design).
8. Runs a multi-input transfer (02x02 proof) and checks conservation: private balances equal the pool's ERC-20
   balance, and nothing is created.

Every negative is checked three ways: `eth_call` reverts, a mined transaction with a 3,000,000 gas limit has
status 0, and the state snapshot (merkle root, next leaf index, pool balance, nullifier flags) is unchanged.
Negatives the node rejects (d3, b1) also check the nonce. Each `attempt` negative names its expected revert reason
(a1 expects `Snark: Invalid negation`: the flipped point is not on the curve). d2 (a second, empty RAILGUN instance)
shows state separation, not proof binding: its own Merkle root check refuses first (W6-CRYPTO-07).

## Measured results (2026-12-16, 4 vCPU Xeon @ 2.30 GHz, 16 GB)

| | run1 clean cache + Sepolia vkey check | run2 warm cache |
|---|---|---|
| Evidence | `evidence/local-e2e-run1-clean-cache.json` | `evidence/local-e2e-run2-warm-cache.json` |
| Result | PASS 56/56 checks | PASS 55/55 checks (no Sepolia check) |
| Wall time (shell `time`) | 18.2 s | 11.1 s |
| `metrics.totalMs` / CPU | 17,440 ms / 12,494 ms | 10,353 ms / 11,480 ms |
| forge build | 4,064 ms | 58 ms (cached) |
| deploy | 1,057 ms | 1,058 ms |
| engine init (start + loadProvider) | 97 ms | 106 ms |
| artifact fetch 01x02 / 02x02 | 1,534 / 1,283 ms | 6 / 3 ms (hash re-check only) |
| artifact bytes downloaded | 10,082,188 | 0 |
| proof 01x02 transfer | 1,060 ms (CPU 2,994 ms) | 1,171 ms (CPU 3,114 ms) |
| proof 01x02 unshield | 990 ms (CPU 2,808 ms) | 888 ms (CPU 2,466 ms) |
| proof 02x02 transfer | 1,107 ms (CPU 3,164 ms) | 1,178 ms (CPU 3,360 ms) |
| scans (4) | 38-86 ms | 65-87 ms |
| peak RSS (sampled / maxRSS) | 535,232,512 B / 522,688 KiB | 503,291,904 B / 491,496 KiB |

Gas used: transfer 01x02 about 1,079,200, unshield 01x02 about 1,134,950, transfer 02x02 about 1,111,000, shield about 852,700.
Artifact sizes on disk: 01x02 zkey 6,121,318 B, wasm 3,007,613 B, vkey 3,255 B. 02x02 zkey 8,461,426 B,
wasm 3,936,627 B, vkey 3,421 B. Compressed downloads: 01x02 4,429,517 B, 02x02 5,652,671 B.

### Latest runs (2026-12-31, 4 vCPU Xeon @ 2.10 GHz, 16 GB, warm cache)

All three ran on commit `ba52f807b7a3214f0cebc1ee4ed2b6458b3d56ad` with no changed source files.

| | `npm run e2e` | `test/port.e2e.test.mjs` | `test/recovery.e2e.test.mjs` |
|---|---|---|---|
| Evidence | `evidence/local-e2e.json` | `evidence/port-e2e.json` | `evidence/recovery-e2e.json` |
| Result | PASS 55/55 checks | PASS 80/80 checks, 1 accepted residual (W1c D1) | PASS 60/60 checks |
| Time of the run | 10.9 s | 24.9 s | 14.8 s |
| Proofs | 01x02 1,205 and 1,027 ms, 02x02 1,251 ms | 6 proofs, 1,032 to 1,263 ms | 3 proofs, 1,018 to 1,294 ms |

The two files of 2026-12-16 above were not made again. A run with a clean cache would delete `.cache`, which several
checkouts shared on that day.

## Files

- `src/engine.mjs`: reusable wrapper (`startLocalEngine`, `createWallets`, `shield`, `proveTransfer`/`transfer`,
  `proveUnshield`/`unshield`, `scan`, `balanceOf`, `shutdown`).
- `src/contracts.mjs`: upstream build, deploy and vkey procedure. `src/anvil.mjs`: anvil lifecycle.
  `src/artifacts.mjs`: artifact verification.
- `src/e2e.mjs`: the flow, negatives and evidence. `src/licence-report.mjs`: licence inventory.
- `test/offline.test.mjs`, `test/e2e.test.mjs`: node:test suites.
- `NOTICE.md`: licences (GPL-3.0 prover stack; upstream contracts are UNLICENSED). `DEVIATIONS.md`: every
  harness-only difference from upstream.
- `evidence/`: committed evidence. `.cache/` (gitignored) holds the build output, artifacts and scratch files.

## Adapter port qualification (real SDK behind `@ghostpay/settlement-railgun`)

These files connect the repo's RAILGUN adapter to the real SDK and test it end to end on local anvil 31337. The
adapter and `@ghostpay/settlement-provider` are imported from the repo's built `dist/` (run `npm run build:libs` at
the repo root first). Nothing here is shipped. Nothing in `packages/*` changes.

- `src/port.mjs`: the ports the adapter needs, backed by the real SDK. `createSdkEnginePort` (RailgunEnginePort),
  `createSnarkjsProofVerifier` (snarkjs `groth16.verify`), `createJsonRpcChainReader` (plain JSON-RPC to anvil) and
  `createSdkRestorePort` (wallet restore and rescan). Relayed submission is explicitly unsupported
  (`RELAYED_SUBMISSION`). The port refuses broadcaster fees and never falls back to self-submission.
- `src/port-engine.mjs`: an engine that can be stopped and restarted on an in-memory store, which is how the tests
  "wipe" local state. Wallet secrets stay inside a closure and are redacted from `JSON.stringify` and `inspect`.
- `src/port-faults.mjs`: a loopback JSON-RPC proxy that injects `eth_getLogs` failures (used for RPC-failure and
  interrupted-rescan cases).
- `src/port-testkit.mjs`, `src/port-e2e.mjs`, `src/port-recovery-e2e.mjs`, `src/port-testrunner.mjs`: setup and
  the two runners.
- `src/repo-state.mjs`: the `base` of every evidence file (see below).
- `test/port.unit.test.mjs` (offline, always runs), `test/port.e2e.test.mjs`, `test/recovery.e2e.test.mjs`.

Run:

```sh
npm test                                         # offline tests; anvil tests are SKIPPED (a skip is not a pass)
REQUIRE_ANVIL=1 node --test test/port.e2e.test.mjs
REQUIRE_ANVIL=1 node --test test/recovery.e2e.test.mjs
```

Each anvil test starts its own anvil on a random loopback port and stops it at the end. Evidence goes to
`evidence/port-e2e.json` and `evidence/recovery-e2e.json`. Each file keeps a `runs` history. A known adapter defect
is a `todo` test that fails while the defect is reproduced; once it is fixed, the defect becomes a normal check (R1:
W1c D2 and D3 are now checks `7b.*` and `5b.*`). An accepted residual (R1: W1c D1, engine-asserted POI, which 31337
cannot exercise) is a `todo` test that always fails: documented, never counted as a pass. The runners follow the
FINAL settlement-railgun API: reviewed quotes, exclusive journal guard, bound receipts, branded backup confirmation,
the next inventory from `nextInventoryFrom`; see DEVIATIONS.md P1-P11.

`base` in an evidence file says what the run used: `commit` is the checked-out commit, `changedFiles` lists source files
that differed from it (an empty list is the normal case, evidence files are left out), and `adapterDistSha256` is one
digest over the built adapter files, because git does not track `dist/`. Both cover the two adapter packages and every
workspace that they need, also `packages/secret-box`. Files of 2026-12-16 have no `base`. Commit first, build, then run.
The evidence is committed after the run, so its own commit is always a later one.

What the checks of `port-e2e` that the review questioned compare now:

| Check | Compares |
|---|---|
| `b.spendGate.*Refused`, `e.spendGate.*Refused` | Five spends with a recovery state that must not pass: a replaced journal, a state older than the allowed scan lag, a scan that starts above the deployment block for a wallet without a first activity (REG-5), an inventory without an open intent, and an open intent. Each is refused with its own reason, before a proof and before a journal record. |
| `b.artifactDigests.*` (W6S-06, REG-INFO-1) | A load of the used circuit was recorded after the authorization began, and its zkey and wasm digests equal what the port told the adapter, the deployment pins and the cached files, which are read again when the check runs. `f.vi.*` changes a cached file and expects the refusal with the digest of the changed bytes. |
| `b.reconcileNoHash.*` | Without a transaction hash: no logs from the node leaves `needs-scan`, a full log search finds the transaction and gives `confirmed`. |

Harness-only choices (none weakens a check in the adapter):

- The journal seal in these tests (`testSealer`) only tags bytes and binds the seal context (intent digest, version,
  state). It is **not** encryption and is for tests only.
- The synthetic token is the upstream fixture `TestToken` (18 decimals). A 6-decimal token would need a new
  contract, which this mission does not allow.
- Shield gas: the SDK cannot estimate a shield before the ERC-20 allowance exists, so the port uses a fixed
  1,000,000 gas estimate (the first shield into an empty tree used about 852,700 gas).
- Rescan retry: the engine does not retry a failed `eth_getLogs`, and ethers v6 caches an identical failed request
  for about 250 ms. The port retries a scan up to 3 times, waiting 300 ms between attempts.
- On 31337 the SDK has no POI, so every unspent note is reported as Spendable and `poiNodeStatus` is
  `not-configured`.

## Sepolia implementation provenance (read-only)

`node --disable-warning=UNDICI-EHPA src/provenance.mjs --out evidence/provenance-sepolia-<day>.json` (with
`NODE_USE_ENV_PROXY=1` behind the proxy) compares the runtime bytecode of the Sepolia RAILGUN proxy's
implementation with local builds of upstream RAILGUN commits. It uses only read-only calls (`eth_chainId`,
`eth_blockNumber`, `eth_getStorageAt`, `eth_getCode`, one `eth_call` to PoseidonT3) and broadcasts nothing.
Builds go to `.cache/provenance/` (gitignored) with solc 0.8.17, 200 runs, EVM london, and the OpenZeppelin version
from each commit's `yarn.lock`.

The comparison fills library link slots from the chain code, masks immutables and splits off the CBOR metadata
tail. "MATCH MODULO LINKS+METADATA" means every other byte is equal. The source metadata hash differs, so this is
not a byte-identical rebuild. See the evidence file for the commit list, verdicts and linked library addresses.

## Sepolia read-only verification (`sepolia/verify.mjs`)

`NODE_USE_ENV_PROXY=1 node sepolia/verify.mjs --provenance evidence/provenance-sepolia-<day>.json` writes
`sepolia/evidence/sepolia-verification-<day>.json`. It never signs or sends a transaction. Its egress is listed in the
script header: the Sepolia RPC (read-only methods through `cast`), the IPFS gateway `ipfs-lb.com` through `curl` (vkeys
and 3 sample zkey/wasm artifacts), and, only with `--poi-probe`, one `ppoi_health` POST to the public POI aggregator (off
by default; not on the R1 egress allowlist). The implementation verdict is read from the `--provenance` file (without the
option `evidence/provenance-sepolia.json`) and holds only while the live implementation has the same address, runtime
SHA-256 and CBOR solc version (W6S-01). `artifactHashChecksPassed` is `null` when no artifact hash check ran, for example
with `--skip-download` (W6S-02). Inputs come from the harness (`node_modules`, `.cache/sepolia-artifacts`,
`.cache/rg-build/out`); `CAST`, `SEPOLIA_ARTIFACTS_DIR`, `RG_BUILD_OUT` and `SEPOLIA_RPC` override them.

`evidence/provenance-sepolia.json` (block 12348244) and `sepolia/evidence/sepolia-verification.json` (block 12349130) are
the reads of 2026-12-16. The adapter (`SEPOLIA_CANDIDATE.provenance`) and the qualification documents cite them with
their blocks, and an offline test compares the two. So a later read gets a file with its day in the name.

### Latest Sepolia reads (2026-12-30, no transaction, no key)

| | Value |
|---|---|
| Evidence | `evidence/provenance-sepolia-2026-12-30.json`, `sepolia/evidence/sepolia-verification-2026-12-30.json`, both on `0497a5010` |
| Chain and blocks | 11155111, block 12443161 (provenance) and 12443162 (verification, 2026-12-30T13:29:36Z) |
| Implementation | `0x16dc2574cc30e4deecfb9ba22d95e5126a2fc0b3`, named by the proxy slot, not paused |
| Runtime code of the implementation | SHA-256 `caaeab321d8c7e3016fe03bfd108fef29b23cb248c2304931523892fbeb2b37f`, keccak `0xd9ed4f83c7592b5a366858ae7a4f6c764543373bf7465ab457b80edc3d74b016`, the same as on 2026-12-16 |
| Runtime code of the proxy | keccak `0xe9bcdc3bea3cda0b9e8e9337899c43175a19aac915d12bde6fa519df72cb95a9` |
| Provenance | MATCH MODULO LINKS+METADATA with `4beb117` and `665a08e`. MISMATCH with `7b2834d`, `3921efd` and the harness pin `36bcf5e` |
| Fees | shield 25 bps, unshield 25 bps |
| Verification keys | 54 of 54 circuit shapes equal the key on chain. 6 of 6 sampled zkey and wasm files have the hash of the wallet |

The local tests use the contracts of `36bcf5e`. They are not the contracts that Sepolia runs.
