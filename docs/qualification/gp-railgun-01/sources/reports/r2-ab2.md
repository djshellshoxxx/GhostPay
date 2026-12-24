TASK | R2 worker AB2: fix every wp2-AB2.json entry (20) plus docs items 1-4 in settlement-provider and settlement-railgun (excluding recovery/** and ui-model*). Run the full checks and commit locally.

SCOPE (owned paths touched) | packages/settlement-provider/{README.md, DEVIATIONS.md, src/journal.ts, src/lifecycle.ts, src/remediation-r2.test.ts (new)}; packages/settlement-railgun/{README.md, DEVIATIONS.md, src/chain.ts, src/deployment.ts, src/disclosures.ts, src/provider.ts, src/testkit.testutil.ts, src/core.test.ts, src/fuzz.test.ts, src/remediation-r2.test.ts (new)}. Not touched: src/recovery/**, src/ui-model*, package.json, package-lock.json. No new deps.

RESULT | All 20 AB2 entries and docs 1-4 are FIXED, some with disclosed residuals. Every check is green. 2 local commits on branch nodata/quirky-franklin-vz6apa-ab2 (worktree /home/user/wt/ab2, base b6de12eb):
- 463828efa7c532a94b9e1f6bad6d8ac975a1fd67 settlement-provider
- 5f2634677e3f89a97845673f2b516375b2381b0a settlement-railgun
Nothing pushed.

EVIDENCE (all run in /home/user/wt/ab2; logs in /tmp/claude-0/s/075276588083/scratchpad/ab2-checks/):
- settlement-provider: `npm run build` rc0 1.0s | `npm run typecheck` rc0 2.1s | `npm run lint` rc0 4.0s | `npm test` (vitest --coverage) rc0: 16 files / 172 tests passed, 1.67s, coverage 99.18 stmts / 98.48 branch / 98.5 funcs / 99.88 lines. Baseline before R2: 15 files / 164 tests.
- settlement-railgun: `npm run build` rc0 8.2s | `npm run typecheck` rc0 3.8s (includes F2's ui-model* files, still compiling) | `npm run lint` rc0 7.9s | `npm test` rc0: 18 files / 391 tests passed, 53.95s, coverage 98.11 / 95.11 / 99.63 / 99.9 (thresholds 95/90/95/95 not lowered). Baseline: 17 files / 354 tests.
- `REQUIRE_SNARKJS=1 npx vitest run --coverage=false --reporter=verbose src/calldata.test.ts`: 21/21 passed, 955ms. The real snarkjs test "W6-CRYPTO-09/W6S-05: real snarkjs groth16.verify ..." shows ✓ 328ms, not skipped.
- `node scripts/agent/package-map.mjs --check`: "PACKAGE_MAP.md is current." rc0.
- `bash scripts/scan-secrets.sh`: OK rc0, rerun after commit so the new files are tracked.
- `bash scripts/check-tx-origin.sh`: OK, 40 files, rc0.
- Red runs (TDD):
  - railgun: /tmp/claude-0/s/075276588083/scratchpad/ab2-red/ab2-red-railgun.log. The HEAD versions of the 6 non-test sources were restored and settlement-provider rebuilt. A temporary test copy shimmed the 3 missing exports (MAX_LOGS_PER_CALL, NULLIFIED_TOPIC from railgunViewAbi, railgunContentIntent=identity) → 36 failed / 36, each with a finding-specific reason (e.g. REG-01 "unshield destination differs", W6-12 "recipient: expected 6 to be 1", REG-07 "accepted", REG-08b "logs must be an array of at most 10000 items", docs-4 missing sender-public-address). Sources were restored and rebuilt afterwards.
  - settlement-provider: /tmp/claude-0/s/075276588083/scratchpad/ab2-red-sp.log, 7 failed / 7. The reseal test, run red separately against the HEAD journal: "g.reseal is not a function".
  - One railgun guard test added after the red run ("REG-06: the bound shield behind third-party ones still refuses abandon") was not run red. It pins a refusal and is not a fix.

FINDINGS (introduced or noticed during the fix) |
- low: an attacker can force the acknowledged REG-08 path with 33 unbound dust shields to the npk, since the 32-candidate cap then gives 'range'. Disclosed in DEVIATIONS.
- info: two existing expectations changed because the behaviour change is the fix:
  - core.test.ts: verifyDeployment now returns feeFromBlock.
  - fuzz.test.ts: a hashless reconcile now reads the recorded bound hash, via a `recorded` flag.
  No test was deleted.

UNVERIFIED |
- docs-4: "recipient sees the self-submitting payer's public address" is inferred from the transaction model, not read in engine code. Marked [UNVERIFIED] in the DEVIATIONS and README privacy section; disclosed to fail closed.
- Item 7 wording: the harness side of W6S-06 is reported fixed by the docs review; this worker did not re-check it.
- Not run: apps/web, other packages, CI, any live chain. Nothing was broadcast.

BLOCKERS | none.

OWNER DECISIONS NEEDED |
1. REG-03 residual: a receipt that carries our own output commitments but is not bound to us (a third party resends our proof) stays needs-scan, keeping W6-03 semantics. The payment may have happened.
2. REG-02: the content key uses only the master public key (two 0zk addresses with the same mpk count as one payee). This is breaking for content keys stored before R2 (dormant package).
3. REG-08: acknowledged incomplete search. If the deposit landed unseen, the next one double-pays. The record stays watched, but a hashless reconcile may remain 'log-range-too-large'. No incremental cursor was built.
4. REG-07: a stateful verifier cannot be detected by any known-answer test. Revoking an approval needs a new instance.
5. docs-2: 3 fee-read attempts, then RPC_UNAVAILABLE. Fast chains may need retries.
6. REG-4: an instance without recoveryState (deposit-only) does not gate deposits. The integration must always pass `previous`.
7. F2 UI must surface release, repairJournalPayload and acknowledgeIncompleteSearch with the disclosure texts.

FILES CHANGED |
- packages/settlement-provider/DEVIATIONS.md
- packages/settlement-provider/README.md
- packages/settlement-provider/src/journal.ts
- packages/settlement-provider/src/lifecycle.ts
- packages/settlement-provider/src/remediation-r2.test.ts (new)
- packages/settlement-railgun/DEVIATIONS.md
- packages/settlement-railgun/README.md
- packages/settlement-railgun/src/chain.ts
- packages/settlement-railgun/src/core.test.ts
- packages/settlement-railgun/src/deployment.ts
- packages/settlement-railgun/src/disclosures.ts
- packages/settlement-railgun/src/fuzz.test.ts
- packages/settlement-railgun/src/provider.ts
- packages/settlement-railgun/src/remediation-r2.test.ts (new)
- packages/settlement-railgun/src/testkit.testutil.ts

Commit key: SP = 463828ef (settlement-provider), RG = 5f263467 (settlement-railgun). Test paths are abbreviated: "rg r2" is packages/settlement-railgun/src/remediation-r2.test.ts; "sp r2" is packages/settlement-provider/src/remediation-r2.test.ts.

ID | STATUS | TEST | NOTE
REG-04 | FIXED | rg r2 "REG-04: every provider write path...", "REG-04: applyReconciliation through provider.journalGuard()...", "REG-04: a record a byte-reusing guard left...repairJournalPayload recovers it", "REG-04 / RG-INFO-01: a payload moved..."; sp r2 "REG-04 advanceTo/advance/payload function failures/reseal" | SP+RG. Strict reads still fail closed. Recovery path: acknowledged repairJournalPayload for the same digest only, at most 8 versions back. A pre-submission stub is refused for a submitted record.
REG-04b | FIXED | rg r2 "REG-04b: SettlementGuard.release without a payload..."; sp r2 "REG-04b release with payload" | SP+RG. guard.release(…, payload?) and provider.release re-seal.
REG-09 | FIXED | rg r2 "REG-09: refused while...provider.release lets it through", "REG-09: release refuses..." | RG. The content-key guard is unchanged; the user-acknowledged release is the exit.
FV2-02 | FIXED | sp r2 "FV2-02: every field ... read exactly once", "FV2-02: a getter ... cannot plant" | SP.
REG-01 | FIXED | rg r2 "REG-01: a mutable intent changed after the call..." | RG. One validated snapshot; the quote is built from it; a digest equality assert.
FV2-01 | FIXED | rg r2 "FV2-01: a reviewed recipient replaced during authorize is never paid" | RG.
REG-02 | FIXED | rg r2 "REG-02: the same payee re-encoded for chain 31337...RETRY_NOT_EXCLUSIVE", "REG-02: submission mode, network encoding and EIP-55 casing give one content key" | RG (plus SP JSDoc). Breaking for stored keys.
REG-03 | FIXED (residual) | rg r2 "REG-03: after the same-notes retry confirms...", "REG-03: a receipt that carries our own outputs ... never taken as another payment" | RG. Exits are E1 (journal) and E2 (chain); a replayed-proof receipt stays needs-scan (owner decision 1).
REG-03b (PoC scenario under REG-03) | FIXED | rg r2 "REG-03b: a different payment spent the note: hashless...", "REG-03b: the spender named by hash..." | RG.
REG-05 | FIXED | rg r2 "REG-05: a landed deposit beyond the log window...", "REG-05: an included spend confirms...", "REG-05: when the recorded receipt is gone (reorg)..." | RG.
REG-06 | FIXED | rg r2 "REG-06: a third-party shield...skipped", "REG-06: an unbound shield ... does not block abandoning", "REG-06: the bound shield behind third-party ones still refuses abandon", "REG-06: more unbound candidates than the cap..." | RG. Cap of 32 candidates, then 'range'.
REG-07 | FIXED (residual) | rg r2 "REG-07: a verifier swapped...", "REG-07: a Proxy options object is read once...", "REG-07: approval and recovery state are fixed at construction..." | RG. Stateful-verifier residual.
REG-08 | FIXED (ACCEPTED-RESIDUAL double-pay) | rg r2 "REG-08: beyond the log window the user may abandon with an acknowledged incomplete search..."; sp r2 "REG-08 searchIncomplete" | SP+RG.
REG-08b | FIXED | rg r2 "REG-08b: a single block above the per-call log cap...", "REG-08b: a dense chunk is split..." | RG. Adaptive halving, at most 64 calls; a single failing block still gives RPC_UNAVAILABLE.
FV2-03 | FIXED | rg r2 "FV2-03: steps back to submitted, drops its included block and is abandonable" | RG.
W6-CRYPTO-03 (addition) | FIXED (residual unchanged) | covered by the REG-07 tests | RG. Options snapshot.
REG-4 | FIXED | rg r2 "REG-4: recoveryBindings({ previous }) carries an in-flight spend forward...", "REG-4: a deposit is refused while the inventory lists an intent the journal lost", "REG-4: previous must be a verified inventory..." | RG. The testkit live harness passes previous.
W6-12 (partial) | FIXED | rg r2 "W6-12: a Proxy intent and a Proxy context are each read once per field"; sp r2 FV2-02 | SP+RG.
R1-CONTENT-KEY-GUARD (partial) | FIXED | via the REG-02, REG-03 and REG-09 tests | RG.
R1-VERIFIER-KAT (partial) | FIXED (residual: stateful verifier) | via the REG-07 tests | RG.
R1-ABANDON-SCAN (partial) | FIXED | via the REG-06, REG-08 and REG-08b tests | RG.
docs-1 | FIXED | rg r2 "docs-1: the descriptor names @36bcf5ed as the transcription source..." | RG.
docs-2 | FIXED (residual: fast chains) | rg r2 "docs-2: fees are quoted only from reads that fall in one block..." | RG. feeAsOfBlock stays one decimal integer.
docs-3 | FIXED | rg r2 "docs-3: the pre-submission RPC reads ... are disclosed" | RG.
docs-4 | FIXED ([UNVERIFIED] inference) | rg r2 "docs-4: a self-submitted private transfer discloses the payer public address..." | RG.

API CHANGES (for F2 UI and D2 harness)

@ghostpay/settlement-provider (additive):
- `export interface JournalPayloadContext { readonly intentDigest: string; readonly version: number; readonly state: SettlementState }`
- `export type JournalPayloadSource = Uint8Array | ((ctx: JournalPayloadContext) => Uint8Array | Promise<Uint8Array>)`
- `SettlementGuard.advance(intentDigest: string, expectedVersion: number, to: SettlementState, payload: JournalPayloadSource, opts?: TransitionOptions): Promise<JournalRecord>` (payload type widened)
- `SettlementGuard.advanceTo(intentDigest: string, expectedVersion: number, to: SettlementState, payload: JournalPayloadSource, opts?: TransitionOptions): Promise<JournalRecord>` (the function is called once per step)
- `SettlementGuard.release(intentDigest: string, expectedVersion: number, payload?: JournalPayloadSource): Promise<JournalRecord>`
- NEW `SettlementGuard.reseal(intentDigest: string, expectedVersion: number, payload: JournalPayloadSource): Promise<JournalRecord>` (version+1; state, everSubmitted, released and contentKey kept)
- `AbandonEvidence.searchIncomplete?: true` (literal true, only with receiptFound false; otherwise INVALID_INPUT)

@ghostpay/settlement-railgun:
- `ReconcileResult.acknowledgedAbandonable?: true` (additive). The ReconcileEvidence/ReconcileStatus unions and RailgunErrorReason are UNCHANGED.
- `export interface AbandonRequest { readonly intentDigest: string; readonly txHashes?: readonly string[]; readonly userAcknowledged: true; readonly acknowledgeIncompleteSearch?: true }`; `abandon(q: AbandonRequest): Promise<ReconcileResult>`
- `export interface ReleaseRequest { readonly intentDigest: string; readonly userAcknowledged: true }`; NEW `release(q: ReleaseRequest): Promise<ReconcileResult>` (CONSENT_REQUIRED without ack; RECONCILIATION_REQUIRED if on chain or watched)
- `export interface JournalRepairRequest { readonly intentDigest: string; readonly userAcknowledged: true }`
- `export interface JournalRepairResult { readonly intentDigest: string; readonly journalVersion: number; readonly repaired: boolean }`
- NEW `repairJournalPayload(q: JournalRepairRequest): Promise<JournalRepairResult>`. Failure: INVALID_INPUT 'journal payload unrecoverable: restore the wallet from its recovery inventory'.
- `export interface RailgunJournalGuard { advanceTo(intentDigest: string, expectedVersion: number, to: SettlementState, payload: JournalPayloadSource, opts?: TransitionOptions): Promise<JournalRecord> }`; NEW `journalGuard(): RailgunJournalGuard`. Pass it to recovery `applyReconciliation` instead of `new SettlementGuard(journal)`.
- `export interface RecoveryBindingsOptions { readonly previous?: VerifiedRailgunInventory | null }`; `recoveryBindings(opts?: RecoveryBindingsOptions): Promise<RailgunRecoveryBindings>`
  - Errors: INVALID_INPUT if previous is not decoded; ENGINE_MISMATCH if it belongs to another wallet.
  - `RailgunRecoveryBindings` gains `readonly journalCoverage: JournalCoverage` and `readonly carriedForward: readonly string[]`.
  - `journalRecordCount` = max(live + carried, previous count).
- NEW `export function railgunContentIntent(intent: SettlementIntent): SettlementIntent` (recipient becomes `railgun-mpk:<64hex>` or lowercase 0x; submission is 'self-submission')
- `DeploymentCheck.feeFromBlock: bigint` (new required field)
- chain.ts NEW exports:
  - `MAX_LOGS_PER_CALL = 10_000`
  - `MAX_LOG_CALLS = 64`
  - `NULLIFIED_TOPIC: Hex`
  - `interface TransactEffects { nullified: Set<string /* 'tree:nullifier' */>; commitments: Set<Hex>; unshieldTo: Set<Hex> }`
  - `transactEffects(logs, proxy): TransactEffects`
  - `readLogs` now returns null on a dense or over-budget range instead of throwing.

Behaviour changes, breaking only inside this dormant package:
- Content keys differ for records written before R2.
- The factory refuses with INVALID_INPUT: non-function seal/open, non-object port/reader/journal, or a bad clock/recoveryState/broadcaster/policy. The options are snapshotted.
- authorize refuses a non-object ctx (INVALID_INPUT).
- When recoveryState is configured, deposits are gated: INVENTORY_INCOMPLETE, RECOVERY_SAFEGUARD_UNMET, or ACTIVATION_REFUSED/ENGINE_MISMATCH.
- A quote gives RPC_UNAVAILABLE when the head moves during 3 fee reads.
- A hashless reconcile uses the recorded bound hash.
- New disclosure texts TXT.rpcPreSubmit and TXT.recipientSeesSender (exported as RAILGUN_DISCLOSURE_TEXT).
- RPC visibleTo gains amount/asset (deposit) and recipient-public-address/amount/asset (withdrawal) for self-submission.
- Recipient visibleTo gains sender-public-address for a self-submitted private transfer.

For D2: the testkit live harness now calls `recoveryBindings({ previous })`.