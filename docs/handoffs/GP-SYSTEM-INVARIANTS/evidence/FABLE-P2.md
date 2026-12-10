# Evidence Bundle: FABLE-P2 (`FABLE-INV-02` / `INV-C02`)

- **Priority:** 2 (Financial safety / post-disclosure TOCTOU window)
- **Risk class:** Async interleaving between pre-disclosure checks and post-disclosure broadcast in `sendPayment`
- **Base SHA:** `e0ddf7598fdadd266a674d96f9126107174cbea1` (`origin/main`)
- **Peer PR Reconciliation:** PR `#885` (`feat/c06-wallet-authorization`, head `950112c0`, OPEN ready-for-review) modifies `apps/web/src/lib/payExec.ts` and `apps/web/src/lib/txGuard.ts`:
  - Adds `guardPermit` (EIP-2612 typed-data review) and pre-disclosure `classifyPermit` check before `assertBufferStillSufficient` + `simulateCall`.
  - **Still runs** `guardRouterPayment`, `classifyPermit`, `assertBufferStillSufficient`, and `simulateCall` *before* `sendViaWallet` (disclosure wait up to 120s + lock wait up to 20s).
  - **Still leaves** `txGuard.ts:188` returning `'skipped-buffer'` for `payERC20WithBuffer`.
  - **Still leaves** routine defect `INV-C04` (`payExec.ts:122` skips `saveObservedNonce` under `journalLockHeld: true`).
- **Source lines:**
  - `apps/web/src/lib/payExec.ts:325-352` (`sendPayment`)
  - `apps/web/src/lib/wallet.ts:561-609` (`sendViaWallet`: disclosure wait → `recheckWallet` → `withAttemptJournal` → `invoke`)
  - `apps/web/src/lib/txGuard.ts:176-195` (`guardRouterPayment`, line 188 `payERC20WithBuffer`)

## Approved Requirement
Before submitting a payment transaction, calldata policy (`guardRouterPayment`), gas-buffer sufficiency (`assertBufferStillSufficient`), and dry-run simulation (`simulateCall`) must hold for the payment about to be broadcast (`docs/remote/specs/tx-review.md`, `docs/specs/13-gas-buffer-v2.md`).

## Minimized Counterexample
1. Payer quotes gas buffer at `1 gwei` and calls `sendPayment`.
2. `sendPayment` executes `guardRouterPayment`, `assertBufferStillSufficient` (`eth_gasPrice`), and `simulateCall` (`eth_call`), then enters `sendViaWallet`, which blocks on `WalletDisclosureController` (up to `120s`).
3. During a 30s disclosure review window, `eth_gasPrice` spikes 100x (`1 gwei -> 100 gwei`), rendering the prepared gas buffer insufficient.
4. User approves disclosure; `sendViaWallet` re-runs `guard()` (clock/deadline/buffer age) and `recheckWallet`, then immediately calls `eth_sendTransaction` with **0** post-disclosure `eth_gasPrice` or `eth_call` checks.

## Exact Reproduction Command
```bash
npx --workspace apps/web vitest run src/test/system-invariants/interleavings.test.ts -t "INV-C02"
```

## Expected vs Actual
- **Safety question:** Should live gas-buffer sufficiency and/or dry-run simulation be re-verified after disclosure approval, or is the prepared-buffer TTL (`assertPreparedBufferFresh`) the intentional bound?
- **Actual (`origin/main` & PR `#885`):** `gasCallsAfterSend === gasCallsAtPrompt` and `simCallsAfterSend === simCallsAtPrompt`; transaction broadcasts despite 100x gas spike.

## Approaches Attempted / Why Blocked Without Fable
- Re-running `assertBufferStillSufficient` / `simulateCall` *inside* `ATTEMPT_JOURNAL_LOCK` holds the cross-tab Web Lock across network I/O (violating `JRNL-L1`).
- Re-running them *between* disclosure approval and `withAttemptJournal` adds extra post-approval RPC calls (metadata/timing side effects and latency before wallet prompt) while leaving a narrower RPC-to-send window.

## Specific Questions for Fable
1. Is `assertPreparedBufferFresh` (60s TTL in `guard()`) sufficient for beta, or should `sendPayment` run one bounded post-disclosure `eth_gasPrice` re-check before acquiring `ATTEMPT_JOURNAL_LOCK`?
2. Should `txGuard.ts:guardRouterPayment` decode and verify `payERC20WithBuffer` instead of returning `'skipped-buffer'` at `txGuard.ts:188` (currently relying solely on `pay.ts:assertReadyToSend`)?

## Proposed Acceptance Test
Deterministic deferred-disclosure regression enforcing the chosen policy (post-disclosure gas-spike refusal without holding `ATTEMPT_JOURNAL_LOCK`, plus `payERC20WithBuffer` calldata-guard verification if adopted).
