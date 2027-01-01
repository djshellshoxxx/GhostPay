TASK | R1 worker D (wp-D): move the RAILGUN qualification harness onto the FINAL settlement-railgun API, flip W1c D2 and D3 into checks, fix W6S-01/02/04/05/08 and W6-CRYPTO-07/09, run the anvil tests, commit locally.

SCOPE | Changes only under tools/railgun-qualification/**, in worktree /home/user/wt/fix-d, branch nodata/quirky-franklin-vz6apa-fix-d, base 9aeaccc9. The harness package-lock.json is unchanged, no new dependencies were added, nothing was pushed, and no other worktree or branch was touched. Tasks #8–#11 (worker F) were not touched.

RESULT | DONE. Commit 0d2ce3a2 (local only, with the required Co-Authored-By and Claude-Session trailers).
- Every gated anvil run passes. Port e2e has 73/73 checks plus 1 accepted-residual todo (W1c D1). Recovery e2e has 60/60. Local e2e has 55/55.
- Sepolia evidence was regenerated read-only. The POI probe did not run.

EVIDENCE | All commands ran in tools/railgun-qualification with PATH=/home/user/tools:$PATH. Logs are in /tmp/claude-0/s/075276588083/scratchpad/.

| Command | Result | Time |
|---|---|---|
| `timeout 300 node --test test/port.unit.test.mjs test/sepolia.unit.test.mjs` | 22 tests, 22 pass, 0 fail | 3.06 s |
| `npm test` (offline) | 33 tests: 30 pass, 0 fail, 3 SKIPPED (the anvil tests; a skip is not a pass) | 3.39 s |
| `REQUIRE_ANVIL=1 node --test test/port.e2e.test.mjs`, run 1 | 75 tests: 74 pass, 0 fail, 1 todo (RESIDUAL R1-W1c-D1) | 21.6 s |
| same, run 2 | 75 tests: 74 pass, 0 fail, 1 todo | 21.1 s |
| `REQUIRE_ANVIL=1 node --test test/recovery.e2e.test.mjs`, run 1 | 61/61 pass | 14.7 s |
| same, run 2 | 61/61 pass | 14.2 s |
| `npm run test:e2e` | 167 tests: 166 pass, 0 fail, 1 todo (the same D1 residual) | 24.6 s |
| `npm run e2e -- --label r1-fix-d` | evidence/local-e2e.json PASS 55/55; a1 reason "Snark: Invalid negation"; d2 reason "RailgunSmartWallet: Invalid Merkle Root" | 10.9 s |
| `NODE_USE_ENV_PROXY=1 node sepolia/verify.mjs`, run 1 | block 12349112; liveness incomplete (1 Shield chunk failed: "error code 4444: pruned history unavailable") | 2m34.6s |
| same, run 2 (`--out` to scratch, then copied into the evidence file) | block 12349130; liveness complete (Nullified 25 / Shield 29 / Transact 22 / Unshield 18) | 2m11.1s |

What the Sepolia run 2 evidence shows:
- vkeys match for 54/54 shapes.
- `artifactHashChecksRun` 6, `artifactHashChecksPassed` true: zkey and wasm for 01x02, 01x03 and 02x02.
- Implementation verdict "MATCH MODULO LINKS+METADATA", commit 4beb117, sameRuntime true.
- `poi.probe` is `{run:false}`.

Evidence files:
- evidence/port-e2e.json: latest run 73/73, residuals ["R1-W1c-D1.engineAssertedPoi"], 23.2 s.
- evidence/recovery-e2e.json: latest run 60/60, no defects reproduced, 16.3 s.
- Neither file contains absolute paths or secrets (grep).

Repo checks, run from /home/user/wt/fix-d after staging:
- `node scripts/agent/package-map.mjs --check`: exit 0, "PACKAGE_MAP.md is current."
- `bash scripts/scan-secrets.sh`: exit 0, "OK: no committed env files or key material found."
- `bash scripts/check-tx-origin.sh`: exit 0, "OK: no tx.origin in 40 Solidity source file(s)."

`pgrep -a anvil` found nothing after every run.

FINDINGS
- **Disclosure: accidental Sepolia run.** My first red test run imported the old sepolia/verify.mjs, which ran `main()` on import.
  - It made read-only Sepolia RPC calls through cast and downloaded IPFS files through curl. Both hosts are allowed.
  - It also tried one `ppoi_health` POST to ppoi-agg.horsewithsixlegs.xyz. The egress proxy refused it ("curl: (56) CONNECT tunnel failed, response 502"), so nothing reached the aggregator. No transaction was sent.
  - It overwrote sepolia/evidence/sepolia-verification.json. I saved that output to /tmp/claude-0/s/075276588083/scratchpad/fixd-sepolia-accidental-oldcode.json and restored the file with `git checkout`.
  - Fix: verify.mjs now runs only when executed directly (guard on argv). The POI probe is opt-in (`--poi-probe`, `POI_PROBE_DEFAULT=false`), and a unit test checks both.
- **Disclosure: anvil leaks.** Earlier baseline crashes leaked two anvils that I had started (pids 3129, 3274); I killed them. Fix: src/anvil.mjs now kills every child it started on process exit, SIGINT and SIGTERM. A unit test uses a fake anvil and checks the child is dead.
- **Expectations changed because the FINAL behaviour change is the fix** (listed so nobody reads them as weakened tests):
  - port-e2e `f.ii.proofByteRefused` now expects CALLDATA_INVALID instead of PROOF_INVALID. The FINAL gas floor (eth_estimateGas) runs before the off-chain verifier. The journal still ends `failed` and the nonce is unchanged.
  - recovery `8.incompleteInventoryRefused` (INVENTORY_INCOMPLETE) is replaced by two checks, per RG-REC-06:
    - `8.unreconcilableIntentStaysUnresolved`: phase stays `reconciling`, the intent is unresolved, nextInventory is null.
    - `8.unresolvedRestoreStillBlocksSpends`: the spend gate refuses with INVENTORY_INCOMPLETE.
  - recovery `5b.adapterReconcileRejectsForeignReceipt` (RECEIPT_INVALID) is now `5b.adapterReconcileApproveReceiptNotBound`, which expects needs-scan / receipt-not-bound (W6-03).
  - The W1c D2 and D3 `defect` todo tests are now normal checks (see the table).
  - port-e2e `f.v.poiLieNotDetectable` (defect) is replaced by:
    - refusal checks: validateDeployment and the factory refuse a POI deployment on 31337; the real poiLists refuses on Hardhat; ENGINE_MISMATCH on a POI-status mismatch;
    - plus the accepted residual todo R1-W1c-D1.
  - Runner flow under the exclusive guard: each intent is reconciled to confirmed before the next authorize. Recovery now uses minConfirmations 12. Each wallet has its own journal.
  - Negative d2 is renamed in the evidence to `d2.otherRailgunInstance(stateSeparation-notProofBinding)`.
  - Check counts: port 57 → 73, recovery 45 → 60.
- **New recovery checks:**
  - 5.receiptWithUnrecordedCalldataNotAttributed
  - 5.depositWithoutHash.confirmedByShieldEvent (evidence shield-event)
  - 5b.abandonNamingApproveReceiptRefused (RECONCILIATION_REQUIRED)
  - 5b.unsentShieldAbandoned
  - 5b.abandonedDepositRestoredAsWatched
  - 7c.firstActivityUnknown (deployment block, all notes recovered)
  - 8.gate.plainBackupObjectRefused (BACKUP_UNCONFIRMED)
  - activity.depositIncludedBeforeDepth
- **Native binaries (W6S-04, measured via /proc/self/maps):** importing the wallet and port-engine on linux-x64 loads blake-hash/prebuilds/linux-x64/node.napi.node and bufferutil/prebuilds/linux-x64/bufferutil.node. NOTICE.md now says this.

| ID | STATUS | TEST | NOTE |
|---|---|---|---|
| R1-PORT (FINAL API adaptation) | FIXED | port.unit: "faultyChainReader wraps every FINAL ChainReader method", "ChainReader: estimateGas, getTransaction and getLogs", "restore port: receipt carries to/input/logs, nullifierStatus carries txHash, findShieldTransaction"; port-e2e 73/73; recovery 60/60 | readLocalState returns walletFingerprint and scannedFromBlock; quote estimate reused for 300 s, fee data always fresh |
| W1c-D1 (engine-asserted POI) | ACCEPTED-RESIDUAL | port.unit "W1c-D1: poiLists fails closed..."; port-e2e f.v refusals + RESIDUAL todo R1-W1c-D1.engineAssertedPoi | the POI-required path cannot run on 31337 [UNVERIFIED] |
| W1c-D2 (creation block between first and last activity) | FIXED | recovery `7b.creationBetweenFirstAndLastActivity.flaggedAndAllNotesRecovered(W1c-D2)`, `7c.*` | flagged creation-block-after-activity, deployment-block scan, 320000 = 320000 |
| W1c-D3 (deposit confirmed from approve receipt) | FIXED | recovery `5b.restoreDoesNotConfirmDepositFromApproveReceipt(W1c-D3)`, `5b.adapterReconcileApproveReceiptNotBound(W6-03)` | receipt-unbound / unresolved, phase reconciling |
| W6S-01 | FIXED | sepolia.unit "W6S-01: implementation provenance..." | verdict from evidence/provenance-sepolia.json; same address, runtime sha256 and solc required, else PROVENANCE_MISMATCH |
| W6S-02 | FIXED | sepolia.unit "W6S-02: artifactHashSummary reports passed=null..." | evidence regenerated by the script (not hand-edited): 6 checks run, all match; old evidence had true with 0 checks run |
| W6S-04 | FIXED | doc (NOTICE.md) | prebuild list + measured loads; keccak/secp256k1/utf-8-validate in full E2E [UNVERIFIED] |
| W6S-05 | FIXED | port.unit "no session-specific absolute paths", "tool binaries resolve from env, then PATH", "anvil child killed on owner exit"; sepolia.unit header and defaultPaths tests | src/paths.mjs; verify.mjs header lists all egress |
| W6S-06 / W6-CRYPTO-06 | FIXED | port.unit "recording artifact getter ... tampered cache changes the digest", "attests only artifacts loaded during the latest proof"; port-e2e f.vi (tampered cached wasm → ARTIFACT_MISMATCH) | a static proof-cache hit fails closed |
| W6S-08 | FIXED | doc (README, NOTICE) | `npm ci --ignore-scripts` |
| W6S-09 (licence gate D7) | ACCEPTED-RESIDUAL (BLOCKER) | none (owner decision) | kept as a blocker in NOTICE |
| W6-CRYPTO-07 | FIXED | local e2e negatives a1 (expects 'Snark: Invalid negation') and d2 (relabelled) | 55/55 |
| W6-CRYPTO-09 | FIXED | port.unit "W6-CRYPTO-09: the harness snarkjs verifier passes the adapter verifier known-answer test (offline)" | |
| W5 abort | FIXED (+ ACCEPTED-RESIDUAL) | port.unit "W5: proveTransfer / proveUnshield / sync reject promptly..." | the SDK call itself keeps running in the background (cannot be cancelled) |
| RG-PRIV-02 | FIXED | port.unit "startPortEngine refuses an engine DB that is not in-memory" | memdown only |
| RG-REC-03 / RG-REC-06 / W6-03 / W6-04 (integration) | FIXED | recovery 8.gate.plainBackupObjectRefused, 5.depositWithoutHash.confirmedByShieldEvent, 5.receiptWithUnrecordedCalldataNotAttributed, 5b.abandonedDepositRestoredAsWatched | |
| Test sealer context binding | FIXED | port.unit "test sealer ... binds the SealContext"; port-e2e testSealerIsContextBound | still NOT encryption |

UNVERIFIED
- The poiLists POI-required path: 31337 cannot reach it.
- Abort: the SDK work keeps running in the background after an abort.
- Whether keccak, secp256k1 and utf-8-validate load their native prebuilds or their JS fallbacks during a full E2E.
- Event-signature match between the 36bcf5ed ABI used for liveness and the deployed 4beb117. Nonzero counts for all 4 topics are evidence of a match, not proof.
- Circuit artifact licence (unchanged from before).
- TDD order: red runs for the sealer, path scan, anvil leak and the Sepolia unit tests are in the scratch logs (fixd-unit2.log). Red runs for the other items happened before compaction and I have not re-checked them here.

BLOCKERS
- W6S-09 / gate D7 licence. snarkjs, ffjavascript and wasmcurves are GPL-3.0, and they are required to produce proofs. The RAILGUN contracts are UNLICENSED.

OWNER DECISIONS NEEDED
1. D7 licence (above).
2. Accept the W1c D1 residual (POI asserted by the engine).
3. Whether `--poi-probe` egress to ppoi-agg.horsewithsixlegs.xyz may ever be allowed. It is currently off and not on the allowlist.
4. Production needs a real AEAD sealer; the testSealer is tags only.
5. Follow-ups outside my owned paths, for B or the coordinator:
   - packages/settlement-railgun/src/deployment.ts:135-138 (and dist/deployment.d.ts:54-57), plus packages/settlement-railgun/README.md:312-313: still cite block 12347890 and NO_MATCH_OR_PARTIAL. They should cite provenance MATCH MODULO LINKS+METADATA @4beb117.
   - docs/qualification/gp-railgun-01/BN254.md:4, :42 and :70-72: block 12347890; "does not byte-match ... solc 0.8.28"; reproduce instructions still point at scratchpad npm packs instead of the harness node_modules.

FILES CHANGED (all under tools/railgun-qualification/; commit 0d2ce3a2, 23 files, +3526/−1123)
- New: src/paths.mjs, test/sepolia.unit.test.mjs.
- Source: src/port.mjs, src/port-engine.mjs, src/port-testkit.mjs, src/port-e2e.mjs, src/port-recovery-e2e.mjs, src/port-testrunner.mjs, src/anvil.mjs, src/contracts.mjs, src/e2e.mjs, sepolia/verify.mjs.
- Tests: test/port.unit.test.mjs, test/port.e2e.test.mjs, test/recovery.e2e.test.mjs, test/e2e.test.mjs.
- Docs: README.md, NOTICE.md, DEVIATIONS.md (new section P1–P9).
- Evidence: evidence/port-e2e.json, evidence/recovery-e2e.json, evidence/local-e2e.json, sepolia/evidence/sepolia-verification.json.

COMMITS | 0d2ce3a2 "fix(railgun-qualification): adapt real-SDK ports and runners to the FINAL API (R1 wp-D)" on nodata/quirky-franklin-vz6apa-fix-d, parent 9aeaccc9. Not pushed.