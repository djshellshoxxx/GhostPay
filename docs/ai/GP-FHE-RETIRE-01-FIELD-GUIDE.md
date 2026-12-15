# GP-FHE-RETIRE-01 — field guide and regression acceptance matrix
Companion to [retirement contract](GP-FHE-RETIRE-01.md) and [owner directive](OWNER_ZK_FIRST_20261210.md). Inspected main tree 3fca20d7db963753aaff8d9001b7731c336c81cb; paths below are verified discovery anchors at that tree, not proof of exclusive ownership or safe deletion. Refresh against current main. No implementation or activation authorized by this documentation commit itself.

## 1. Model routing and stop rules
Use inexpensive models for inventory, links, mechanical edits and deterministic test execution. Use a capable coding model for isolated adapters, workspace changes and dependency graph. Escalate to Fable (if available) or strongest available reasoning model for ambiguous reverse dependencies, mixed protocol code, cryptographic serialization/domain/AAD/key changes, proof verifier/circuit boundaries, fee arithmetic, legacy recovery, deployed contracts, required CI transitions, race conditions, or unexplained baseline differences. Do not let a cheaper model attempt a speculative fix first. Give reviewer exact SHA, diff, dependency graph, reproducer, expected invariant and failed evidence; ask for minimal safe action. If stronger model unavailable or uncertainty persists, retain component and mark BLOCKED. Independent review cannot substitute for professional audit. Never assume model access or claim an escalation occurred without evidence.

## 2. Where to look and what to leave alone
| Discovery anchor | Treatment and practical tip |
|---|---|
| docs/ai/ACTIVE_WORK.md, docs/ai/STOP_WORK_20261125.md, open PRs including #990/#866 | Read first; preserve ownership and stop-work; reconcile conflicting instructions with owner. |
| packages/confidential-amounts/src/index.ts, registry.ts, types.ts, abi.ts, manifest.ts | Mixed public exports and backend registry. Map every export, dynamic consumer and generated declaration; remove only FHE-specific exports after consumers are migrated. Keep legacy mode/format recognition. |
| packages/confidential-amounts/src/backends/zama.ts, zama-sdk.ts, zama-artifacts.ts, manifest/confidential.testnet.json | Likely FHE-specific; archive first, verify no legacy/deployed consumer, remove in dependency order with tests. Do not remove generic artifact integrity checks. |
| packages/confidential-amounts/src/future/p13/settlement/fee-terms.ts and fee-terms.*.test.ts | Protected until extraction proven. Preserve exact bigint, CSPRNG, bounds, rounding and locked authorization; do not change rate policy during removal. |
| packages/confidential-amounts/src/future/p13/settlement/statement.ts, registry.ts, own-record.ts, bytes.ts, secret-read.ts, model.ts, evidence.ts | Mixed: inspect each symbol. Preserve generic validation, immutable snapshots, bounded parsing, reservations, evidence identity, replay and crash recovery. FHE-specific attestations/pins/input proofs may be archived only after separation. |
| packages/confidential-amounts/src/future/p13/record.ts, cipher.ts, store.ts, lifecycle.ts, terms.ts, invoice.ts, units.ts | High-risk mixed code. Characterize before moving; preserve AAD, versions, canonical bytes, error semantics, CAS, key roles and cancellation. |
| packages/confidential-contracts/ | Archive candidate; inventory deployments, ABI consumers, shared Solidity and contract tests first. Never mutate deployed state. |
| packages/pool-circuits/, pool-prover/, pool-sdk/, pool-contracts/, pool-relayer/ | Protected existing ZK infrastructure; do not remove or activate. Existing relayer code does not authorize a new service. Preserve insecure-ceremony and licensing gates. |
| packages/external-pools/, external-pools-railgun/, external-pools-privacypools/ | Protected ZK evaluation/integration infrastructure; no new activation. |
| packages/core-crypto/, invoice-schema/, secret-box/, ux-vault/, ux-fees/, tx-review/, scan-source/, address-safety/, chain-adapters/, net-transport/, policy-scheme/, payment-uri/, qr-exchange/ | Protected; no blanket edits. Any shared migration requires owner and independent review. |
| packages/privacy-pipeline/, privacy-profiles/, selective-disclosure/, amount-blur/, metadata-hardening/, metadata-timing-policy/, hops/, pir-two-server/ | Preserve existing privacy modules and dormant gates; names do not imply FHE. |
| apps/web/src/App.tsx, AppLean.tsx, AppShell.tsx, state.tsx, features/, lib/, views/ | Inspect routing and imports; preserve standard UX, lean build, privacy masking and recovery. Do not remove UI merely because it uses 'confidential' terminology. |
| apps/web/src/lib/reconciliationVault.ts and reconciliationVault.*.test.ts, paymentKeyExport.recovery.test.ts, session.backupFuzz.test.ts, views/SellerKeys.recovery.test.tsx | Protected recovery; preserve native IndexedDB, old records, account switching, replay, deep scan and export. |
| packages/cli/, scripts/recovery/ | Preserve independent recovery and legacy readers. Run existing raw-key, seller-keystore, stealth-export and ERC20 backup recovery tests using documented commands. |
| .github/workflows/p13-tfhe-qualification.yml, p13-settlement-browser.yml, packages/confidential-amounts/qualification/ | Inspect assertion-by-assertion; first is likely FHE-only, second may contain shared gates. Never delete a required status or shared test to get green. |
| .github/workflows/ci.yml, beta-acceptance.yml, nightly.yml, integration.yml, contract-analysis.yml, tor-browser-compatibility.yml, mobile-browser-qualification.yml, pages.yml, release.yml | Protected workflows; only surgical reference updates with equivalent checks and authorization. |
| scripts/privacy-completion/, scripts/privacy-test-lanes.json, scripts/privacy-test-lanes.mjs, scripts/build-workspaces.mjs, scripts/release-build.sh, scripts/repro-check.sh, scripts/normalize-sbom.mjs, scripts/verify-release.sh | Inspect shared lane registration and release packaging. Preserve generic qualification, reproducibility and verification. |
| package.json, package-lock.json, apps/web/package.json, packages/*/package.json | Map workspace and transitive dependencies; remove only proven unused packages. No broad upgrades or manual lockfile surgery. |

## 3. Per-removal expected results and tips
| Stage | Before | Expected after | Test/stop rule |
|---|---|---|---|
| M00 inventory | Current exact-head baseline, known failures | Same source and behavior, complete graph and ownership map | Read-only; stop if incomplete graph or missing baseline evidence |
| M01 archive | FHE code and unique branch heads | Identical active tree; verified remote refs and recoverable artifacts | Independent checkout, compare tree/blob hashes, record unique heads; stop if missing |
| M02 docs | FHE-first historical/active references | Active ZK-first instructions; historical evidence unchanged | Link check, search conflicting active instructions; no runtime diff |
| M03 tooling | FHE and shared test lanes coexist | Only proven FHE-only jobs retired; retained assertions and required statuses unchanged | Compare test IDs and workflow triggers, run retained lanes; stop on missing status or coverage |
| M04 build | Workspace may build dormant FHE | No unnecessary FHE artifacts in active output; standard/ZK output behavior unchanged | Clean build, artifact/SBOM/egress comparison, CSP tests; stop on missing ZK WASM or worker |
| M05 adapters | FHE adapters/exports present | No active consumer of removed adapter; unsupported FHE remains fail-closed | Typecheck all workspaces, import graph, legacy mode tests; defer mixed adapter to M06 |
| M06 extraction | Shared helpers inside P13 | Same inputs/outputs/errors/bytes, new location only | Golden fixtures, differential tests, property/fuzz, race and recovery; stop on semantic difference |
| M07 contracts/packages | FHE prototypes and historical ABIs | Only proven unused source retired; no on-chain changes, historical recovery preserved | Deployment inventory, standard/ZK contract tests, ABI compatibility; stop if deployment uncertain |
| M08 dependencies | FHE dependencies in lockfile | No unnecessary FHE dependencies, unrelated versions unchanged | npm ci, npm ls --all, npm explain for candidates, SBOM and lock diff; stop on unrelated drift |
| M09 qualification | Baseline results recorded | No new failures or missing retained assertions, real browser/proof evidence | Full matrix below; unavailable is BLOCKED |
| M10 integration | Reviewed candidate | Exact-head checks and independent review; NO-GO unchanged | Verify archive and rollback, review required statuses; no merge if gate unmet |

Tip: use small reversible commits, remove leaf consumers before providers, never combine refactor and policy changes. Search imports, re-exports, string-based loading, aliases, package exports, generated types, test fixtures, shell scripts, workflow matrices and release manifests. A zero grep result is not proof of absence. Keep archived documentation discoverable; do not delete historical references to make searches clean.

## 4. Test cases and before/after oracle
For every row run baseline and candidate on same pinned environment and deterministic fixture where possible. Expected behavior below is required, not a claim that baseline already passes. Record pre-existing failures separately; never normalize a failure as acceptable merely because it predates retirement. If baseline cannot establish behavior, escalate and retain affected code.
| Test | Input / action | Expected before and after |
|---|---|---|
| T01 standard ETH | Valid signed testnet/local payment, receipt | Same authorized recipient, debit, fee and confirmation; no duplicate broadcast |
| T02 ERC20 | Valid transfer, allowance/permit; insufficient allowance, stale approval, wrong nonce | Valid succeeds; invalid refuses before submission; exact amounts and fee unchanged |
| T03 chain/asset | Wrong chain, token, address, unsupported route | Refusal; no signing or broadcast |
| T04 authorization | Change amount, recipient, fee, settings after review | Stale authorization rejected; fresh review required |
| T05 cancellation | Abort scan/lookup/signing preparation; delayed response | No stale result commits or unauthorized submission; in-flight broadcast reconciled, not blindly retried |
| T06 stealth | Known vectors, generate/scan/spend, wrong view/spend key | Same derivation and discovery; wrong key cannot spend |
| T07 invoice | Golden v1/v2 and supported newer versions; malformed, unknown keys, tampered signature | Same canonical digest and validation; invalid refused |
| T08 mode | Legacy FHE-tagged invoice; remove/alter terms; unavailable mode | Explicit unsupported/refusal; never silently pay public. If legacy format cannot detect stripped terms, record existing blocker; do not claim solved |
| T09 fees | Zero/dust, min/max, overflow, sender/recipient, retries, deterministic RNG fixture | Exact bigint and existing rate behavior unchanged; locked rate reused; future 100–20000 ppm separate |
| T10 key backup | Existing encrypted backup, correct/wrong password, corrupted archive | Correct restores identical roles/addresses; wrong/corrupt refused; no plaintext leakage |
| T11 journal | Golden ciphertext/record, wrong key/AAD, tamper, version mismatch | Existing records decode with correct key; invalid refused; no destructive migration |
| T12 interrupted payment | Crash before/after sign/broadcast/receipt; reload and fresh device | Reconcile chain state; no lost pending intent or duplicate payment; uncertain stays uncertain |
| T13 concurrency | Two tabs reserve same intent/index, CAS race, account switch, quota failure | At most one valid reservation; no stale account write; recoverable error |
| T14 reorg/finality | Receipt disappears or changes, RPC disagreement | No premature success; state returns to pending/unknown per policy |
| T15 ZK proof | Real existing positive witness and verifier | Valid proof verifies with same public inputs and pinned artifacts; do not require byte-identical randomized proofs |
| T16 ZK negatives | Malformed/noncanonical proof, wrong signal/root/chain/verifier, changed witness | Reject; no false success; no unsupported fallback |
| T17 pool | Existing local deposit/withdraw, nullifier reuse, insufficient/range invalid | Valid local path works; double spend and invalid values reject; production remains disabled |
| T18 artifacts | Alter verifier/proving key/WASM/hash | Reject untrusted artifact; no insecure setup activation |
| T19 browser | Chrome, Chromium, Firefox, WebKit, supported mobile | Existing supported payment/recovery and proof journeys behave equivalently; no console secret leakage |
| T20 actual Tor | Fresh session, full restart, encrypted journal export/import, offline recovery | No reliance on persisted browser storage; supported flows work or existing blocker explicitly recorded; no CSP relaxation |
| T21 offline utility | Disconnect network, restore keys/journal, reconnect separately | Offline restoration works; online reconciliation required for current chain state; no offline settlement claim |
| T22 release | Clean install/build, reproducibility, Pages demo, bundle scan | Required checks and payments-disabled demo preserved; no FHE runtime artifacts except documented necessary exceptions |
| T23 security | Secret scan, dependency audit, static analysis, mutation of retained checks | No new attributable findings; retained checks catch mutations; no weakened policy |
| T24 archive rollback | Checkout archive, restore candidate in isolated worktree | Exact archived tree and evidence recoverable; rollback tested without force push |

Run repository-documented commands and CI lanes, not invented test commands. Root npm ci, npm run typecheck, npm run lint, npm run build, npm test are verified workspace entrypoints; inspect package scripts and workflows for exact browser, contract, recovery and release commands. Use real proof execution, native browser and actual Tor where required. Record test identity, seed, fixture, command, exit code, environment, count, duration, skips and artifact hash. Proposed extra targets in parent contract apply; stricter existing gates win.

## 5. Documentation per change
Create one ledger entry before editing and update after tests: ID; path/symbol; owner; baseline SHA; reverse consumers; classification; expected before/after; exact removal technique; archive ref/hash; replacement; test IDs and actual results; diff/commit; reviewer; residual risk; rollback; escalation decision. Store sanitized raw evidence under docs/agent-results/gp-fhe-retire/ or existing owner-approved location. Keep a before/after dependency graph, SBOM, artifact inventory, retired-test mapping, legacy compatibility matrix and exceptions list. Mark BLOCKED if evidence missing. Report GitHub progress after each milestone in <=3 sentences plus links. Never mark removal verified until all applicable gates pass.
