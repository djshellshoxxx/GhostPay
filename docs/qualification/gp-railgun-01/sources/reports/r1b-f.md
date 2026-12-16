TASK | R1 worker F, GP-RAILGUN-01: the dormant UI view-models and the dormant web UI for wp-F findings plus the A/B/C/INT follow-ups.

SCOPE | Only the owned paths were touched: packages/settlement-railgun/src/ui-model*.ts and apps/web/src/features/future/railgun-settlement/**.
- Worktree: /home/user/wt/fix-f. Branch: nodata/quirky-franklin-vz6apa-fix-f, based on int-r1 9aeaccc9.
- /home/user/ghostpay was touched only by the earlier worktree add.
- No push. No package-lock change. No new dependencies. No network sends.

RESULT | All findings are handled. Local commit **10ae1934**: "fix(settlement-railgun ui-model, web dormant UI): R1 worker F". 21 files, +2245/-62. Working tree is clean after the commit.

EVIDENCE (all run in /home/user/wt/fix-f)

RED runs (before any implementation):
- Package: `npx vitest run src/ui-model-r1.test.ts --coverage=false` gave 43 tests: 42 failed, 1 passed. The one pass is the W6S-10 bound+verifier non-regression guard. Log: /tmp/claude-0/s/075276588083/scratchpad/fixf-pkg-red.log
- Web: `npx vitest run src/features/future/railgun-settlement --coverage=false` gave: 1 file failed (the R1 component imports do not exist yet); 1 test failed (the ack count, 6 vs 4); 18 passed. Log: /tmp/claude-0/s/075276588083/scratchpad/fixf-web-red.log
- The W6S-07 guard has no repo red state (apps/web is clean). Its failing case is proven by the synthetic-tree detector self-test: a temp dir with 14 planted references, all 14 detected. I put no probe file outside my paths.

GREEN runs:

| Check | Result | Time |
|---|---|---|
| settlement-railgun `npm test` (vitest + coverage) | 17 files, 354/354 passed | 51 s |
| Package coverage, all files | 98.39 stmts / 95.59 branch / 99.61 funcs / 99.89 lines; thresholds 95/90/95/95 met | |
| ui-model* files only | 99.74 / 92.56 / 100 / 99.7 | |
| settlement-railgun `npm run lint` | exit 0 | 6.6 s |
| settlement-railgun `npm run typecheck` | exit 0 | 4.5 s |
| `npm run build -w @ghostpay/settlement-railgun` | exit 0 | 8.6 s |
| apps/web `npx vitest run src/features/future/railgun-settlement` | 3 files, 36/36 passed | |
| Web folder coverage | 100 / 98.43 / 100 / 100 | |
| apps/web `npm run typecheck` | exit 0 | |
| apps/web `npx eslint --config ../../eslint.config.js src/features/future/railgun-settlement` | exit 0 | |
| Web invariants: `npx vitest run src/privacyInvariants.test.ts src/test/system-invariants src/features/future/railgun-settlement --coverage=false` | 10 files, 121/121 passed (7 invariant files with 85 tests, plus the folder's 36) | 5.5 s |
| `node scripts/agent/package-map.mjs --check` | exit 0, "PACKAGE_MAP.md is current." | |
| `bash scripts/scan-secrets.sh` | exit 0, before and after the commit | |
| `bash scripts/check-tx-origin.sh` | exit 0, "no tx.origin in 40 Solidity source file(s)" | |

Logs are in /tmp/claude-0/s/075276588083/scratchpad/: fixf-pkg-test.log, fixf-pkg-lint.log, fixf-pkg-tc.log, fixf-build3.log, fixf-web-inv.log, fixf-pkgmap.log, fixf-secrets.log, fixf-txorigin.log.

Not run:
- The full apps/web `npm test`. Only the targeted folder and invariant tests were run.
- The settlement-railgun variant with `RG_HARNESS=... REQUIRE_SNARKJS=1`.

FINDINGS

| ID | STATUS | TEST | NOTE |
|---|---|---|---|
| W6-CRYPTO-01 | FIXED (UI); payee acknowledgement ACCEPTED-RESIDUAL | ui-model-r1 "W6-CRYPTO-01: ..." (2 tests); web "W6-CRYPTO-01: the confirmed status ..." | Label is now "Confirmed on chain", with "included and reached the required number of confirmations. This does not show that the recipient has seen it in their wallet." The same text is used in the tx, reconcile and restore views and in the authorization details. A delivery-word regex is asserted against it. Payee-side acknowledgement remains a product decision. Commit 10ae1934. |
| W6-CRYPTO-04 | FIXED | ui-model-r1 "W6-CRYPTO-04: ..." (5 tests, incl. the real harness deposit `providerData.feeAsOfBlock`); web "W6-CRYPTO-04: ..." (3 tests) | Details below. 10ae1934 |
| RG-PRIV-01 | FIXED | ui-model-r1 "RG-PRIV-01: ..." (3 tests); web "RG-PRIV-01: ..." | Details below. 10ae1934 |
| W6S-07 | FIXED (own-folder guard) | dormant.test.ts "W6S-07: ..." (3 tests) | Details below. The localBuildProfile follow-up is open (see BLOCKERS). 10ae1934 |
| RG-PRIV-02 / R1-INT local-device | FIXED (render) | ui-model-r1 "RG-PRIV-02: ..." (3 tests); web "RG-PRIV-02: ..." (2 tests) | `atRest` is rendered as its own "Kept on this device" section via `LOCAL_PARTY_TEXT`; `Observer` is not widened. The always-required "device-storage" ack is a UI decision (R1-F-DEVICE-ACK). If `atRest` is omitted, the text says "does not say what it keeps", never "nothing stored". 10ae1934 |
| W6-04 / W6-13 (A #4) | FIXED (UI) | ui-model-r1 "W6-04 ..." / "W6-13 ..." (11 tests incl. a fast-check property, seed 404, 600 runs, and the harness end-to-end reconcile, abandon, watched) | Details below. 10ae1934 |
| R1-W6-04 residual (signed copy may still land; different payment not blocked) | ACCEPTED-RESIDUAL (disclosed) | the abandonReviewView warning/ack tests | Pinned by tests. 10ae1934 |
| B reconcile statuses (fee-discrepancy, abandoned, needs-scan, all evidence) | FIXED | ui-model-r1 "R1 (B) reconcile ..." (4 tests) | Malformed input becomes "Status unknown" and never offers abandon. 10ae1934 |
| A/B/C error codes and reasons | FIXED | ui-model-r1 "R1 error codes ..." (5 tests) | Covers QUOTE_CHANGED, DEPENDENCY_UNAVAILABLE, RECIPIENT_INVALID, every RAILGUN reason (PORT_TIMEOUT, RETRY_NOT_EXCLUSIVE, NULLIFIER_SPENT, ENGINE_MISMATCH, VERIFIER_KAT_FAILED, ...) and every recovery reason (ENGINE_WALLET_MISMATCH, ...). New `settlementErrorView` has a unique title per code, never uses `e.message`, and treats look-alike objects as generic errors. 10ae1934 |
| C recovery outcomes | FIXED | ui-model-r1 "C recovery outcomes ..." (4 tests); web "C recovery: restore report" | Covers abandoned-watched, receipt-unbound, shield-event, journal-missing, journal-conflict. New `reconciliationItemView` and `restoreReportView` (canSpend is always false; journal lost/unknown warning; completeness flags per network). 10ae1934 |
| W5 (A detectRuntimeAsync) | FIXED | ui-model-r1 "W5: ..." (5 tests); web "W5: runtime probe" | `runtimeSupportView` returns `probe: 'hint' or 'active'`; a hint never marks WebAssembly or workers as supported. New async `probeRuntimeSupport` (blobWorker: true) never rejects. strict-csp is detected, with wasm-unsafe-eval and blob: guidance. 10ae1934 |
| W6S-10 / A note (bound activation) | FIXED | ui-model-r1 "W6S-10: ..." (2 tests) | Off chain 31337, `providerSelectionEntries` requires `activation.authenticated === true`. The legacy `evaluateActivation` decision shows as disabled with "not authenticated". 10ae1934 |
| No-forbidden-claims guard | KEPT | every new string goes through `say()`, plus BANNED_COPY scans in every new test | 10ae1934 |

Detail on W6-CRYPTO-04:
- `feeDisclosureView(..., {asOfBlock})` produces `asOfText` "Contract fees as of block N." and source text "Read from the contract at block N".
- An invalid or missing block gives "when quoted" (fail closed).
- The `caveats` read: "can change before your transaction is included", "up to 50%", "no deadline", "reports a fee difference".
- Reconcile `fee-discrepancy` is shown as a warning ("Included, fee differs"), also when status is confirmed but feeCheck is discrepancy.
- Web: the caveat is a visible "Fees can change" notice; the block and caveat are part of the ack-reset key.

Detail on RG-PRIV-01:
- `authorizationSummary.contacts` is the union of the capability services and the external parties in `visibleTo`, in EXTERNAL_PARTIES order.
- The external-services ack names the RPC provider, broadcaster, eligibility service (Proof of Innocence node), indexer, peer-to-peer network and proof-file host.
- The RAILGUN provider entry notes name the POI node and blinded commitments, the indexer and the proof-file host.
- `syncProgressView({alsoContacts})` names the services the balance scan contacts and the POI commitment upload.

Detail on W6S-07:
- `dormant.test.ts` scans every dependency field of apps/web/package.json (dependencies, dev, peer, optional, overrides incl. nested, resolutions, bundle(d)Dependencies).
- It also scans all apps/web code, tests, config and html outside the folder (about 700 files; includes scripts/, vite.config.ts, index.html), across import specifiers and all quoted strings.
- Matched patterns: `@ghostpay/settlement-*`, `@railgun-community/*`, `packages/settlement-*`, `settlement-(provider|railgun)`.
- The detector self-test plants offenders in a synthetic tree in tmpdir.

Detail on W6-04 / W6-13:
- `transactionStatusView({everSubmitted})` uses `lifecycleInvariantViolation` / `classifyRecord`.
- An abandoned-after-submit record, or one with unknown history, shows "Stopped waiting, still watched" (not terminal, warning).
- An inconsistent record shows "Record inconsistent" with "Checking the chain".
- `reconcileView.canAbandon` is true only when status is pending, state is submitted, abandonable is set, and evidence is no-receipt or reverted-replayable.
- `abandonReviewView` mirrors the provider rule (it refuses reverted-replayable for deposits), with these residual warnings and acks:
  - deposit: may-still-land, double-shield
  - spend: may-still-land, retry-same-funds, different-payment
  - reverted-replayable: replayable-by-anyone, retry-same-funds, different-payment
  - pre-submission: cancel
- The recovery checklist counts `watchedIntents`.
- Web: AbandonReview (confirm stays disabled until every ack is ticked, acks reset on change, no button when not allowed), ReconcileStatus ("Stop waiting…" only when canAbandon and a handler is given), and a TransactionStatus watched fixture.

Existing tests changed, each only where the behaviour change is the fix and each marked "R1" in the test:
- ui-model.testutil ENABLED gets `authenticated: true`.
- The "selectable with real approval" test now uses `evaluateBoundActivation` with a verifier.
- The fee test passes asOfBlock 1000 and expects "Read from the contract at block 1000".
- Ack id lists gain 'device-storage', and 'external-services' for the self-transfer because the RPC provider is in visibleTo. The external-services ack is now looked up by id.
- transactionStatusView "every state" passes a consistent everSubmitted.
- runtimeSupportView "ok" uses the active probe.
- Web: the ack count goes from 4 to 6, and the old test objects gain the `watchedText` / `probe` type fields.

FILES CHANGED (commit 10ae1934)
- New: packages/settlement-railgun/src/ui-model-errors.ts, ui-model-reconcile.ts, ui-model-r1.test.ts; apps/web/src/features/future/railgun-settlement/AbandonReview.tsx, RestoreReport.tsx, SettlementErrorNotice.tsx, railgunSettlementR1.test.tsx.
- Modified: ui-model.ts, ui-model-status.ts, ui-model-text.ts, ui-model.test.ts, ui-model-status.test.ts, ui-model.testutil.ts; FeeAuthorizationReview.tsx, RecoveryChecklist.tsx, RuntimeSupportNotice.tsx, SettlementStatus.tsx, dormant.test.ts, fixtures.testutil.ts, railgunSettlement.test.tsx, types.ts.
- New exports from the package index (no name collisions; tsc passed):
  - functions: settlementErrorView, reconcileView, abandonReviewView, reconciliationItemView, restoreReportView, probeRuntimeSupport
  - types: SettlementErrorView, ReconcileView, ReconcileViewInput, AbandonReviewView, AbandonReviewInput, AbandonKind, ReconciliationItemView, RestoreReportView, RuntimeProbe, RuntimeSupportOptions, RuntimeProbeInput, RecoveryChecklistOptions, FeeDisclosureOptions, AuthorizationAtRest
- New fields:
  - FeeDisclosureView: asOfText, caveats
  - AuthorizationSummary: contacts, atRest, atRestNote
  - RecoveryChecklistView: watchedText
  - RuntimeSupportView: probe
- New optional inputs: TransactionStatusInput.everSubmitted, SyncProgressInput.alsoContacts.
- The ui-model files take runtime imports only from settlement-provider, ./errors.js, ./recovery/errors.js and ./recovery/state.js. Recovery restore types are type-only imports, so neither viem nor external-pools is pulled in.

UNVERIFIED
- [UNVERIFIED] The "up to 50%" fee bound and "no deadline" are taken from the W6-CRYPTO-04 finding and settlement-railgun disclosures.ts TXT.governance. I did not re-read the RAILGUN contract source in this run.
- [UNVERIFIED] Tor Browser behaviour: TOR_NOTES were not changed and Tor Browser was not run.
- The blob: worker probe is checked only with the settlement-provider RUNTIME_PROFILES simulations, not in a real browser or under a real CSP.
- `providerSelectionEntries` still takes a sync `runtime` report. Its doc says to gate proving on `probeRuntimeSupport`, but entry selectability does not itself require the active probe.

BLOCKERS
- W6S-07, lean build profile: apps/web/scripts/localBuildProfile.mjs (its deferredPackage regex and stoppedProducts list) still does not list settlement-*. That file is outside my paths and is also touched by PRs #929 and #906, so this needs a coordinator follow-up. The own-folder guard covers the dependency and import side meanwhile.
- R1-F decisions cannot be written to settlement-railgun DEVIATIONS.md or README.md (not owned). They are recorded in the ui-model.ts header doc comment for the coordinator to copy.

OWNER DECISIONS NEEDED (conservative default implemented, recorded in the ui-model.ts header)
- R1-F-OBSERVER: Observer is not widened; atRest is rendered separately.
- R1-F-DEVICE-ACK: the device-storage ack is always required.
- R1-F-CONSENT: the consent covers the union of capability services and the visibleTo parties, including the RPC provider. This adds the external-services ack to self-submitted mock flows.
- R1-F-AUTH: unauthenticated activation is refused in the UI off chain 31337.
- R1-F-RUNTIME: a sync runtime report is a hint (fail closed until the active probe).
- R1-F-WATCHED: abandoned with unknown everSubmitted is treated as watched.
- R1-F-FEE-BLOCK: an invalid or missing block reads "when quoted" and the caveat is still shown.
- R1-F-ERRORS: error messages are never shown.
- W6-CRYPTO-01: whether to add payee-side acknowledgement of receipt is a product decision (disclosed; ACCEPTED-RESIDUAL).