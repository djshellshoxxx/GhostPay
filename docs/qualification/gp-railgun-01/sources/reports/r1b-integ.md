TASK | GP-RAILGUN-01 R1 integration (worker R1-INT). Wire B's provider.ts and testkit to C's hardened recovery API. Do B's follow-ups for A (local-device observer; reverted-bound abandon variant) and for C (inventory npk/txKeccak, journal view, minConfirmations from deployment). Get all A, B and C R1 tests passing together. Run the full checks and commit locally.

SCOPE | /home/user/wt/int-r1, branch nodata/quirky-franklin-vz6apa-int-r1. Edits are limited to packages/settlement-provider/** and packages/settlement-railgun/**. src/ui-model* (owned by worker F) is untouched (git diff 8eaa02c4..HEAD shows 0 ui-model files). No new dependencies, no package-lock change, no push, no broadcast. The real-snarkjs test only ran locally against the harness.

RESULT | DONE. Both packages build, typecheck, lint and test green with coverage thresholds met. The real-snarkjs test ran and passed with REQUIRE_SNARKJS=1. package-map, scan-secrets and check-tx-origin pass. Two local commits:
- 92b54bb8 feat(settlement-provider): R1 integration follow-ups (journal view, local-device, reverted abandon)
- 9aeaccc9 feat(settlement-railgun): wire the adapter to the hardened recovery API (R1 integration)

Both commits carry the Co-Authored-By and Claude-Session trailers. Parent is 8eaa02c4. Working tree is clean.

The integration also found and fixed one new bug in B's retry rule (R1-INT-RETRY-TREE in FINDINGS): it compared nullifiers without their tree.

EVIDENCE (final runs, after the last code change; logs in /tmp/claude-0/s/075276588083/scratchpad/)
- settlement-provider:
  - `npm run build`: exit 0, 1.0 s
  - `npm run typecheck`: exit 0, 1.6 s
  - `npm run lint`: exit 0, 3.6 s
  - `npm test`: exit 0, 1.7 s, 15 files, 164/164 passed, 0 skipped (156 before + 8 new). Coverage: statements 99.17 (1197/1207), branches 98.45 (1149/1167), functions 98.48 (260/264), lines 99.88 (847/848).
  - Conformance (runProviderConformance on the mock, plus the new non-regression check with atRest) passes.
- settlement-railgun:
  - `npm run build`: exit 0, 6.6 s (also rebuilds settlement-provider)
  - `npm run typecheck`: exit 0, 2.8 s
  - `npm run lint`: exit 0, 5.9 s
  - `RG_HARNESS=/home/user/wt/w1-sdk/tools/railgun-qualification REQUIRE_SNARKJS=1 npm test`: exit 0, 44.6 s, 16 files, 311/311 passed, 0 skipped (298 before + 13 new). The test "W6-CRYPTO-09/W6S-05: real snarkjs groth16.verify … passes the verifier KAT, accepts the capture and rejects a tampered signal" passed (286 ms).
  - Plain `npm test` after the commit: exit 0, 44.5 s, 311/311.
  - Coverage: statements 98.29 (2423/2465), branches 95.69 (2270/2372), functions 99.59 (486/488), lines 99.88 (1798/1800).
  - Provider conformance (provider.test.ts) passes, as do all of A's, B's and C's R1 tests:
    - settlement-provider remediation-r1.test.ts
    - settlement-railgun remediation-r1.test.ts: 53/53
    - recovery remediation-r1.test.ts
- Repo checks, run from /home/user/wt/int-r1 after the commit:
  - `node scripts/agent/package-map.mjs --check`: exit 0, "PACKAGE_MAP.md is current."
  - `bash scripts/scan-secrets.sh`: exit 0, "OK: no committed env files or key material found."
  - `bash scripts/check-tx-origin.sh`: exit 0, "OK: no tx.origin in 40 Solidity source file(s)."
- Starting state on the merged branch: 29 railgun test failures (BACKUP_UNCONFIRMED and others). B's testkit passed a plain confirmation and local state without the R1 fields, and provider.ts passed the open() view with no record count.
- TDD red runs:
  - settlement-provider integration-r1.test.ts: 7 failed / 1 passed. The one pass is the mock-conformance non-regression guard, meant to pass before and after. Log: intr1-sp-red.log.
  - railgun integration-r1.test.ts: 12 failed. Log: intr1-rg-red.log.
  - Cross-tree retry test: failed, "expected 'accepted' to be 'RECONCILIATION_REQUIRED/RETRY_NOT_EXCLUSIVE'". Log: intr1-rg-tree-red.log.

FINDINGS

| ID | STATUS | TEST | NOTE |
|---|---|---|---|
| INT-1 wiring to C's API | FIXED (9aeaccc9) | railgun integration-r1 "spend gate wiring" (4 tests) | Gate gets a branded VerifiedBackupConfirmation and journalRecordCount. It also gets the journal view of every record, released included, with everSubmitted, from the new SettlementGuard.records(). Local state must carry walletFingerprint and scannedFromBlock. C's gate is not relaxed: a look-alike confirmation still gives BACKUP_UNCONFIRMED, and a stale inventory still gives INVENTORY_INCOMPLETE. |
| INT-1 testkit fixtures | FIXED (9aeaccc9) | all railgun suites | The testkit now builds the real hardened inputs: confirmRailgunBackup, then the inventory re-exported live from provider.recoveryBindings() on each read. `inventory: 'snapshot'` keeps a stale export for negative tests. |
| INT-1 B test expectations | FIXED (behaviour change is the fix) | remediation-r1.test.ts, marked `R1-INT:` | (1) W6-04 "abandon refuses when a receipt exists": the reverted receipt is replaced by a success receipt, because a bound reverted spend is now abandonable by design. (2) RG-REC-02: with a live inventory the pending earlier payment is now caught as RECONCILIATION_REQUIRED/UNRECONCILED_INTENTS. The original INVENTORY_INCOMPLETE assertion is kept with `inventory: 'snapshot'`. No test deleted. |
| A follow-up: local-device observer (RG-PRIV-02) | FIXED (92b54bb8, 9aeaccc9) | sp integration-r1 RG-PRIV-02 (3); rg integration-r1 RG-PRIV-02 (1) | Adds LOCAL_OBSERVERS ['local-device'], LocalObserver, OBSERVERS and an optional PrivacyGuarantees.atRest, validated as dense, known party, no duplicates, non-empty known items. Every RAILGUN guarantee now carries atRest from atRestFor(op). Observer is NOT widened, see OWNER DECISIONS. |
| A follow-up: AbandonEvidence for "bound reverted spend, nullifiers unspent at depth" (W6-04) | FIXED (added; safe under the retry rule) | sp integration-r1 W6-04 (3); rg integration-r1 W6-04 (4) | New RevertedReplayableAbandonEvidence (receiptFound 'reverted-bound', revertedAtBlock). Accepted for spends only, with the revert at least minConfirmations deep and not after checkedAtBlock, the submission at depth, nullifiersUnspent true, and the user's acknowledgement. Off 31337 the 12-block floor applies. The adapter accepts only the intent's own bound receipt: proxy target, recorded calldata keccak, recorded submitter. The record stays watched; late inclusion still reconciles to confirmed (tested). A retry of the same payment must spend one of the same notes in the same tree (RETRY_NOT_EXCLUSIVE). Once the old nullifiers are spent, every retry is refused (NULLIFIER_SPENT). On chain the two transactions are mutually exclusive: the contract reverts when a nullifier is already in nullifiers[tree] (Commitments.sol:27 @36bcf5e), so at most one lands. |
| R1-INT-RETRY-TREE (new) | FIXED (9aeaccc9) | rg integration-r1 "a nullifier only excludes within its tree…" | B's retry rule compared nullifier values only. The nullifier is poseidon(nullifyingKey, leafIndex) with no tree (engine 9.9.1 dist/note/transact-note.js:419-421), and spent nullifiers are tracked per tree. A retry spending a different note with the same value in another tree passed the rule, yet both transactions could land. This affected A's no-receipt abandon as well. |
| C follow-up: inventory npk/txKeccak recorded by the provider | FIXED (9aeaccc9) | rg integration-r1 recoveryBindings (4) | recoveryBindings().intents covers every non-final record with txKeccak, the deposit npk, nullifiers with treeNumber, and txHash/includedBlock once a bound receipt is reconciled. A buildInventory round trip and a restoreRailgunWallet end-to-end run both pass: outcome confirmed via shield-event, applyReconciliation reaches confirmed, and a foreign proxy is not confirmed. |
| C follow-up: journal view | FIXED (92b54bb8, 9aeaccc9) | sp integration-r1 RG-REC-01 (2); rg spend-gate tests | SettlementGuard.records(); bindings.journal and journalRecordCount. |
| C follow-up: minConfirmations from deployment | FIXED (9aeaccc9) | rg integration-r1, Sepolia-shaped harness | bindings.minConfirmations = {[chainId]: deployment.minConfirmations}, and railgunProxies likewise. On Sepolia shape this gives {11155111: 12}; restore with depth 1 is INVALID_INPUT. |
| A's, B's and C's R1 tests together | FIXED | full suites above | 164 + 311 passed, 0 failed, 0 skipped. |

UNVERIFIED
- Whether engine 9.9.1 stores the shield sender's public address at rest. It is listed in atRestFor('deposit') to fail closed.
- D's real port must supply walletFingerprint and scannedFromBlock in readLocalState, receipt to/input/logs, and findShieldTransaction. It must also export the inventory from recoveryBindings() after every journal write. Here this was tested only with fakes.
- No real browser, Sepolia or engine run was done in this task. The real-snarkjs re-verification used captured anvil fixtures only.

BLOCKERS | none.

OWNER DECISIONS NEEDED
1. W6-04 retry semantics. I read "a retry must still be refused while the old proof could land" as "refuse any retry that could be included together with the old proof". A retry that spends one of the same notes in the same tree is allowed, because only one of the two can land. The stricter reading, refusing every retry while the old nullifiers are unspent, is not implemented: it would lock the notes until the user spends them another way. Recorded in railgun DEVIATIONS R1-INT-W6-04 and settlement-provider R1-INT-W6-04.
2. Residual (as A's R1-W6-04): retries are matched by content key. A different payment (other amount or recipient) from different notes is not blocked while an abandoned proof could still land. This holds for both abandon variants. For the reverted variant anyone can replay the old calldata, not only the holder of the signed transaction.
3. Observer was not widened to include 'local-device'. F's ui-model-text.ts has `PARTY_TEXT: Record<Observer, string>` and would stop compiling. Worker F should either widen Observer and add the text, or render atRest separately. Worker F also needs to render atRest; it is not shown in the UI yet.

FILES CHANGED (8eaa02c4..9aeaccc9, 14 files, +827/−72)
- packages/settlement-provider/src/journal.ts
- packages/settlement-provider/src/lifecycle.ts
- packages/settlement-provider/src/provider.ts
- packages/settlement-provider/src/portability.test.ts: export list gains LOCAL_OBSERVERS and OBSERVERS
- packages/settlement-provider/src/integration-r1.test.ts (new, 8 tests)
- packages/settlement-provider/README.md
- packages/settlement-provider/DEVIATIONS.md
- packages/settlement-railgun/src/provider.ts
- packages/settlement-railgun/src/disclosures.ts
- packages/settlement-railgun/src/testkit.testutil.ts
- packages/settlement-railgun/src/remediation-r1.test.ts: 2 expectations, marked R1-INT
- packages/settlement-railgun/src/integration-r1.test.ts (new, 13 tests)
- packages/settlement-railgun/README.md: new "R1 integration changes" section
- packages/settlement-railgun/DEVIATIONS.md: new "R1 integration" table; REPLAY and PRIV-02 rows updated

FINAL API (vs integration head 0bec6764; "(INT)" = added in this task; B = breaking)

@ghostpay/settlement-provider (all additive at the type level unless marked B)
- errors: SETTLEMENT_ERROR_CODES adds 'QUOTE_CHANGED', 'DEPENDENCY_UNAVAILABLE', 'RECIPIENT_INVALID'. B for exhaustive switches.
- provider.ts:
  - `SettlementProvider.guarantees: (operation: Operation, submission: SubmissionMode, chainId?: number) => PrivacyGuarantees`
  - (INT) `const LOCAL_OBSERVERS: readonly ['local-device']`
  - (INT) `type LocalObserver = 'local-device'`
  - (INT) `const OBSERVERS: readonly [...EXTERNAL_PARTIES, 'recipient', 'local-device']`
  - (INT) `PrivacyGuarantees.atRest?: readonly { party: LocalObserver; items: readonly DataItem[] }[]`
  - `Observer` is unchanged: `ExternalParty | 'recipient'`.
- network.ts: `canonicalRecipientAddress(address, checksum?)`
- fees.ts:
  - `assertQuoteUnchanged(reviewed, current, now)`
  - `feeDisclosureDigest(d): Promise<string>`
  - `encodeFeeDisclosure(d)`
- lifecycle.ts:
  - Constants and helpers: `MIN_PUBLIC_TESTNET_CONFIRMATIONS = 12`, `PRE_SUBMISSION_STATES`, `ON_CHAIN_PENDING_STATES`
  - Content key and digests: `intentContentKey(intent, secret: Uint8Array, subtle?: HmacPort|null): Promise<string>`, `encodeIntentContent`, `digestFields`, `sha256Digest`, `HmacPort`
  - Lifecycle: `lifecycleInvariantViolation(r)`, `classifyRecord(r): InterruptionClass` (action adds 'watch-late-inclusion'), `reconciliationPath(from, to): readonly SettlementState[] | null`, `transitionTo(r, to, opts?)`
  - `interface TransitionOptions { reconciled?: boolean; abandonEvidence?: SubmittedAbandonEvidence }` (INT: widened from AbandonEvidence)
  - `interface AbandonEvidence { chainId; operation; submittedAtBlock; checkedAtBlock; minConfirmations; receiptFound: false; nullifiersUnspent: true|null; userAcknowledged: true }`
  - (INT) `interface RevertedReplayableAbandonEvidence { chainId: number; operation: Operation; submittedAtBlock: number; checkedAtBlock: number; minConfirmations: number; receiptFound: 'reverted-bound'; revertedAtBlock: number; nullifiersUnspent: true; userAcknowledged: true }`
  - (INT) `type SubmittedAbandonEvidence = AbandonEvidence | RevertedReplayableAbandonEvidence`
  - (INT) `validateAbandonEvidence(raw: unknown): SubmittedAbandonEvidence`
  - Behaviour B: submitted→abandoned needs evidence; abandoned with everSubmitted is watched and never released; inconsistent records are refused.
- journal.ts:
  - `interface AcquireOptions { contentKey?: string; exclusive?: boolean }`
  - `SettlementGuard.acquire(intentDigest, payload, opts?: AcquireOptions)`
  - `SettlementGuard.advanceTo(intentDigest, expectedVersion, to, payload, opts?: TransitionOptions): Promise<JournalRecord>`
  - (INT) `SettlementGuard.records(): Promise<readonly JournalRecord[]>`
  - `JournalRecord.contentKey?: string`
- activation.ts:
  - `evaluateBoundActivation(d, chainId, approval, nowSeconds, binding: ActivationBinding): Promise<ActivationDecision>` and `assertBoundActivation` (same signature)
  - `encodeApprovalRecord(approval): Uint8Array`
  - `interface ActivationBinding { deploymentDigest: string; deploymentStatus: ApprovedDeploymentStatus; verifier?: ApprovalVerifier }`
  - `ApprovalVerifier`, `ApprovedDeploymentStatus`
  - `OwnerApprovalRecord` gains optional `issuedAt`, `deploymentDigest`, `providerVersion`, `signature`
- runtime.ts: `detectRuntimeAsync(globals?, opts?: RuntimeProbeOptions)`, `RuntimeProbeOptions`. `RUNTIME_PROFILES` adds 'strict-csp-like'.
- conformance: fixtures gain optional `recipients` per operation.

@ghostpay/settlement-railgun (dormant; B = breaking)
- Provider construction (B):
  - `createRailgunSettlementProvider(o: RailgunProviderOptions): Promise<RailgunSettlementProvider>` is now async.
  - Options gain required `expectedWallet: string` and `contentKeySecret: Uint8Array`; `recoveryState?: () => Promise<RailgunRecoveryState>` is required when a spend is offered.
  - `seal`/`open: (bytes, ctx: SealContext) => Promise<Uint8Array>`.
  - New options `approvalVerifier?`, `poiMaxAgeSeconds?`, `timeouts?: Partial<PortTimeouts>`.
  - The `minConfirmations` option is removed in favour of `RailgunDeployment.minConfirmations` and `poiListKeys`.
  - `RAILGUN_PROVIDER_VERSION = '0.2.0'`.
- New exports: `SealContext`, `PortTimeouts`, `DEFAULT_PORT_TIMEOUTS`.
- `interface RailgunRecoveryState { inventory: VerifiedRailgunInventory; backupConfirmation: VerifiedBackupConfirmation | null; local: LocalEngineState; restorePhase: RestorePhase | null; policy?: SpendSafeguardPolicy; deploymentBlocks?: Readonly<Record<number, number>> }`
  - INT, B vs fix-b: backupConfirmation was `MnemonicBackupConfirmation | null`. local must carry walletFingerprint and scannedFromBlock at runtime.
- (INT) `interface RailgunRecoveryBindings { journal: readonly JournalView[]; journalRecordCount: number; intents: readonly InventoryIntent[]; railgunProxies: Readonly<Record<number,string>>; minConfirmations: Readonly<Record<number,number>>; ownActivity: { firstBlock: number; lastBlock: number } | null }`
- RailgunSettlementProvider:
  - `authorize(intent, ctx?: AuthorizeContext)`: B, `ctx.reviewed: PreparedOperation` is required.
  - `deploymentDigest: string`
  - `abandon(q: { intentDigest: string; txHashes?: readonly string[]; userAcknowledged: true }): Promise<ReconcileResult>`. INT: it also accepts the bound reverted-replayable spend, giving evidence 'reverted-replayable'.
  - (INT) `recoveryBindings(): Promise<RailgunRecoveryBindings>`
- ReconcileResult (B): adds `evidence: ReconcileEvidence`, `abandonable: boolean` (INT: true for reverted-replayable at depth) and `feeCheck: FeeCheck`. ReconcileStatus adds 'fee-discrepancy' and 'abandoned'.
- Ports (B):
  - ChainReader adds `estimateGas`, `getTransaction`, `getLogs`.
  - RailgunEnginePort adds optional `poiLists?(chainId): Promise<PoiListStatus>`, required for spends off 31337.
  - New exports: `ChainTransaction`, `ChainLog`, `PoiListStatus`, `checkTransaction`, `checkLogs`, `checkPoiLists`.
- Error codes (B): adds `DEPENDENCY_UNAVAILABLE`, `RECIPIENT_INVALID`, `RETRY_NOT_EXCLUSIVE`, `NULLIFIER_SPENT`, `PORT_TIMEOUT`, `VERIFIER_KAT_FAILED`, `ENGINE_MISMATCH` and others listed in the README "Error codes" section. Removes `DEPLOYMENT_NOT_APPROVED`.
- Other new exports:
  - `railgunDeploymentDigest(deployment)`
  - From chain.ts: `estimateGasFrom`, `readLogs`, `readTokenDecimals`, `readTransaction`, `decodeShieldLog`, `decodeUnshieldLog`, `ShieldedNote`, `SHIELD_TOPIC`, `LOG_CHUNK_BLOCKS`, `MAX_LOG_RANGE_BLOCKS`
  - `ANNOTATION_DATA_BYTES`
  - From verifier-kat: `assertVerifierKnownAnswers`, `VERIFIER_KAT`
  - `RAILGUN_DISCLOSURE_TEXT` (TXT, gains atRest and governance) and `railgunGuarantees(op, mode, local): PrivacyGuarantees`
  - (INT) `atRestFor(op): { party: LocalObserver; items: DataItem[] }[]`, module-level in disclosures.ts only and not in index.
- Recovery (C):
  - Backup confirmations: `confirmRailgunBackup({ walletFingerprint, port: { deriveRailgunAddress(): Promise<string> }, now, subtle? }): Promise<VerifiedBackupConfirmation>`, `encodeBackupConfirmation(c, subtle?)`, `decodeBackupConfirmation(raw, subtle?): Promise<VerifiedBackupConfirmation>`, `isVerifiedBackupConfirmation(v)`, `BACKUP_CONFIRMATION_FORMAT_TAG`, `type VerifiedBackupConfirmation`. `MnemonicBackupConfirmation` moved to backup.ts and is still re-exported.
  - Inventory helpers: `intentClass(v): IntentClass` ('before-submission'|'may-be-on-chain'|'watched'|'final'), `checkJournalView(v)`, `MAX_JOURNAL_VIEW`, `MAX_TX_DIGESTS_PER_INTENT = 4`, `effectiveFirstActivity(inv, chainId)`, `engineCovers(local, fingerprint, startBlock)`
  - Restore: `applyReconciliation(guard: Pick<SettlementGuard,'advanceTo'>, record, reconciliation): Promise<JournalRecord>`, `ReceiptLog`
  - Error reason `ENGINE_WALLET_MISMATCH`.
  - Type additions:
    - `LocalEngineState`: `walletFingerprint?`, `scannedFromBlock?`
    - `InventoryIntent`: `txKeccak?`, `npk?`
    - `InventoryChain`: `firstActivityBlock?`
    - `RailgunRecoveryInventory`: `journalRecordCount?`
    - `JournalView`: `everSubmitted?`
    - `SpendSafeguardInput`: `journalRecordCount?`
    - `SpendSafeguardResult`: `watchedIntents?`
    - `checkInventoryCompleteness(inv, { journal, deploymentBlocks?, journalRecordCount? })`
    - `CompletenessReport`: `unknownToJournal`, `journalBehind`, `watched`
    - `RestoreArgs`: `journal?`, `railgunProxies?`, `minConfirmations?: number | Record<number, number>` (was number)
    - `ReceiptEvidence`: `to?`, `input?`, `logs?`
    - `RailgunRestorePort.findShieldTransaction?(chainId, npk, fromBlock)`
    - `ReconciliationEvidence`: adds 'receipt-unbound', 'shield-event', 'journal-missing', 'journal-conflict'
    - `ReconciliationOutcome`: adds 'abandoned-watched'
    - `RestoreReport`: `journalCoverage?`, `backupConfirmation?`
  - Runtime B: the gate refuses an unbranded confirmation and a missing walletFingerprint or scannedFromBlock. minConfirmations must be at least 12 off 31337.
- Testkit (test-only, INT): `HarnessOptions.inventory?: 'live' | 'snapshot'`; `verifiedInventory(wallet, chainId, scannedTo, export?, sequence?)`.
- For D (port and integration): build and re-export the inventory from `provider.recoveryBindings()` after every journal write, merging `ownActivity` into the chain record. Pass `journal`, `railgunProxies` and `minConfirmations` to `restoreRailgunWallet`. Supply a branded confirmation and the local fields.
- For F: render `atRest` ('local-device') from guarantees. Decide whether to widen `Observer`, which needs a `PARTY_TEXT` entry. Show the 'reverted-replayable' abandon wording: the old proof can be resent by anyone, and a retry must use the same notes.