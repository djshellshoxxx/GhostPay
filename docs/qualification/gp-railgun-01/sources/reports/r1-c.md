TASK: GP-RAILGUN-01 R1 fix worker C. Fix every wp-C finding plus the C extras (D2, D3, A finding 3 / W6-04) in packages/settlement-railgun/src/recovery/**.
SCOPE: worktree /home/user/wt/fix-c, branch nodata/quirky-franklin-vz6apa-fix-c (based on fix-a 83af3d8a). Only src/recovery/** changed. Not pushed, nothing forced. /home/user/ghostpay was touched only by the worktree add. fix-b was read only (git log / grep / grep for export names; B has made no recovery changes and has no export-name collisions).
RESULT: all 10 wp-C ids and the 3 extras handled. 2 local commits:
- cdf1ddb9 fix(settlement-railgun/recovery): R1 remediation of work package C
- 8d714535 docs: R1-W6-03 sender-binding residual
Both carry the Co-Authored-By and Claude-Session trailers. Every check passes.

EVIDENCE (logs in /tmp/claude-0/s/075276588083/scratchpad/):
- RED (TDD), before any implementation: `npx vitest run src/recovery/remediation-r1.test.ts --coverage=false` against the pre-R1 sources → 41 tests, 40 failed / 1 passed (the helper sanity test). Log: fixc-red.log.
- GREEN, R1 file alone: 46/46 passed, 2.9s. Log: fixc-green-r1.log. The 41 red tests plus 5 tests added after implementation (format and validation coverage, so not red-first). 3 of the red tests changed expectation during green; see "Tests changed" below.
- `npm run build -w @ghostpay/settlement-railgun` → exit 0, 7.6s (fixc-build.log)
- `npm run typecheck -w @ghostpay/settlement-railgun` → exit 0, 3.5s (fixc-typecheck.log)
- `npm run lint -w @ghostpay/settlement-railgun` → exit 0, 0 problems, 6.8s (fixc-lint.log)
- `npx vitest run --coverage` (packages/settlement-railgun) → exit 0, 14 files, 245/245 passed, 49.2s (fixc-test.log)
  - Coverage: All 98.9 / 96.91 / 99.5 / 99.93 (stmts / branch / funcs / lines); src/recovery 98.59 / 97.57 / 100 / 100. Thresholds 95/90/95/95 met.
  - Baseline was 13 files, 199/199, 50.73s; coverage 98.84 / 96.53 / 99.42 / 99.92; recovery 98.3 / 96.98 / 100 / 100.
- Repo checks, run after the commits:
  - `node scripts/agent/package-map.mjs --check` → exit 0, "PACKAGE_MAP.md is current." (0.04s)
  - `bash scripts/scan-secrets.sh` → exit 0, "OK: no committed env files or key material found." (0.1s)
  - `bash scripts/check-tx-origin.sh` → exit 0, "OK: no tx.origin in 40 Solidity source file(s)." (0.06s)
- Skipped: nothing in scope. The D qualification harness (tools/railgun-qualification) was not run; it is D's and needs anvil.

| ID | STATUS | TEST (remediation-r1.test.ts unless noted) | NOTE |
|---|---|---|---|
| RG-REC-01 | FIXED + ACCEPTED-RESIDUAL (rollback sub-claim) | 8 tests named "RG-REC-01: …"; W6-03 property test | `not-sent` needs the live `journal` arg holding the intent before submission; the snapshot state alone gives `journal-missing` (unresolved). Intents with tx hash or nullifiers go to chain evidence. New `journalRecordCount` (inventory, gate, restore). The gate cross-checks journal and inventory both ways (`unknownToJournal`). Restore coverage becomes `lost` unless the journal covers the inventory (sticky). Residual R1-RG-REC-01: a rollback is detected only while the session store survives. |
| RG-REC-03 | FIXED | 5 tests "RG-REC-03: …"; safeguards.test, restore.test assessLocalState | New backup.ts: `confirmRailgunBackup` (derives via the port), WeakSet-branded `VerifiedBackupConfirmation`, `encode/decodeBackupConfirmation` (tag `ghostpay.railgun-backup-confirmation/v1`). The restore report carries `backupConfirmation`. Gate refuses plain objects; optional `policy.maxBackupAgeSeconds`. `LocalEngineState.walletFingerprint?` is new; ENGINE_WALLET_MISMATCH in the gate and after the restore scan; enginesHold and assessLocalState check it. |
| RG-REC-04 | FIXED | 5 tests "RG-REC-04 …" (F3a, F3b, restore and gate lower bound) | `LocalEngineState.scannedFromBlock?`; `engineCovers()`. Restore skip/resume/idempotence and the post-scan check require it ≤ plan start, else SCAN_INCOMPLETE. The gate requires the same. |
| D2 | FIXED | "D2: without a recorded first-activity block…", "RG-REC-04: …(F3a)" | Chain `firstActivityBlock?`; `effectiveFirstActivity`. The creation block is used only when firstActivity is recorded and creation ≤ min(firstActivity, includedBlocks). Otherwise the deployment block, with flag `first-activity-unknown` / `creation-block-after-activity` / `creation-block-missing`. |
| RG-REC-05 | FIXED | 2 tests "RG-REC-05: …" on a real InMemoryIntentJournal + SettlementGuard | `applyReconciliation(guard, record, rec)` → `advanceTo` (reconciled:true for chain outcomes only). Never abandons a submitted record. Re-applying is a no-op. restore.test e2e uses it. |
| RG-REC-06 | FIXED | "RG-REC-06: … (F7a)", "(F7b)", "Shield lookup" | Intents without reconcilable evidence no longer refuse the restore: the scan runs, the intent stays unresolved, spend stays blocked. Intent `npk?`, `txKeccak?`. Deposits are bound via proxy target + calldata keccak + proxy Shield commitment npk. Optional `port.findShieldTransaction(chainId, npk, planStart)` gives evidence `shield-event`. |
| D3 | FIXED | "D3: …" x4 (real anvil-capture shield and transfer receipts) | `ReceiptEvidence` gains optional `to`/`input`/`logs`. Without them nothing is attributed. Malformed fields → CHAIN_READ_FAILED. |
| W6-03 (restore side) | FIXED + residual R1-W6-03 | 5 tests "W6-03 …" incl. property (seed 0xc0de, 300 runs) | Only bound tx count: recorded hash, the single nullifier-spending tx (`NullifierEvidence.txHash?`), or the shield lookup. Foreign or unbound receipts → `receipt-unbound`, never failed. Own reverted spend → unresolved (replayable). Own reverted deposit → failed at depth. Mismatched effect, partial spend, or spent by an unbound or multiple tx → conflict. Residual: no sender check (the inventory has no authorizing address). |
| W6-10 (restore side) | FIXED | 2 tests "W6-10: …" | `minConfirmations?: number \| Record<chainId, n>`, 1..10000, ≥ A's MIN_PUBLIC_TESTNET_CONFIRMATIONS (12) off 31337. Must cover every inventory chain. INVALID_INPUT before any scan. Default 12 (not lowered). Same depth for success and reverted. |
| RG-PRIV-03 | ACCEPTED-RESIDUAL | "RG-PRIV-03: … (pinned)" | Session key and fingerprint stay derivable from the public 0zk address. A keyed fingerprint needs a vault secret in the API plus a format change: owner decision. Documented in the README. |
| RG-PRIV-04 | FIXED | "RG-PRIV-04: gate and restore messages are fixed text" | Every recovery message touched is fixed text, with no digits, chain ids, counts or blocks. Rule added to the errors.ts @security doc and the README. |
| RG-INFO-01 | FIXED (C part) | "RG-INFO-01: …" | encodeInventory refuses output > MAX_INVENTORY_BYTES. The seal/open AAD part is B's (provider.ts); not touched. |
| A finding 3 / W6-04 | FIXED | 3 tests "W6-04: …" | Inventory accepts abandoned + everSubmitted (uses A's `lifecycleInvariantViolation`). Restore outcome `abandoned-watched` (final, no move). Gate does not block and returns `watchedIntents`. `intentClass()` exported. |

FINDINGS:
- New outcome `abandoned-watched`. New evidence values `receipt-unbound`, `shield-event`, `journal-missing`, `journal-conflict`.
- Restore phase stays `reconciling` while a journal record that may be on chain is missing from the inventory; it is listed in `unresolved`.
- Gate order is now: UNVERIFIED > BACKUP > INCOMPLETE > RESTORE_REQUIRED > ENGINE_WALLET_MISMATCH > UNRECONCILED (inconsistent records count) > SCAN_INCOMPLETE (incl. lower bound) > SCAN_STALE.
- Design choice: a deposit whose calldata matches but whose Shield npk differs is `conflict`, not unbound (calldata keccak is a binding). 3 red-phase expectations in my own new file were changed to match: F7b second case, D3 npk case, and the legacy spend evidence `nullifiers-spent`.

UNVERIFIED:
- [UNVERIFIED] Real upstream engine exposure of `scannedFromBlock` (creation block / treeScannedHeights) and of the engine wallet address for `walletFingerprint`. Fake port only.
- [UNVERIFIED] The D harness (port.mjs, port-recovery-e2e.mjs) will now fail several checks until D updates it (no R1 local fields; receipts without to/input/logs; plain confirmation objects; step 5b approve-receipt deposit). Not run.

BLOCKERS: none.

OWNER DECISIONS NEEDED (recorded as R1 entries in src/recovery/README.md "R1 remediation decisions"; the package DEVIATIONS.md is outside my path and was not edited):
- R1-RG-REC-01 rollback after session-store loss (needs a remote or user-held counter).
- Gate F1b (empty journal + all-final inventory) is caught only via `journalRecordCount`.
- No path out of the sticky `journalCoverage: lost`, which now also covers a restore without `journal`.
- `journal-missing` and unresolved intents block with no time limit.
- R1-RG-REC-03 no default backup age.
- R1-RG-PRIV-03 keyed fingerprint.
- R1-W6-03 sender binding; and a spend that reverted with unspent nullifiers stays unresolved until an abandon rule is approved.
- R1-W6-04 the UI must surface watched intents.
- Adding the backup-confirmation record to the shipped backup/export format needs owner approval (same rule as the inventory).

TESTS CHANGED BECAUSE THE BEHAVIOUR CHANGE IS THE FIX:
- restore.test.ts:
  - setup now passes railgunProxies; SUBMITTED = spendIntent(5) with txKeccak; receipts now carry to/input/logs (W6-03).
  - assessLocalState now needs fingerprint + lower bound; cases added (RG-REC-03/04).
  - "refuses … incomplete": the 84532 + minConf 3 case is now INVALID_INPUT (W6-10); the unreconcilable intent no longer refuses and stays reconciling (RG-REC-06).
  - "spent nullifiers without a receipt count as inclusion" now requires a bound spending tx; unknown spender → unresolved (W6-03).
  - "reverted … reconciles to failed": the spend case is now unresolved, the deposit case is failed (W6-03).
  - "contradictory evidence" case b needs a known foreign spender; an unknown spender is now unresolved (W6-03).
  - "never left the device" needs the live journal; without it → journal-missing (RG-REC-01).
  - e2e uses a branded confirmation, journal + applyReconciliation and journalRecordCount (RG-REC-01/03/05).
  - Malformed-evidence and argument-validation lists were extended.
- safeguards.test.ts:
  - The input helper uses confirmRailgunBackup and local state with walletFingerprint and scannedFromBlock.
  - pendingInInventory needs its journal entry.
  - The missing-creation-block test needs scannedFromBlock 0.
  - Scan cases use the L() helper.
  - The property test gained ownWallet and scannedFrom.
- inventory.test.ts: the golden wire layout now uses a chain without firstActivityBlock. The golden bytes are unchanged; baseInput now sets firstActivityBlock.
- recovery.edge.test.ts: the deployment-table gate test needs a branded confirmation and the R1 local fields; the export list was extended.
- recovery.testutil.ts:
  - baseInput gains firstActivityBlock:100.
  - FakeRestorePort reports the R1 fields, re-creates a foreign or above-start engine wallet, and has `reportsR1Fields` and `spentBy`.
  - New receipt/log/intent builders and FakeRestorePortWithShieldLookup.

BREAKING / FORMAT CHANGES:
- Inventory v1 (format):
  - New optional fields: journalRecordCount, chain firstActivityBlock, intent txKeccak, intent npk. They are omitted when default, so pre-R1 bytes are unchanged and old inventories decode with conservative defaults.
  - Effect on old inventories: they scan from the deployment block, and their pending intents never bind receipts (they stay unresolved until re-exported with txKeccak).
  - Forward-compat break: pre-R1 decoders refuse inventories that carry R1 fields or abandoned + everSubmitted.
- Restore session v1: new evidence/outcome values. Pre-R1 code would treat such sessions as SESSION_CORRUPT.
- New record: backup-confirmation envelope v1.
- Runtime refusals:
  - The gate refuses unbranded confirmations and local state without walletFingerprint or scannedFromBlock.
  - Restore throws ENGINE_WALLET_MISMATCH for adapters that do not report walletFingerprint.
  - A numeric minConfirmations < 12 on a public chain is INVALID_INPUT.
  - A restore without `journal` writes journalCoverage 'lost' (sticky).
- Type unions widened (exhaustive switches in consumers need new cases):
  - ReconciliationEvidence, ReconciliationOutcome, CompletenessFlag (`first-activity-unknown`).
  - CompletenessReport gains required output fields: unknownToJournal, journalBehind, watched.
  - RestoreArgs.minConfirmations is widened to number | Record.
- Everything else is additive optional: RestoreArgs journal / railgunProxies; RestoreReport journalCoverage / backupConfirmation; SpendSafeguardInput journalRecordCount; policy maxBackupAgeSeconds; SpendSafeguardResult watchedIntents; LocalEngineState walletFingerprint / scannedFromBlock; ReceiptEvidence to / input / logs; NullifierEvidence txHash; port findShieldTransaction.
- All existing index.ts exports are kept.
- New exports:
  - backup: confirmRailgunBackup, encode/decodeBackupConfirmation, isVerifiedBackupConfirmation, BACKUP_CONFIRMATION_FORMAT_TAG, type VerifiedBackupConfirmation
  - restore: applyReconciliation, type ReceiptLog
  - state: engineCovers
  - inventory: effectiveFirstActivity, intentClass, type IntentClass, checkJournalView, MAX_TX_DIGESTS_PER_INTENT, MAX_JOURNAL_VIEW

INTEGRATION NOTES:
- B:
  - Pass the restore journal = `IntentJournalPort.list()` mapped to {intentDigest, state, everSubmitted}.
  - Pass railgunProxies {chainId: deployment.proxy} and minConfirmations {chainId: deployment.minConfirmations}.
  - Record intent txKeccak (and npk for deposits) when building inventories, plus journalRecordCount = list().length.
  - Gate: pass a branded confirmation (confirmRailgunBackup or report.backupConfirmation), journalRecordCount, and openJournal = list() records (or re-export after release).
  - Apply reconciliations with applyReconciliation.
  - The seal/open AAD (RG-INFO-01a) is B's.
- D:
  - port.readLocalState must return walletFingerprint (railgunWalletFingerprint of the engine 0zk address) and scannedFromBlock (engine creation block).
  - port.receipt must return to, input (eth_getTransactionByHash) and logs.
  - nullifierStatus should return txHash from the Nullified log.
  - Optional findShieldTransaction.
  - scan must create the engine wallet at or below fromBlock.
  - Update the e2e expectations (approve-receipt deposit → receipt-unbound; reverted spend → unresolved; not-sent needs the journal).
- F: show the new outcomes and evidence (abandoned-watched, receipt-unbound, shield-event, journal-missing, journal-conflict), the ENGINE_WALLET_MISMATCH reason, and watchedIntents.

FILES CHANGED (all under /home/user/wt/fix-c/packages/settlement-railgun/src/recovery/):
- New: backup.ts, remediation-r1.test.ts
- Modified: README.md, codec.ts (shapeRecord), errors.ts, index.ts, inventory.ts, restore.ts, safeguards.ts, state.ts, recovery.testutil.ts, restore.test.ts, safeguards.test.ts, inventory.test.ts, recovery.edge.test.ts
- Total: 15 files, about +1.1k / −0.27k lines.