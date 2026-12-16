TASK | fix worker B, R1 remediation of wp-B.json (25 findings) and the B Extras from REMEDIATION.md, in packages/settlement-railgun
SCOPE | worktree /home/user/wt/fix-b, branch nodata/quirky-franklin-vz6apa-fix-b, based on fix-a 83af3d8a. Commits (local only, not pushed):
- 55d08397 fix(settlement-railgun): R1 remediation of W6 work package B
- 84e02a62 docs: R1-W6S-05 decision
Both commits carry the Co-Authored-By and Claude-Session trailers.
- `git diff 83af3d8a --stat -- . ':!packages/settlement-railgun'` is empty.
- src/recovery/** and src/ui-model* are untouched (0 diff lines).
- package-lock.json is untouched. No new dependencies.
RESULT | All 25 wp-B ids and all B Extras are handled: 20 FIXED (5 of them with a recorded residual), 5 ACCEPTED-RESIDUAL, 0 NOT-REPRODUCED. All checks pass. Tests went from 199 to 252 and no test was deleted.

EVIDENCE (all run in /home/user/wt/fix-b; logs in /tmp/claude-0/s/075276588083/scratchpad/)
- `npm run build -w @ghostpay/settlement-railgun`: exit 0, 6.9s (fixb-build.log)
- `npm run typecheck` (in the package): exit 0, 3.1s (fixb-typecheck.log)
- `npm run lint`: exit 0, 0 problems, 7.2s (fixb-lint.log)
- `npm test` (vitest --coverage), default settings: exit 0, 14 files, 252 passed / 0 failed / 0 skipped, 49.5s (fixb-test-default.log)
  - Coverage: statements 98.19, branches 95.37, functions 99.53, lines 99.87. Thresholds are 95/90/95/95.
- `RG_HARNESS=/home/user/wt/w1-sdk/tools/railgun-qualification REQUIRE_SNARKJS=1 npm test`: exit 0, 252/252 passed, 44.7s, same coverage (fixb-test-snarkjs.log)
- Real-snarkjs test, other modes:
  - `RG_HARNESS=/nonexistent`: 20 passed, 1 skipped, and the skip reason is in the test name.
  - The same with `REQUIRE_SNARKJS=1`: 1 failed ("REQUIRE_SNARKJS=1 but snarkjs cannot be resolved").
- Tests per file: remediation-r1 53, provider 28, calldata 21, ui-model 20, ui-model-status 14, core 11, poseidon 10, fuzz 9, recovery/* 86.
- `node scripts/agent/package-map.mjs --check`: exit 0, "PACKAGE_MAP.md is current."
- `bash scripts/scan-secrets.sh`: exit 0, "OK: no committed env files or key material found." Run again after the commit.
- `bash scripts/check-tx-origin.sh`: exit 0, "OK: no tx.origin in 40 Solidity source file(s)."
- Red phase (fixb-red.log): I checked out the pre-R1 production files and ran remediation-r1.test.ts: 47 tests, 45 failed, 2 passed. Then I restored the files (diff identical).
  - The 2 that passed are pinning tests: the CRYPTO-03 KAT data pin and the CRYPTO-08 range check.
  - Many red failures happen when the harness is built (the old factory signature), not in the specific behaviour.
  - 6 tests were written after that red run: 5 chain-reader tests and the W5 error-mapping test. The W5 error-mapping test fails against the earlier pass-through watchdog.
- Baseline before the work: 13 files, 199/199, 51.95s, coverage 98.84/96.53/99.42/99.92 (fixb-base-test.log).

| ID | STATUS | TEST (in remediation-r1.test.ts unless named) | NOTE |
|---|---|---|---|
| W6-CRYPTO-01 | FIXED (+residual) | "W6-CRYPTO-01: a non-empty memo or an annotationData of another length is refused"; "...captured SDK output has empty memos and 62-byte annotationData"; "RG-PRIV-02 / W6-CRYPTO-01 / W6-CRYPTO-04: ..." | memo must be '0x'; annotationData must be 62 bytes (engine 9.9.1 memo.js L111-131). Every guarantee says "confirmed" means included, not delivered. No recipient-decrypt check: that needs EC arithmetic. Residual R1-W6-CRYPTO-01. 55d08397 |
| W6-CRYPTO-02 | FIXED | "W6-CRYPTO-02: an engine reporting another wallet is refused before any journal write..." | `expectedWallet` pin (0zk or fingerprint). Checked in engineReady and against the recovery inventory, giving ENGINE_MISMATCH. 55d08397 |
| W6-CRYPTO-03 | FIXED (+residual) | "W6-CRYPTO-03: the factory refuses a verifier that fails the known-answer test"; "...embedded KAT equals the committed capture and the official 01x02 key" | verifier-kat.ts: honest proof must give true; bumped signal and swapped proof must not. Runs under the watchdog. A verifier that special-cases the KAT inputs is undetectable (R1-W6-CRYPTO-03). 55d08397 |
| W6-CRYPTO-04 | FIXED (+residual) | "W6-CRYPTO-04: reconcile compares the on-chain unshield fee..."; "...deposit fee... (match)"; RG-PRIV-02 test (feeAsOfBlock) | Adds the feeAsOfBlock and feeGovernance disclosure. Reconcile decodes Unshield/Shield and returns 'fee-discrepancy' with feeCheck. The governance window cannot be prevented (R1-W6-CRYPTO-04). 55d08397 |
| W6-CRYPTO-05 | ACCEPTED-RESIDUAL | none (docs) | Coordinator ADR-0004 exception and THIRD_PARTY regeneration, recorded as R1-W6-CRYPTO-05 in DEVIATIONS. 55d08397 |
| W6-CRYPTO-06 | ACCEPTED-RESIDUAL | "W6-CRYPTO-06 / W6S-06: artifact digests are port-attested (ACCEPTED-RESIDUAL)..." | README, verify.ts and port.ts now say "port-attested". The port contract requires hashing the loaded bytes. 55d08397 |
| W6-CRYPTO-08 | FIXED | "W6-CRYPTO-08: the base-field range check is load-bearing: a.x + p is refused" | JSDoc on checkProofPoints plus a pinning test. 55d08397 |
| W6-CRYPTO-09 | FIXED | calldata.test.ts "W6-CRYPTO-09/W6S-05: real snarkjs groth16.verify (resolved from the harness or the repo root)..." | Resolves snarkjs from RG_HARNESS or the repo-relative harness, which reaches the root-lockfile snarkjs 0.7.6. Now runs by default and also runs the KAT. 55d08397, 84e02a62 |
| W6-03 | FIXED | 3× "W6-03: ..." plus "W6-03: a malformed transaction lookup is refused" | A receipt counts only if bound: to==proxy, keccak(getTransaction.input) is one of the recorded txKeccak, from==submitter. Otherwise needs-scan / receipt-not-bound. A bound reverted spend with unspent nullifiers stays pending (reverted-replayable). 55d08397 |
| W6-04 | FIXED (+residual) | "W6-04: a submitted deposit that never lands becomes abandonable..."; "W6-04: abandon refuses..."; "W6-04: a failed submitted write on a deposit keeps the original error..."; 2× "RG-REC-02 / W6-04: retry..." | provider.abandon with A's AbandonEvidence. Abandoned records stay watched for late inclusion. Retry rule: RETRY_NOT_EXCLUSIVE and NULLIFIER_SPENT. Residuals R1-W6-04-DEPOSIT (double shield) and R1-W6-04-REPLAY. 55d08397 |
| W6-08 | FIXED | 3× "W6-08: ..." | ctx.reviewed is required (CONSENT_REQUIRED), checked with assertPreparedOperation and assertQuoteUnchanged plus the bound providerData keys. QUOTE_CHANGED before any journal write. Expiry is never extended. 55d08397 |
| W6-06 | FIXED | "W6-06: a withdrawal recipient with a wrong EIP-55 checksum is refused..." | Uses canonicalRecipientAddress with viem strict mode, giving RECIPIENT_INVALID. Zero, proxy and 0zk recipients are refused. 55d08397 |
| W6-01 | FIXED | 3× "W6-01: ..." (intent, quote, approval expiring while proving) | recheck() runs activation, expiry and assertDisclosureComplete before submitted. The journal ends 'failed'. 55d08397 |
| W6-05 | FIXED | "W1c-D1b/W6-05: the factory re-validates the deployment"; "W6-05: poiListKeys are pinned exactly when POI is required" | New deployment fields: poiListKeys and minConfirmations (at least 12 off 31337). 55d08397 |
| W6-02 | FIXED (+owner decision) | 2× "W6-02: ..." | authorize makes no port, RPC or broadcaster call before activation, consent and the reviewed quote. prepare, availability and checkEligibility read-only probes are kept (R1-W6-02). 55d08397 |
| W6-10 | FIXED | "W6-10: a reverted receipt is final only at the deployment depth..."; "W6-10: a successful receipt is included before the depth..." | Depth = deployment.minConfirmations (Sepolia candidate 12). The provider option was removed. 55d08397 |
| W6-12 | FIXED | 2× "W6-12: ..." (getter and Proxy read counts) | All validators destructure once. list() reads length once. 55d08397 |
| RG-REC-02 | FIXED | "RG-REC-02: authorize enforces assertRailgunSpendSafeguards..."; "...no new payment while an earlier one may be on chain"; "...recoveryRequirements() is the list the spend gate enforces"; 2 retry tests | spendGate runs before acquire with guard.open(); the inventory fingerprint must equal the pin. Exclusive acquire covers deposits and races. recoveryRequirements = RAILGUN_RECOVERY_REQUIREMENTS. 55d08397 |
| RG-PRIV-01 | FIXED | "RG-PRIV-01: off 31337, capabilities, guarantees and availability name the POI node, indexer and artifact host" | Spends require ['eligibility-service','indexer','artifact-host']. The POI blinded-commitment link is disclosed and the guarantees list it. 55d08397 |
| RG-PRIV-02 | ACCEPTED-RESIDUAL | "RG-PRIV-02 / W6-CRYPTO-01 / W6-CRYPTO-04: plaintext-at-rest... disclosed" | atRest text appears in every guarantee and in balance-read. Port contract JSDoc on RailgunEnginePort. No 'local-device' Observer exists (A follow-up). RESEARCH.md:178 is for the coordinator. 55d08397 |
| RG-INFO-01 | FIXED | "RG-INFO-01: seal/open get digest, version and state; a payload moved to another record does not open" | SealContext {intentDigest, version, state}. The payload is re-sealed on every step. 55d08397 |
| RG-REC-06 | FIXED (provider part) | "RG-REC-06: a deposit without a tx hash reconciles from its Shield log..."; "RG-REC-06: readLogs..."; "RG-REC-06: a deposit older than the scan cap..." | Shield-log search by npk from submittedAtBlock, in 5000-block chunks, cap 100k. The restore/inventory parts (a)/(b) are in src/recovery (C). 55d08397 |
| W6S-03 | ACCEPTED-RESIDUAL | none (docs) | Coordinator ADR-0004 doc, recorded with R1-W6-CRYPTO-05. 55d08397 |
| W6S-05 | FIXED (package part) | calldata.test.ts W6-CRYPTO-09/W6S-05 test, 3 modes verified | Repo-relative or env path, named skip, REQUIRE_SNARKJS fails. capture-fixtures.mjs default is repo-relative. tools/railgun-qualification hardcoded paths and the verify.mjs egress header belong to D. 55d08397 |
| W6S-06 | ACCEPTED-RESIDUAL | same as W6-CRYPTO-06 | Port contract: hash the exact loaded bytes, cache hits included. A tampered-cache conformance test belongs to D's port. 55d08397 |
| W1c-D1 (Extra) | FIXED (+residual) | "W1c-D1: spends refuse when the engine enforces other, missing or stale POI lists"; "...residual... disclosed"; "...POI list status validator..." | port.poiLists must equal deployment.poiListKeys (efc6dd…9e88, shared-models 8.2.3) with refreshedAt ≤600s old. Otherwise unavailable, then ELIGIBILITY_NOT_MET. R1-W1c-D1. 55d08397 |
| W1c-D1b (Extra) | FIXED | "W1c-D1b/W6-05: ..." | The factory calls validateDeployment. 55d08397 |
| W1c-D3 (Extra) | FIXED | "W1c-D3: a successful bound receipt without our Shield note is refused, not confirmed" | 55d08397 |
| W1c-INFO abandon (Extra, B part) | FIXED | W6-04 tests | provider.abandon. 55d08397 |
| W1c-INFO gas floor (Extra) | FIXED | "W1c-INFO: a populated gas limit below the chain or engine estimate is refused"; "...never runs from the verification-bypass origin..." | ChainReader.estimateGas from the submitter, plus the engine estimate floor, giving GAS_BELOW_ESTIMATE. 55d08397 |
| W1c-INFO decimals (Extra) | FIXED | "W1c-INFO: token decimals on chain must match the asset policy" | verifyDeployment reads decimals(); TOKEN_DECIMALS_MISMATCH maps to ASSET_INVALID. 55d08397 |
| W5 watchdog (Extra) | FIXED | "W5: a proving call that never returns times out..."; "W5: an untrusted port cannot choose the settlement error code or message..." | timed() on every port call (call 30s, sync 15m, prove 10m, verify 2m). It aborts the signal, the journal goes to failed, and the error is PORT_TIMEOUT (DEPENDENCY_UNAVAILABLE). Port-thrown errors are remapped to fixed messages. 55d08397 |
| W3-D3 (closed, bonus) | FIXED | "W3-D3: runProviderConformance passes for the default instance" | Per-op `recipients`. 55d08397 |

FINDINGS (changes to existing tests; in each case the behaviour change is the fix, and each is marked `R1:` in the file)
- provider.test.ts: uses the async harness and authorizeReviewed. Changed expectations:
  - Deposits are sent `from` the DEPOSITOR so the receipt binds.
  - minConfirmations now comes from the deployment.
  - Error remaps: CAPABILITY_BLOCKED becomes DEPENDENCY_UNAVAILABLE in 6 places; withdrawal recipients give RECIPIENT_INVALID in 3 places.
  - The deposit gas bound changed from 1.5M to 1.0M (the testkit shield estimate now sits below the captured 1.2M gas limit, for the floor check).
  - A reverted unspent transfer changed from failed to pending.
  - 3 foreign receipts changed from RECEIPT_INVALID to needs-scan.
  - The always-false verifier is now armed after the KAT.
  - The Sepolia harness is owner-approved, with poiListKeys and approvalVerifier. Spend externalServices and the consent sets gained indexer and artifact-host.
  - Broadcaster down is refused at prepare, or, after review, at authorize before proving.
  - Removed a no-op `setup({minConfirmations:3}); void s2`.
- fuzz.test.ts: async harness. The fee property uses one provider over a shared chain (still 1,000 runs). The reconcile property adds "a spend is never failed".
- calldata.test.ts: snarkjs resolution changed and the KAT added. core.test.ts is unchanged.
- Other production hardening found while testing: the KAT runs under the watchdog; verify.ts keeps PORT_TIMEOUT; journal read failures give JOURNAL_UNAVAILABLE.

UNVERIFIED
- Behaviour of D's real port is [UNVERIFIED]: poiLists implementation, honouring the abort signal, hashing the loaded artifact bytes, and an encrypting store for the engine DB.
- Nothing ran against Sepolia or any public chain. All chain evidence is FakeChain plus the committed anvil capture.

BLOCKERS | none

OWNER DECISIONS NEEDED (conservative defaults applied; all are in /home/user/wt/fix-b/packages/settlement-railgun/DEVIATIONS.md under "R1 ..."):
- R1-W1c-D1: POI status stays engine-asserted; the list keys and refresh time are pinned.
- R1-W6-04-DEPOSIT: a deposit retry after abandon can shield twice (needs user acknowledgement and chain evidence).
- R1-W6-04-REPLAY: a bound reverted spend with unspent nullifiers cannot be abandoned.
- R1-W6-04-RETRY: the nullifier-overlap rule.
- R1-W6-CRYPTO-01: no payee acknowledgement; "confirmed" is not "delivered".
- R1-W6-CRYPTO-02: wallet pin.
- R1-W6-CRYPTO-03: KAT limits.
- R1-W6-CRYPTO-04: the fee window is flagged, not prevented.
- R1-W6S-06: artifact digests stay port-attested.
- R1-W6-02: read-only probes are allowed before consent.
- R1-W6-10: confirmation depth lives in the deployment.
- R1-RG-PRIV-02: at-rest storage is an integration duty.
- R1-RG-REC-02: gate placement before the write-ahead record.
- R1-W5: timeout values.
- R1-W6S-05: package tests import the root-lockfile GPL snarkjs at test time. Confirm this is inside the D7 licence gate, or move the test to the harness lane.
- R1-VERSION: provider 0.2.0; approvals for 0.1.0 no longer activate.
- R1-W6-CRYPTO-05 / W6S-03: ADR-0004 exception and THIRD_PARTY regeneration (coordinator).

BREAKING API (dormant package; there are no workspace consumers in apps or packages):
- Async createRailgunSettlementProvider.
- New required options: expectedWallet, contentKeySecret, recoveryState (when spends are offered). New optional approvalVerifier (required off 31337), timeouts and poiMaxAgeSeconds.
- seal/open take a SealContext.
- The minConfirmations option is removed; it moves to the deployment, along with poiListKeys.
- AuthorizeContext.reviewed is required.
- The provider gains deploymentDigest and abandon().
- ChainReader adds estimateGas, getTransaction and getLogs. RailgunEnginePort gains optional poiLists.
- ReconcileResult gains evidence, abandonable and feeCheck; statuses gain fee-discrepancy and abandoned.
- Errors: DEPENDENCY_UNAVAILABLE, RECIPIENT_INVALID, QUOTE_CHANGED, ASSET_INVALID, PORT_TIMEOUT, RETRY_NOT_EXCLUSIVE, GAS_BELOW_ESTIMATE, VERIFIER_KAT_FAILED, TOKEN_DECIMALS_MISMATCH. DEPLOYMENT_NOT_APPROVED is removed.
- Provider version 0.2.0.

FOLLOW-UPS
- A (settlement-provider):
  - Add a 'local-device' Observer.
  - Add an AbandonEvidence variant for "reverted, nullifiers unspent".
- C (recovery):
  - Include watched abandoned records in the inventory and journal view.
  - Put npk in deposit inventory intents (RG-REC-06 a/b).
  - Restore should use deployment.minConfirmations.
  - Inventory size cap (RG-INFO-01b).
- D (tools/railgun-qualification):
  - Adapt to the new API: src/port-e2e.mjs, src/port-recovery-e2e.mjs, src/port.mjs, test/port.unit.test.mjs.
  - The port must implement poiLists, honour the abort signal, hash the loaded artifact bytes (cache hits included, with a tampered-cache test), and use an encrypting or in-memory engine DB.
  - Remove hardcoded paths: sepolia/verify.mjs:19 SCRATCH, :22 paths.json, contracts.mjs:17/20, anvil.mjs:7, port-testrunner.mjs:12.
  - Correct the verify.mjs header to list the POI aggregator and IPFS egress (W6S-05).
- Coordinator:
  - ADR-0004 exception and THIRD_PARTY.md regeneration.
  - Correct docs/qualification/gp-railgun-01/RESEARCH.md:178 (RG-PRIV-02).

FILES CHANGED (all under /home/user/wt/fix-b/packages/settlement-railgun/)
- Docs and scripts: DEVIATIONS.md, README.md, scripts/capture-fixtures.mjs
- New source: src/disclosures.ts, src/verifier-kat.ts
- New test: src/remediation-r1.test.ts
- Modified source: src/provider.ts, src/port.ts, src/chain.ts, src/deployment.ts, src/calldata.ts, src/errors.ts, src/util.ts, src/verify.ts, src/index.ts
- Modified tests: src/testkit.testutil.ts, src/provider.test.ts, src/fuzz.test.ts, src/calldata.test.ts