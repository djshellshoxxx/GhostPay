# GP-SYSTEM-INVARIANTS-B — Specialist Correctness Resolution

Worker: `GP-SYSTEM-INVARIANTS-B` (specialist reasoning). Consumer: Antigravity (`GP-SYSTEM-INVARIANTS-A`) and the PR owners named per finding.
This document is a specification. It changes no production code, test, harness or model file. Nothing here was merged, deployed or run against live RPC or real funds.

## 0. Source identity, inputs and method

| Item | Value |
|---|---|
| Base (`origin/main` at handoff) | `e0ddf7598fdadd266a674d96f9126107174cbea1` |
| Current `origin/main` | `1366f40c47fc4d61b10b6eb48916d1d34b628e5f` (differs from base only in `.claude/settings.json`) |
| Mission branch / head read | `test/gp-system-invariants-a` @ `322aea16d0f55081ab2a32462120c73a9388ad2c` (draft PR #925) |
| This branch | `nodata/eloquent-fermat-buu9nz` (mission head + this worker's commits only) |
| Production files cited | 13 files byte-identical between mission head and current `origin/main` (blob compare of `sweepAttemptJournal.ts`, `state.tsx`, `Sweep.tsx`, `payExec.ts`, `wallet.ts`, `txGuard.ts`, `keyVault.ts`, `session.ts`, `receipts.ts`, `ReceiptPanel.tsx`, `attemptStatus.ts`, `scanClient.ts`, `duplicateAttemptJournal.ts`). Line numbers below refer to that content. |
| Inputs | `FABLE_HANDOFF.md`, `evidence/FABLE-P1.md` … `FABLE-P6.md`, model under `apps/web/src/test/system-invariants/model/`. Handoff judged complete and current; no corrected handoff needed. |

Counterexample reproduction in this container (2026-12-09, Node `v22.23.5`): `npm ci --ignore-scripts && npm run build:libs` exit 0, then
`cd apps/web && npx vitest run src/test/system-invariants/interleavings.test.ts --coverage=false` → 11/11 tests pass. Each probe asserts the current defective or limited behaviour, so "pass" means "counterexample reproduced".

Method: one specialist reasoning pass per finding (bounded reads of the cited ranges, no repository-wide scan), then coordinator verification of every load-bearing code claim at `file:line` before inclusion, then integration and the model review in §3. Not done here: production edits, full suite, fuzz or stress campaigns, Foundry/Anvil runs, peer-PR inspection (pre-audited in the handoff).

Decision vocabulary: `FIX_BEFORE_BETA` (repair required before the testnet beta gate), `ACCEPT_DOCUMENTED_LIMIT` (ship with the exact wording given), `POLICY_CLARIFICATION_NEEDED` (owner decides; the fail-closed default stated here ships meanwhile).

## 1. Summary

| Finding | Severity | Decision | Owner route | Acceptance flip |
|---|---|---|---|---|
| _filled per finding below_ | | | | |

## 2. Findings

_Sections FABLE-P1 … FABLE-P6 follow in priority order._

<!-- FINDINGS -->

## 3. Preliminary model review — targeted corrections

Scope: `SYSTEM_MODEL.md`, `INVARIANTS.md`, `model/{types,transitions,invariants}.ts`. Corrections only; the model is not rebuilt. Each item names the gap class requested by the mission.

| ID | Gap class | Evidence | Correction for Antigravity | Linked |
|---|---|---|---|---|
| MR-01 | Circular verification; missing uncertainty state | `resolve_attempt_outcome` takes `outcome` and `canonicalBlockMatches` from the driver (`transitions.ts:666-686`); `INV-15` (`invariants.ts:256-264`) re-checks that same flag, so a wrong outcome classification (the `INV-C03` class) can never be detected. | Add a pure reference classifier over an abstract per-nonce chain view `{orig, repl[], latestNonce, providerLagging}` implementing the FABLE-P5 truth table, including the competing-replacement state. Drive production `resolveAttempt` with RPC fixtures generated from the same view and assert equality (differential test). Keep the input-driven action only for downstream-transition unit tests. | FABLE-P5 |
| MR-02 | Unrealistic persistence and atomicity | The model is one linearizable global state; `begin_sweep` writes and broadcasts in one step (`transitions.ts:824-877`); `crash_and_restart` keeps every sweep lock (`transitions.ts:923-962`); `SYSTEM_MODEL.md` §2 calls them "durable `localStorage` sweep locks". Browsers keep per-process `localStorage` caches with no storage mutex and flush writes to disk lazily, so cross-tab admission is not linearizable and very recent writes can be lost on a browser or OS crash (engine-specific timing unverified). | Model every `localStorage`-backed store (sweep journal, local scan checkpoint, attempt mirror) as `shared` plus a per-tab `cache`, with an explicit `sync_tab_cache(tab)` action and `crash_and_restart({ dropUnflushedLocalStorage })`. Model only IndexedDB transactions committed with `durability: 'strict'` under a Web Lock as linearizable and crash-durable. Restate `INV-20` and the `SYSTEM_MODEL.md` crash row accordingly. | FABLE-P1, FABLE-P6 |
| MR-03 | Missing financial (duplicate-effect) invariant | No state-level check of "at most one unresolved sweep lock per `(chainId, owner)`"; `begin_sweep` looks up the caller-supplied `action.key` (`transitions.ts:832`), so two keys for one owner are admitted. | Derive the key inside the transition as `${chainId}:${owner.toLowerCase()}`; add the FABLE-P1 admission invariant as a state check (replacement exception: direct, same nonce, `unknown-after-handoff`, at most 3 `otherHashes`); add mutant `disableSweepAdmissionCheck`. | FABLE-P1 |
| MR-04 | Missing states; invalid (over-atomic) transition | `SweepLockStatus` (`types.ts:160-167`) has no pre-handoff durable state; `begin_sweep` is one atomic write+broadcast. A crash between durable admission and handoff cannot be represented. | Split into admit → handoff → resolve actions with the FABLE-P1 states; a crash between admit and handoff leaves a blocking record that only chain evidence or confirmed review clears. | FABLE-P1 |
| MR-05 | Uncertainty lost across crash | `providerInvoked` is carried through `crash_and_restart` (`transitions.ts:923-944`) and gates `remove_unsent_attempt` (`transitions.ts:604-616`); production cannot observe after a reload whether the wallet received or approved the request. | On crash set every surviving `status: 'unknown'` record to `providerInvoked: true` (uncertain is treated as invoked), so only a confirmed `clear_attempt` removes it; `INV-12`/`INV-13` then cover the case. | INV-09/12/13 |
| MR-06 | False negatives (durability) | `INV-11` (`invariants.ts:213-223`) and `INV-14` (`invariants.ts:242-254`) exempt every record on crash; `INV-20` (`invariants.ts:311-319`) only checks the vault. | Narrow both exemptions to records with `prev.unsavedReturnedHash === true`; extend `INV-20` to committed attempts, observations and links, receipts, scanner checkpoint and (subject to MR-02) sweep locks. | — |
| MR-07 | Cross-session authorization invariant weaker than the transition | `INV-08` (`invariants.ts:176-189`) checks only clock bounds; it does not re-check approval id, revision, `aborted`, mount/presentation or chain match that `isApprovalValid` enforces (`transitions.ts:81-92`). No mutation toggle removes the revision check, so that regression passes every invariant. | `INV-08` must independently assert `appr.id === action.approvalId`, `appr.revision === prev.walletAuth.revision`, `!appr.aborted`, `mounted && presentationAllowed`, and `connectedChainId === invoice.chainId`; add mutant `disableApprovalRevisionBinding`. | — |
| MR-08 | Missing states; transition differs from production | `ModelScannerState` (`types.ts:141-146`) has no retry pin, resume flag, `finalizedThrough` or vault-readability (`LATE-M1`); `scan_page` refuses to move when `nextBlock < persistenceFloor` (`transitions.ts:715`), whereas production clamps `next` to `retryHeight` then up to `floor` (`scanClient.ts:797-798`). No invariant ties the checkpoint to unresolved quarantined observations. | Add the fields and an exact reference of `persistable`; add the FABLE-P6 checkpoint invariant. | FABLE-P6 |
| MR-09 | Over-atomic transition | `unlock_vault` (`transitions.ts:275-306`) is one step, so the scrypt window of `INV-C07` is unrepresentable. | Split into `unlock_vault_begin` (snapshot record) and `unlock_vault_finish`, allowing cross-tab `delete_vault` or replacement in between; add the FABLE-P3 invariant. | FABLE-P3 |
| MR-10 | Missing receipt-evidence invariants | `issue_bound_receipt` (`transitions.ts:784-822`) does not require `obs.linkedInvoiceDigest === inv.digest` and keys receipts by `${digest}:${txHash}`; `reorg_from` (`transitions.ts:725-748`) tombstones observations but never flags receipts; `INV-18` (`invariants.ts:286-299`) checks terms only; expiry uses wall clock (`transitions.ts:799-802`). | Per FABLE-P4: expiry basis and late-acceptance rule; one `txHash` binds at most one invoice digest across receipts; receipts whose settlement observation is tombstoned are flagged (model-only `evidenceInvalidated`) and never presented as valid. | FABLE-P4 |
| MR-11 | Missing financial conservation | `begin_payment_attempt` carries only `txDigest` (`types.ts:236-245`); sweeps carry no amounts, so the `INV-C02` calldata-guard gap and relayer-fee bounds are invisible to the model. | Add `{recipient, token, gross, fee, bufferWei, quotePreparedAtMs}` to payment actions and `{destination, gross, relayerFee, quotedMaxFee}` to sweeps; invariants: broadcast terms equal reviewed terms, relayer fee at most the quoted maximum, destination receives gross minus fee, buffer quote age below TTL at broadcast. | FABLE-P2 |
| MR-12 | False-positive risk | `INVARIANTS.md` states `INV-10` per `(chainId, account, actionKey)`; the check is global by `actionKey` (`invariants.ts:205-211`). | Compare the triple, or document that production `actionKey` already embeds chain and account (cite where). | — |
| MR-13 | Self-referential check | `INV-09` (`invariants.ts:191-198`) checks ordering inside the model's own effect list, which proves model self-consistency only. | Keep, label as model self-consistency; production evidence is the multi-tab barrier test (`interleavings.test.ts:82-131`) and the attempt-journal tests. | — |
| MR-14 | Probe does not exercise production admission | `INV-C08` (`interleavings.test.ts:389-409`) calls `readSweepAttempts`/`writeSweepAttempt` on an emulated lagging mirror; it never calls `beginSweepAttempt` (`state.tsx`) or the `Sweep.tsx` flow, so it demonstrates the harness property, not production behaviour. | After the FABLE-P1 repair the acceptance probe must drive the production admission API from two simulated tabs sharing one lock manager and one IndexedDB. | FABLE-P1 |

## 4. Implementation instructions for Antigravity

_Filled after all findings._

## 5. Acceptance criteria

_Filled after all findings._

## 6. Unresolved owner decisions

_Filled after all findings._

## 7. Remaining risks and external limitations

_Filled after all findings._
