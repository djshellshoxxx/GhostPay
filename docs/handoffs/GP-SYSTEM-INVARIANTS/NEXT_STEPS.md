# GP-SYSTEM-INVARIANTS-A Next Steps

## Recommended Next Stage: `GP-SYSTEM-INVARIANTS-B` (Targeted Fable Review + Owner Fixes)

1. **Hand off `FABLE_HANDOFF.md` + `evidence/FABLE-P1.md`..`FABLE-P5.md` to Claude Fable** (scoped strictly to the 5 escalated problems and formal note `FABLE-INV-06` — no full-repo scan required):
   - **Priority 1 (`FABLE-P1` / `INV-C08`):** Decide whether `sweepAttemptJournal` (`#920`) migrates to Web Locks + IDB `durability: 'strict'` or keeps the documented cross-process limit for beta, and establish crash-rollback invariants if migrated.
   - **Priority 2 (`FABLE-P2` / `INV-C02`):** Decide post-disclosure gas-spike / simulation re-check policy in `sendPayment` (`#885`) without violating `JRNL-L1`, and decide `payERC20WithBuffer` decoding in `txGuard.ts:188`.
   - **Priority 3 (`FABLE-P3` / `INV-C07`):** Decide post-scrypt IDB verification inside `unlockEncryptedVault` (`#914`) and verify no destructive UI path trusts `verified: true` ahead of `loadedKeysRecoverable`.
   - **Priority 4 (`FABLE-P4` / `INV-C01`):** Align `receiptBindingForInvoice` (`#898`/`#900` + `#907` lane B) with canonical `blockTimestamp < invoice.expiresAt` and explicit late-acceptance (`P1-LATE`) policy.
   - **Priority 5 (`FABLE-P5` / `INV-C03`):** Decide competing pending replacement presentation in `attemptStatus.ts:166` (`#908`) when both original and linked replacement sit in mempool.
   - **Formal check (`FABLE-INV-06`):** Verify `!resumed` `retryFrom` clamping (`scanClient.ts:613-623,785-800`) + `LATE-M1` across deep reorgs.

2. **Route confirmed routine defects directly to production owners (no Fable needed):**
   - `INV-C04` (`payExec.ts:122` skipped `saveObservedNonce` under `journalLockHeld: true`) → `#885` / `#908`.
   - `INV-C05` (`scanClient.ts:898,908` uppercase block hash drops `last` reorg anchor on reload) → core scanner owner.
   - `INV-C06` (`session.ts:192` `waiveSessionBackup()` mutates state while suspended) → `#914`.

3. **Run local-contract Anvil qualification on a Foundry-equipped runner (`BLOCKED_ENV_NO_FOUNDRY` in this VM):**
   - Install/use pinned `foundry v1.8.5` + `solc 0.8.28`, run `node scripts/qa/system-invariants/anvil-probe.mjs` to confirm `READY`, then run `bash scripts/beta/browser-devnet.sh` and `REQUIRE_ANVIL=1 npm test -w apps/web`.

4. **Post-merge financial oracle wiring (`#918`):**
   - Once `#918` (`@ghostpay/financial-oracle`) merges via the integration coordinator (`#380`/`#907`), wire `apps/web/src/test/system-invariants/harness/oracleBridge.ts` directly to `@ghostpay/financial-oracle` exports so fuzz campaign `F6` cross-checks against the authoritative oracle without duplicating arithmetic.

5. **Integration gating:**
   - Keep PR `#925` in draft / test-only review until integration coordinator (`#380`/`#907`) sequences merge and any promoted `INV-C*` assertions are flipped from characterization to post-fix regression assertions after respective owner PRs land.
