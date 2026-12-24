TASK | R2 integration worker. Merge C2 (recovery) into AB2 (adapter + settlement-provider) in /home/user/wt/ab2, wire C2's new recovery exports into the adapter where C2's report asks for it, run full checks for both packages, fix integration failures with tests, commit locally.

SCOPE | Worktree /home/user/wt/ab2, branch nodata/quirky-franklin-vz6apa-ab2.
- Touched after the merge: packages/settlement-railgun/{src/provider.ts, src/testkit.testutil.ts, src/remediation-r2.test.ts, src/integration-r2.test.ts (new), README.md, DEVIATIONS.md, src/recovery/README.md (one pointer paragraph)}.
- Not touched: settlement-provider sources, ui-model*, apps/web, tools/railgun-qualification, package.json, package-lock.json. No new dependencies. Nothing pushed. No network, no chain.

RESULT | Integrated and green. Local commits on top of AB2's 463828ef and 5f263467:
- c8c71cce: `git merge --no-ff nodata/quirky-franklin-vz6apa-c2` (C2 fc7f5e21), message with both trailers. No textual conflicts, because C2 touched only src/recovery/**. Right after the merge the tree built, typechecked and passed 423/423 tests.
- bc00e754: integration wiring plus 5 red-first tests, with both trailers.

Semantic conflict found and fixed: AB2 and C2 each built the REG-4 "next inventory" their own way, and the two disagreed:
1. AB2's `recoveryBindings({previous})` put carried intents into `intents`. C2's `nextInventoryFrom(previous, bindings)` then refused with INVALID_INPUT, which is a dead end for the integrator.
2. When nothing was carried, AB2 inflated `journalRecordCount` to the recorded count. `nextInventoryFrom` then returned `complete` for a journal that had lost records, so the loss was hidden.
3. AB2's rule missed a journal that went backwards (S submitted, now only authorized): it reported `complete` and dropped the submitted copy. C2's rule keeps the submitted copy and marks the journal `lost`.

Fix: one builder, C2's. The bindings' live fields always describe the live journal, so the bindings can be passed as an `InventoryUpdate` unchanged. A new `nextInventory` field holds `nextInventoryFrom(previous, {...bindings, lastFullScan})`, and `journalCoverage` and `carriedForward` are taken from it.

The deposit gate's INVENTORY_INCOMPLETE now carries C2's `detail` (journal-lost or journal-behind). Its refusal condition is unchanged, and no security check was relaxed on either side. The testkit live harness now stores `nextInventory`. The journal-loss exit is tested end to end through the provider: refused (journal-lost) → restore → planJournalLossAcceptance → acceptJournalLoss(update = bindings) → restore → spend accepted → acceptance time carried on re-export.

EVIDENCE | All run in /home/user/wt/ab2. Logs in /tmp/claude-0/s/075276588083/scratchpad/int2/checks/.
- RED at merge commit c8c71cce: `npx vitest run src/integration-r2.test.ts --coverage=false` → 5 failed / 5. Log: /tmp/claude-0/s/075276588083/scratchpad/int2/red-int-r2.log. Reasons:
  - bindings have no chainId and no nextInventory.
  - count-only loss: journalRecordCount 1, expected 0 (inflated count).
  - rolled-back journal: journalCoverage "complete", carriedForward [] (expected lost / [S]).
  - deposit gate: "INVENTORY_INCOMPLETE/null", expected ".../journal-behind".
  - end-to-end exit: intents included the carried S and the count was 1.
- settlement-provider:

  | check | rc | time | result |
  |---|---|---|---|
  | build | 0 | 1.4s | |
  | typecheck | 0 | 2.0s | |
  | lint | 0 | 4.5s | |
  | npm test (vitest --coverage) | 0 | 2.1s | 16 files / 172 tests passed; coverage 99.18 / 98.48 / 98.5 / 99.88 |

- settlement-railgun:

  | check | rc | time | result |
  |---|---|---|---|
  | build | 0 | 7.9s | |
  | typecheck | 0 | 3.8s | includes ui-model* |
  | lint | 0 | 9.0s | |
  | npm test, final run at HEAD bc00e754 | 0 | 53.7s | 20 files / 428 tests passed (354 baseline + 37 AB2 + 32 C2 + 5 integration); coverage 98.11 / 95.27 / 99.65 / 99.91 (thresholds 95/90/95/95 unchanged) |

- `REQUIRE_SNARKJS=1 npx vitest run --coverage=false --reporter=verbose src/calldata.test.ts` → 21/21 passed, 1.4s. "W6-CRYPTO-09/W6S-05: real snarkjs groth16.verify ..." ✓ 291ms, not skipped.
- `node scripts/agent/package-map.mjs --check` → "PACKAGE_MAP.md is current." rc0.
- `bash scripts/scan-secrets.sh` → OK rc0, rerun after the commit so new files are tracked.
- `bash scripts/check-tx-origin.sh` → OK (40 files) rc0.
- The README-reading tests (remediation-r2, recovery remediation-r1/r2, integration-r2) were rerun after the last doc edit: 120/120 passed.

FINDINGS |
- medium (integration, FIXED in bc00e754): the AB2/C2 REG-4 mismatch described in RESULT. Combining them as each one's docs said could hide a lost or rolled-back journal (spend gate passes, so an in-flight spend could be paid twice) or dead-end with INVALID_INPUT. Evidence: red log above; tests "R2-INT REG-4: ..." ×3.
- info: the deposit gate still refuses only on journalBehind/unknownToJournal (AB2's design), not on a recorded loss alone. A count-only loss with nothing outstanding still blocks deposits through the sticky count until acceptJournalLoss.
- info: the provider does not surface the gate result's journalLossAcceptedAt. F2 should read it from the stored inventory.
- info (pre-existing, same in AB2 and C2): the journal is assumed to belong to this one deployment. Intents of another chain listed in `previous` and absent from this journal make the inventory `lost`.
- info, test change: AB2's "REG-4: recoveryBindings({ previous }) carries an in-flight spend forward ..." now reads the carried intent and count (2) from `nextInventory` instead of `intents` / `journalRecordCount`. This is the shape change of the fix; its security assertions (lost, carried [S], spend gate refuses) are unchanged. No test deleted.

UNVERIFIED |
- tools/railgun-qualification was not run or edited (D2 owns it). port-testkit.mjs:233 still builds the inventory from `recoveryBindings()` alone (the REG-4 anti-pattern); D2 must switch to `nextInventory`.
- C2's w6b PoCs (/tmp/claude-0/s/075276588083/scratchpad/c2-poc/) were not rerun on the integrated tree.
- No anvil run, no apps/web, no CI.
- C2's and AB2's own UNVERIFIED items still apply: fake ports only, the docs-4 inference, and the structuredClone one-read for nested intents.

BLOCKERS | none.

OWNER DECISIONS NEEDED |
1. All of AB2's 7 and C2's 5 decisions carry over unchanged. They are now also recorded in packages/settlement-railgun/DEVIATIONS.md (new section "R2 recovery module (worker C2) decisions, recorded at integration") because C2 could not edit that file.
2. R2-INT-REG-2: should a deposit also be refused on a recorded loss alone (journalCoverage lost, nothing outstanding)? The current answer is no; it is refused only while intents or records are missing.
3. R2-INT-REG-4: the bindings shape changed against AB2's unreleased R2 shape. This is breaking only inside the dormant package.

FILES CHANGED (integration commit bc00e754; plus the merge c8c71cce, which brings C2's src/recovery/** files) |
- packages/settlement-railgun/src/provider.ts
- packages/settlement-railgun/src/testkit.testutil.ts
- packages/settlement-railgun/src/remediation-r2.test.ts
- packages/settlement-railgun/src/integration-r2.test.ts (new)
- packages/settlement-railgun/README.md
- packages/settlement-railgun/DEVIATIONS.md
- packages/settlement-railgun/src/recovery/README.md

ID | STATUS | TEST (src/integration-r2.test.ts) | NOTE | COMMIT
R2-INT-REG-4 (bindings vs nextInventoryFrom) | FIXED | "R2-INT REG-4: the bindings are a nextInventoryFrom update as they are; with previous they carry that builder's result" | chainId added; live fields only; nextInventory; lastFullScan option | bc00e754
R2-INT-REG-4 (count-only loss) | FIXED | "R2-INT REG-4: a journal that lost only final records stays lost when its bindings go through nextInventoryFrom" | journalRecordCount = journal.length | bc00e754
R2-INT-REG-4 (rolled-back journal) | FIXED | "R2-INT REG-4: a journal that went backwards (submitted, now authorized) is lost; ..." | spend refused INVENTORY_INCOMPLETE/journal-lost | bc00e754
R2-INT-REG-2 (deposit gate detail) | FIXED | "R2-INT REG-2: the deposit gate's INVENTORY_INCOMPLETE carries the recovery detail ..." | journal-behind, then journal-lost | bc00e754
R2-INT-REG-2 (exit end to end) | FIXED | "R2-INT REG-2: lost journal -> spend refused (journal-lost) -> restore -> acceptJournalLoss(update = bindings) -> restore -> spend passes" | journalLossAcceptedAt carried | bc00e754
C2 follow-up "adapter README must use nextInventoryFrom" | FIXED | — | README "R2 integration" section and code example; recovery README pointer | bc00e754
C2 follow-up "consider gating deposits on INVENTORY_INCOMPLETE" | ALREADY (AB2) + detail added | deposit-gate test | owner decision 2 | bc00e754
AB2 rows (20 + docs 1-4) and C2 rows (9) | as in their reports | unchanged, all green after the merge | — | 463828ef, 5f263467, fc7f5e21

FINAL API (vs b6de12eb, for F2 and D2) |

@ghostpay/settlement-provider (AB2, unchanged by the integration):
- `interface JournalPayloadContext { readonly intentDigest: string; readonly version: number; readonly state: SettlementState }`
- `type JournalPayloadSource = Uint8Array | ((ctx: JournalPayloadContext) => Uint8Array | Promise<Uint8Array>)`
- `SettlementGuard.advance(intentDigest, expectedVersion, to, payload: JournalPayloadSource, opts?)`
- `SettlementGuard.advanceTo(intentDigest, expectedVersion, to, payload: JournalPayloadSource, opts?)` (the function is called once per step)
- `SettlementGuard.release(intentDigest, expectedVersion, payload?: JournalPayloadSource)`
- NEW `SettlementGuard.reseal(intentDigest, expectedVersion, payload: JournalPayloadSource): Promise<JournalRecord>`
- `AbandonEvidence.searchIncomplete?: true`

@ghostpay/settlement-railgun adapter (AB2, plus the integration changes marked [INT]):
- `ReconcileResult.acknowledgedAbandonable?: true`
- `AbandonRequest { intentDigest; txHashes?; userAcknowledged: true; acknowledgeIncompleteSearch?: true }`; `abandon(q)`
- `ReleaseRequest { intentDigest; userAcknowledged: true }`; NEW `release(q): Promise<ReconcileResult>`
- `JournalRepairRequest { intentDigest; userAcknowledged: true }`; `JournalRepairResult { intentDigest; journalVersion; repaired }`; NEW `repairJournalPayload(q)`
- `RailgunJournalGuard { advanceTo(...) }`; NEW `journalGuard()`. Pass it to recovery `applyReconciliation`.
- [INT] `interface RecoveryBindingsOptions { readonly previous?: VerifiedRailgunInventory | null; readonly lastFullScan?: { readonly block: number; readonly at: number } | null }`
- [INT] `recoveryBindings(opts?): Promise<RailgunRecoveryBindings>`. The result type `RailgunRecoveryBindings` has:
  - `readonly chainId: number` [INT, new]
  - `readonly journal: readonly JournalView[]`
  - `readonly journalRecordCount: number`: `journal.length`, live only [INT; AB2's inflated count reverted]
  - `readonly intents: readonly InventoryIntent[]`: live non-final records only [INT; carried intents moved out]
  - `readonly railgunProxies: Readonly<Record<number, string>>`
  - `readonly minConfirmations: Readonly<Record<number, number>>`
  - `readonly ownActivity: { firstBlock; lastBlock } | null`
  - `readonly journalCoverage: JournalCoverage`: taken from nextInventory; 'complete' without previous
  - `readonly carriedForward: readonly string[]`: sorted; previous intents kept in their previous state
  - `readonly nextInventory: RailgunRecoveryInventory | null` [INT, new]: `nextInventoryFrom(previous, {...bindings, lastFullScan})`; null without previous; built, not verified
- `recoveryBindings` errors:
  - INVALID_INPUT: non-object opts; previous not decoded; lastFullScan without previous; invalid lastFullScan; previous does not list the deployment chain.
  - ENGINE_MISMATCH: previous belongs to another wallet.
- [INT] Deposit gate: `RailgunRecoveryError` INVENTORY_INCOMPLETE with `detail` 'journal-lost' | 'journal-behind'. Spend gate details pass through unchanged.
- `railgunContentIntent(intent)`; `DeploymentCheck.feeFromBlock: bigint`.
- chain.ts: `MAX_LOGS_PER_CALL = 10_000`, `MAX_LOG_CALLS = 64`, `NULLIFIED_TOPIC`, `TransactEffects`, `transactEffects(logs, proxy)`. `readLogs` returns null on a dense or over-budget range.
- AB2 behaviour changes still apply: content keys differ for records written before R2; options snapshot and factory INVALID_INPUT checks; deposits gated when recoveryState is set; RPC_UNAVAILABLE on a moving head; a hashless reconcile uses the recorded hash; TXT.rpcPreSubmit and TXT.recipientSeesSender; visibleTo additions.

Recovery module (C2, additive; re-exported from the package root):
- `RECOVERY_DETAILS`, `type RecoveryDetail`, `RailgunRecoveryError.detail: RecoveryDetail | null`, `recoveryFail(reason, message, detail?)`.
- `DEFAULT_MAX_BACKUP_AGE_SECONDS = 7_776_000`; `DEFAULT_SPEND_SAFEGUARD_POLICY` gains `maxBackupAgeSeconds`. An omitted value now means 90 days, no longer "no limit".
- `SpendSafeguardResult.journalLossAcceptedAt?: number | null`; `RailgunRecoveryInventory.journalLossAcceptedAt?: number | null`.
- `isRestoreReport(v)`.
- `InventoryUpdate`; `nextInventoryFrom(previous, update)`.
- `JournalLossPlan`; `planJournalLossAcceptance(report, journal)`.
- `JournalLossAcceptance`; `acceptJournalLoss({ report, update, userAcknowledged: true, acknowledgeReplayable?: true, now })`.
- Restore session wire format is now v2. v1 is still read but never replayed; any other version gives SESSION_CORRUPT.
- Behaviour changes: gate message "no scan start is known for this chain" (scan-start-unknown); unbindable receipts are unresolved, never conflict or failed.

For F2:
- Surface release, repairJournalPayload and acknowledgeIncompleteSearch with the disclosure texts.
- Map each `RECOVERY_DETAILS` key to a text and a next action. Journal-lost leads to restore + planJournalLossAcceptance (show the untracked and replayable lists) + acceptJournalLoss (a second acknowledgement for replayable spends, with the double-pay disclosure).
- Show journalLossAcceptedAt from the stored inventory; use a non-success tone for a lost-coverage restore report.

For D2:
- port-testkit.mjs must store `provider.recoveryBindings({ previous, lastFullScan }).nextInventory` (decoded) instead of building from bindings.
- REG-4 harness check: vault inventory with an in-flight spend, journal wiped, deposit, re-export; the spend gate must refuse with journal-lost.
- REG-5 payee check without the payeeActivity oracle: expect SCAN_INCOMPLETE / scan-start-above-plan until a restore scan.
- port-recovery-e2e's use of `recoveryBindings()` for restore inputs stays valid.