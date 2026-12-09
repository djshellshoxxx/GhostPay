# GP-SYSTEM-INVARIANTS — Compact Fable Handoff

## 1. Exact Source Pins

- **Repository:** `https://github.com/djshellshoxxx/GhostPay`
- **Base (`origin/main`):** `b40f2eca49318539a3c118d5a5bc797d7bd08f25`
- **Task Branch / Draft PR:** `test/gp-system-invariants-a` / [#925](https://github.com/djshellshoxxx/GhostPay/pull/925)
- **Verified Code/Test Checkpoint SHA:** `cda525f713b22c4f71a7617716e2f7640ab2d9bc` (see `STATUS.md` and `verification.json` for final docs checkpoint)
- **Independent Model & Harness:**
  - Model: `apps/web/src/test/system-invariants/model/{types,transitions,invariants,index}.ts` (`SYSTEM_MODEL.md`, `INVARIANTS.md`)
  - Deterministic harness: `apps/web/src/test/system-invariants/harness/{scheduler,clock,faults,multiTab,fixtures,oracleBridge}.ts`
  - Reproduction suite: `apps/web/src/test/system-invariants/interleavings.test.ts`

## 2. Scope & Routing Summary

All routine regressions (12 categories), isolation checks, 12/12 critical-guard mutations, 6 seeded fuzz campaigns (10x scale), 4 bounded stress campaigns, and native browser checks were completed without Fable. Routine single-line defects (`INV-C04` `payExec.ts:122`, `INV-C05` `scanClient.ts:898/908`, `INV-C06` `session.ts:192`) and already-owned peer defects (`INV-C10` `#908`, `INV-C11` `#919`, `INV-C12` `#897`/`#918`) are routed in `FINDINGS.md` and **excluded** from Fable escalation.

Only **5 genuinely difficult / policy-sensitive unresolved problems** (plus 1 architectural verification note `FABLE-INV-06`) meet escalation criteria, ordered strictly by financial and recovery risk:

## 3. Escalated Problems (Prioritized by Financial & Recovery Risk)

### Priority 1 — `FABLE-P1` (`FABLE-INV-01` / `INV-C08`): Cross-process `localStorage` linearizability gap on sweep lock journal (`REC-P1-03`)
- **Evidence bundle:** [`evidence/FABLE-P1.md`](evidence/FABLE-P1.md)
- **Source lines:** `apps/web/src/lib/sweepAttemptJournal.ts:7-18,140-199`; `apps/web/src/state.tsx`; `docs/audits/fund-recovery-register-20261203.md:11` (active owner: `#920`)
- **Approved requirement:** At most one unresolved sweep attempt per `(chainId, stealthOwner)` across tabs/restarts (`REC-P1-03`).
- **Minimized counterexample & repro:** Tab A writes unresolved lock to `localStorage`; Tab B with cross-process renderer cache lag reads `[]` synchronously before IPC sync.
  ```bash
  npx --workspace apps/web vitest run src/test/system-invariants/interleavings.test.ts -t "INV-C08"
  ```
- **Expected vs actual:** Linearizable cross-tab exclusion (like `JRNL-M2`) vs synchronous per-renderer `localStorage` cache read returning `[]`.
- **Why Fable is needed:** Moving sweep locking to async Web Locks + IDB `durability: 'strict'` interacts with synchronous React `state.tsx` updates, lock-ordering with `ATTEMPT_JOURNAL_LOCK` (`JRNL-L1`), and crash-between-IDB-and-handoff rollback semantics.
- **Questions for Fable:** (1) Migrate sweep journal to dedicated Web Lock + IDB strict snapshot or keep documented cross-process limit for beta? (2) Define crash-recovery rollback bounds if migrated to async locking.
- **Proposed acceptance test:** Native 2-tab Playwright + lagging-mirror Vitest test proving at most one sweep handoff proceeds under simultaneous multi-tab click.

### Priority 2 — `FABLE-P2` (`FABLE-INV-02` / `INV-C02`): Post-disclosure / pre-broadcast TOCTOU window in `sendPayment`
- **Evidence bundle:** [`evidence/FABLE-P2.md`](evidence/FABLE-P2.md)
- **Source lines:** `apps/web/src/lib/payExec.ts:325-352`; `apps/web/src/lib/wallet.ts:561-609`; `apps/web/src/lib/txGuard.ts:176-195` (active owner: `#885`)
- **Approved requirement:** `guardRouterPayment`, `assertBufferStillSufficient`, and `simulateCall` validate the payment about to be broadcast (`docs/remote/specs/tx-review.md`, `docs/specs/13-gas-buffer-v2.md`).
- **Minimized counterexample & repro:** `eth_gasPrice` spikes 100x (`1 -> 100 gwei`) during 30s wallet disclosure wait; after user approves, `sendViaWallet` broadcasts with 0 post-disclosure `eth_gasPrice` or `eth_call` checks.
  ```bash
  npx --workspace apps/web vitest run src/test/system-invariants/interleavings.test.ts -t "INV-C02"
  ```
- **Expected vs actual:** Live buffer sufficiency / simulation holds at broadcast vs only `assertPreparedBufferFresh` (age) and `recheckWallet` re-run after disclosure.
- **Why Fable is needed:** Re-running RPC checks inside `ATTEMPT_JOURNAL_LOCK` violates `JRNL-L1` (no network I/O under lock); re-running before the lock adds post-approval RPC disclosure/latency while still leaving a smaller RPC-to-send window. Also `txGuard.ts:188` returns `'skipped-buffer'` for `payERC20WithBuffer`.
- **Questions for Fable:** (1) Should a bounded post-disclosure `eth_gasPrice` check run before `withAttemptJournal`, or is the freshness TTL sufficient? (2) Should `txGuard.ts:guardRouterPayment` decode `payERC20WithBuffer` rather than skipping?
- **Proposed acceptance test:** Deferred-disclosure regression enforcing chosen gas-spike / buffer-guard policy without holding `ATTEMPT_JOURNAL_LOCK`.

### Priority 3 — `FABLE-P3` (`FABLE-INV-04` / `INV-C07`): Cross-tab vault deletion during async scrypt unlock window
- **Evidence bundle:** [`evidence/FABLE-P3.md`](evidence/FABLE-P3.md)
- **Source lines:** `apps/web/src/lib/keyVault.ts:345-362,385-400`; `apps/web/src/lib/session.ts:578-595` (active owner: `#914`)
- **Approved requirement:** Keys without a surviving external or browser vault copy must not report `verified: true` (`L1-01`, `GP-PAGES-02`).
- **Minimized counterexample & repro:** Tab 2 deletes IndexedDB vault while Tab 1 awaits scrypt inside `unlockEncryptedVault` -> `importKeystore`; Tab 1 finishes with `getSessionBackup().verified === true` until `loadedKeysRecoverable` later re-reads IDB and flips it back to `false`.
  ```bash
  npx --workspace apps/web vitest run src/test/system-invariants/interleavings.test.ts -t "INV-C07"
  ```
- **Expected vs actual:** Immediate post-unlock custody matches live IndexedDB presence vs transient stale `verified: true`.
- **Why Fable is needed:** IndexedDB transactions cannot span async scrypt; determining whether a post-scrypt `store.get()` re-check inside `unlockEncryptedVault` is sufficient or whether cross-tab vault mutation requires Web Lock coordination affects C03 custody guarantees.
- **Questions for Fable:** (1) Should `unlockEncryptedVault` re-read `store.get()` immediately after `importKeystore` resolves? (2) Can any destructive UI wipe trust `getSessionBackup().verified` before `loadedKeysRecoverable` runs?
- **Proposed acceptance test:** Deferred-`KeyVaultStore` test deleting vault during scrypt and asserting `verified === false` immediately upon unlock completion while `vaultStepUp === true` stays armed.

### Priority 4 — `FABLE-P4` (`FABLE-INV-03` / `INV-C01`): Wall-clock expiry refusal in `receiptBindingForInvoice` vs block-timestamp reconciliation & late-accepted payments
- **Evidence bundle:** [`evidence/FABLE-P4.md`](evidence/FABLE-P4.md)
- **Source lines:** `apps/web/src/lib/receipts.ts:90-117` (line 95); `apps/web/src/components/ReceiptPanel.tsx:161,192`; `packages/ux-vault/src/reconciliation-portable.ts:357-420` (active owners: `#898`/`#900`, `#907` lane B)
- **Approved requirement:** Settled on-time payments (`blockTimestamp < expiresAt`) and explicitly late-accepted payments (`P1-LATE`) should maintain consistent accounting/receipt semantics across stages 10 and 11.
- **Minimized counterexample & repro:** Payment confirms on time (`blockTimestamp = expiresAt - 60`); seller scans at `expiresAt + 120`. `proposeInvoiceMatch` returns `exact`, but `receiptBindingForInvoice` throws `receipt.validation.invoiceExpired`.
  ```bash
  npx --workspace apps/web vitest run src/test/system-invariants/interleavings.test.ts -t "INV-C01"
  ```
- **Expected vs actual:** Eligibility based on canonical settlement `blockTimestamp` (and/or explicit `lateAccepted`) vs unconditional rejection whenever seller wall-clock `nowSeconds >= invoice.expiresAt`.
- **Why Fable is needed:** Removing `checkExpiry` without canonical `blockTimestamp` evidence weakens binding against unaccepted late payments; `ScanMatch` currently lacks `blockTimestamp`, so resolving this requires cross-module contract & policy alignment.
- **Questions for Fable:** (1) Should `receiptBindingForInvoice` compare verified `blockTimestamp < invoice.expiresAt` instead of wall-clock `nowSeconds`? (2) Should late-accepted payments (`lateAcceptedAt`) permit bound receipts with an explicit opt-in flag?
- **Proposed acceptance test:** Cross-stage test confirming on-time payment scanned post-expiry binds a receipt, unaccepted late payment is refused, and explicitly late-accepted payment follows chosen policy.

### Priority 5 — `FABLE-P5` (`FABLE-INV-05` / `INV-C03`): Early `pending` return in `attemptStatus.ts:166` masking linked pending replacement
- **Evidence bundle:** [`evidence/FABLE-P5.md`](evidence/FABLE-P5.md)
- **Source lines:** `apps/web/src/lib/attemptStatus.ts:126-175` (line 166) (active owner: `#908`)
- **Minimized counterexample & repro:** Both `HASH_ORIG` and linked `HASH_REPL` are pending in mempool with `accountNonce <= nonce`; `resolveAttempt` returns `{ state: 'pending' }` without inspecting `attempt.replacements`.
  ```bash
  npx --workspace apps/web vitest run src/test/system-invariants/interleavings.test.ts -t "INV-C03"
  ```
- **Questions for Fable:** Should `resolveSubmitted` surface a pending competing replacement when `attempt.replacements` is non-empty while `HASH_ORIG` is still in mempool, or keep `{ state: 'pending' }` until one transaction mines / the original drops?

### Architectural Verification Note — `FABLE-INV-06` (Unreproduced Formal Boundary)
- **Source lines:** `apps/web/src/lib/scanClient.ts:613-623,785-800`; `docs/engineering/SECURITY_FINDINGS.md:31` (`LATE-M1`).
- **Question for Fable:** Formally verify termination/liveness vs missed-payment safety when `!resumed` `retryFrom` clamps `next >= persistenceFloor` alongside `LATE-M1` unreadable-vault checkpoint blocking across deep reorgs.

## 4. Environment & Deferred External Dependencies

- **Foundry / Anvil / solc:** Absent in this VM (`BLOCKED_ENV_NO_FOUNDRY`); real local-contract tests (`scripts/beta/browser-devnet.sh`, `REQUIRE_ANVIL=1`) must run on a Foundry-equipped runner (`foundry v1.8.5`, `solc 0.8.28`).
- **PR `#918` (`@ghostpay/financial-oracle`):** Unmerged peer draft (`b1eb45bf`); arithmetic was not duplicated. Cross-feature integer conservation was checked via `harness/oracleBridge.ts` and should be plugged directly into `@ghostpay/financial-oracle` once `#918` merges.
