# Evidence Bundle: FABLE-P2 (`FABLE-INV-02` / `INV-C02`)

- **Priority:** 2 (Financial safety / post-disclosure TOCTOU window)
- **Risk class:** Async interleaving between pre-disclosure checks and post-disclosure broadcast in `sendPayment`
- **Base SHA:** `b40f2eca49318539a3c118d5a5bc797d7bd08f25` (`origin/main`)
- **Active owner:** PR `#885` (`feat/c06-wallet-authorization`, `950112c0`)
- **Source lines:**
  - `apps/web/src/lib/payExec.ts:325-352` (`sendPayment`)
  - `apps/web/src/lib/wallet.ts:561-609` (`sendViaWallet` disclosure wait -> `recheckWallet` -> journal lock -> `invoke`)
  - `apps/web/src/lib/txGuard.ts:176-195` (`guardRouterPayment`)

## Approved Requirement
Before submitting a payment transaction, calldata policy (`guardRouterPayment`), gas-buffer sufficiency (`assertBufferStillSufficient`), and dry-run simulation (`simulateCall`) must hold for the payment about to be broadcast (`docs/remote/specs/tx-review.md`, `docs/specs/13-gas-buffer-v2.md`).

## Minimized Counterexample
1. Payer quotes gas buffer at `1 gwei` and calls `sendPayment`.
2. `sendPayment` executes `guardRouterPayment`, `assertBufferStillSufficient` (`eth_gasPrice`), and `simulateCall` (`eth_call`), then enters `sendViaWallet`, which blocks on `WalletDisclosureController` (up to `120s`).
3. During the 30s disclosure review window, `eth_gasPrice` spikes 100x (`1 gwei -> 100 gwei`), rendering the prepared gas buffer insufficient.
4. User approves disclosure; `sendViaWallet` re-runs `guard()` (clock/deadline/buffer age) and `recheckWallet`, then immediately broadcasts `eth_sendTransaction` with **zero** post-disclosure `eth_gasPrice` or `eth_call` checks.

## Exact Reproduction Command
```bash
npx --workspace apps/web vitest run src/test/system-invariants/interleavings.test.ts -t "INV-C02"
```

## Expected vs Actual
- **Independent model / safety question:** Should live gas-buffer sufficiency and/or dry-run simulation be re-verified after disclosure approval (or trigger an explicit stale-quote refusal)?
- **Actual (`origin/main` `b40f2eca`):** `gasCallsAfterSend === gasCallsAtPrompt` and `simCallsAfterSend === simCallsAtPrompt`; transaction broadcasts despite 100x gas spike.

## Approaches Attempted / Why Blocked Without Fable
- Re-running `assertBufferStillSufficient` / `simulateCall` *inside* the `ATTEMPT_JOURNAL_LOCK` would hold the cross-tab Web Lock across network I/O (violating `JRNL-L1`).
- Re-running them *between* disclosure approval and `withAttemptJournal` adds extra post-approval RPC calls (metadata/timing side effects and extra latency before the wallet prompt) while still leaving a smaller RPC-to-broadcast window.

## Specific Questions for Fable
1. Is the current `guard()` buffer-freshness bound (`assertPreparedBufferFresh`) sufficient, or should `sendPayment` perform one bounded post-disclosure `eth_gasPrice` re-check before acquiring `ATTEMPT_JOURNAL_LOCK`?
2. Should `payERC20WithBuffer` also be decoded and validated inside `txGuard.ts:guardRouterPayment` (currently returns `'skipped-buffer'` at `txGuard.ts:188`, relying solely on `pay.ts:assertReadyToSend`)?

## Proposed Acceptance Test
Deterministic deferred-disclosure regression proving either (a) post-disclosure gas spike fails closed before `eth_sendTransaction` without holding `ATTEMPT_JOURNAL_LOCK`, or (b) documented TTL/buffer-margin invariant is formally accepted and asserted.
