# GP-SYSTEM-INVARIANTS-A Next Steps

## Current Stage: `GP-SYSTEM-INVARIANTS-WP7` Done (WP-1..WP-6 Production PRs Remain)

`FABLE_RESOLUTION.md` resolved Fable's specification review across `P1`..`P6`, and **`WP-7`** (`feat/wp7-system-invariants-model`) updated the independent system model (`MR-01`..`MR-16`), mutation suite (`17/17`), expanded `F1` fuzz, `attemptStatus.differential.test.ts`, `+60s` quote characterization sibling, and handoff docs without touching production code or `PR #964`'s `INV-C07` block. Remaining integration steps:

1. **Land production work packages (`WP-1`..`WP-6`) via their owning branches/PRs:**
   - **WP-1 (`FABLE-P1` / `INV-C08`):** `sweepAttemptJournal` single-writer exclusivity (Web Locks / IDB `durability: 'strict'`) and `broken` fail-closed latch (`MR-16`).
   - **WP-2 (`FABLE-P2` / `INV-C02`):** Post-disclosure gas/quote re-check inside `sendPayment` / `payExec` + `txGuard.ts:188` `payERC20WithBuffer` decode.
   - **WP-3 (`FABLE-P3` / `INV-C07`):** Post-scrypt recoverable-copy verification in `unlockEncryptedVault` (cross-tab `INV-C07` assertion coordinated with `PR #964`).
   - **WP-4 (`FABLE-P4` / `INV-C01`):** Unified `receiptBindingForInvoice` canonical `blockTimestamp < invoice.expiresAt` & `OD-1` late-payment policy.
   - **WP-5 (`FABLE-P5` / `INV-C03`):** Replace `attemptStatus.ts:166` early-return bypass using `attemptStatus.differential.test.ts` oracle (`MR-01`), then flip the differential assertion from isolated bug mode to full `0`-mismatch mode.
   - **WP-6 (`FABLE-P6` / `FABLE-INV-06`):** Read-only retry query from `packages/ux-vault` + `scanClient.ts` `!resumed` `retryFrom` clamping & `LATE-M1` fail-closed handling.

2. **Flip `[CONFIRMED]` characterization probes to post-fix assertions after WP-1..WP-5 merge:**
   - Once WP-1..WP-5 land on `main`, flip the corresponding `[CONFIRMED / FABLE-INV-*]` probes in `interleavings.test.ts` and `attemptStatus.differential.test.ts` from documenting pre-fix defects to enforcing repaired behavior.

3. **Run local-contract Anvil qualification on a Foundry-equipped runner (`BLOCKED_ENV_NO_FOUNDRY` in this VM):**
   - Install/use pinned `foundry v1.8.5` + `solc 0.8.28`, run `node scripts/qa/system-invariants/anvil-probe.mjs` to confirm `READY`, then run `bash scripts/beta/browser-devnet.sh` and `REQUIRE_ANVIL=1 npm test -w apps/web`.

4. **Post-merge financial oracle wiring (`#918`) & routine defect cleanup (`INV-C04`..`INV-C06`):**
   - Wire `harness/oracleBridge.ts` directly to `@ghostpay/financial-oracle` after `#918` merges, and route `INV-C04` (`payExec.ts:122`), `INV-C05` (`scanClient.ts:898,908`), and `INV-C06` (`session.ts:192`) to their production owners.
