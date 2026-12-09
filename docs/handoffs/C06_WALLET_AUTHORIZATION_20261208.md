# C06 — Wallet Authorization Reconciliation & Requirement Matrix (M00)

- **Date:** 2026-12-08
- **Branch:** `feat/c06-wallet-authorization`
- **Base (`origin/main`):** `c421830afb2082118ca07a249b7d805ab302dc95`
- **Handoffs & Locks Inspected:**
  - `docs/ai/HANDOFF.md`, `docs/ai/WORKFLOW.md`, `docs/ai/STOP_WORK_20261125.md`, `docs/ai/ACTIVE_WORK.md`
  - PR #380 (`7eac1a6839ecf662b40b5fbb4fdbaaedcdfbad71`, latest GP48 handoff; no C06 code conflicts)
  - Integration lease (`refs/heads/automation/ghostpay-integration-lock` @ `2878d92f2278defdabfed3c5f6515305f7cfe322`): `status: held`, `generation: 81`, `owner: codex-ghostpay-f483cf413900` (must be coordinated before M12 merge)
  - Related open PRs touching `Pay.tsx`: `#841`/`#766` (control tooltips), `#834` (deploy preflight / two-provider manifest read-back), `#821`/`#800` (journal/checkpoint hardening), `#720` (`payERC20WithPermitAndBuffer`, excluded).
  - Tooling note: Context7 MCP is not exposed in this environment; pinned dependency APIs (`viem@2.57.13`, `vitest@5.0.5`, `@playwright/test@1.64.1`, `fast-check@4.10.2`) are verified directly against installed `node_modules` and workspace package source.

## 1. End-to-End Checkout & Authorization Trace

```text
1. Settings (apps/web/src/lib/settings.ts, AppShell.tsx, Pay.tsx)
   - AppShell tracks settings text/StorageEvent across tabs and merges via mergeSettings; rpcCache clears on adoptStoredSettings.
   - Pay captures reviewedSettings = useRef(app.settings), asserts assertSameSettings() in onPrepare/onSend/onRevoke,
     and drops built/builtFor/builtForContext on settings change when !keepContext.
2. Review (apps/web/src/lib/pay.ts: reviewInvoice, createPayContext; manifest.ts: verifyManifestForFlow)
   - Validates signature trust, invoice/fiat-quote expiry, line-item totals, chain/token allowlist, manifest presence.
   - refreshContext loads RPC, runs verifyManifestForFlow (on-chain contract/codehash readback), builds PayContext.
3. Allowance / Permit Classification (pay.ts: readAllowance, permitReader, buildPermit; payExec.ts: classifyPayerPermit, planApproval)
   - ERC-20 non-buffered without prior permit failure: classifyPayerPermit reads allowance & probes EIP-2612 domain (v="2","1").
   - Unsupported/declined/buffered ERC-20: planApproval reads current allowance (exact 32-byte word) and computes need = grossAmount.
4. Wallet Disclosure (lib/walletDisclosure.ts, components/WalletDisclosure.tsx, lib/wallet.ts)
   - Every eth_requestAccounts, wallet_switchEthereumChain, eth_signTypedData_v4, and eth_sendTransaction opens a modal
     WalletDisclosure dialog with exact ASCII JSON parameters, destination, value, contractCall/typed fields, and 120s TTL.
   - Masked screen, session/lock change, route/invoice/settings change, visibility hidden, or provider event revokes open prompts.
5. Authorization & Execution (payExec.ts: preparePayment, grantApproval, revokeApproval, sendPayment; wallet.ts; duplicateAttemptJournal.ts)
   - preparePayment: signs permit (with post-sign assertPermitSigner + classifyPermit static simulation) or builds router calldata via buildFinal.
   - grantApproval / sendPayment: guardApprove / guardRouterPayment (tx-review), buffer/expiry/dry-run checks, recheckWallet,
     and cross-tab Web Lock + localStorage/IndexedDB duplicateAttemptJournal (beginAttempt 'unknown' -> eth_sendTransaction -> finishReturnedAttempt).
6. Receipt & Recovery (wallet.ts: verifySubmission, pollReceipt; attemptStatus.ts; WalletAttempts.tsx; Pay.tsx)
   - Independent RPC compares submitted tx fields & polls receipt. PostBroadcastError/WalletSubmissionUnknownError preserve hash/state.
   - WalletAttempts resolves tx/nonce/replacements; Pay preserves handedOff/terminalFor states across wallet/offline disruptions.
```

## 2. Donor PR Reconciliation (#847, 47948e37, #856)

| Donor Source | Exact Head / Ref | Unique Changes | C06 Disposition |
|---|---|---|---|
| PR #847 (`fix/pay-bughunt-20261203`) | `e4f17a1fe1742928b1cf52e00b95a7953ecf89b6` | Bug #4 (`PreparedPaymentStaleError`, stale drop in `onSend`, deadline check before approval, post-stale Revoke panel), Bug #5 (`ApprovalPlan.generation`, `approvalScope`, `revokeApproval` returns `Promise<Hex>`), Bug #3 (`wss:`/`ws:` RPC rejection across `chain-adapters`, `net-transport`, `qr-exchange`, `ux-core`, `relayer`, `settings.ts`, `Scan.privacy.test.tsx`) | **INCLUDE** Bug #4 & Bug #5 in `apps/web`. **EXCLUDE** Bug #3 (`wss:` RPC refusal) as out-of-scope of C06 wallet authorization. |
| W-K follow-up (`fix/settings-import-https-only-20261203`) | `47948e37b5a60185bf9ab49f8d89a005de3502e1` | `4421aadf86` (disable Revoke during delay, `resumePhase`, `revoking` lock against `onPrepare`), `8856c8a51b` (keep verified `generation` on `approval` across settings change), `apps/web/DEVIATIONS.md` #26; plus `wss:` commits (`c9fb0f7d`, `39fc1c08`, `bbbdc55f`, `00412320`, `bd8aff82`) | **INCLUDE** `4421aadf86`, `8856c8a51b`, and adapted DEVIATIONS #26. **EXCLUDE** `wss:` commits. |
| PR #847 comment 3 (W-K partial allowance) | Comment `qualify/revoke-partial-allowance-wk-20261204` | `CheckoutApproval`, `previousCheckoutApproval`, `hasConfirmedApproval`, `mustRevoke`, `pay.approval.partial` (`en`/`es`/`ja`/`ar` + `securityKeys.ts` + `Pay.tsx`), 3 partial-allowance recovery tests in `Pay.sendExpiryRecovery.test.ts` | **INCLUDE** in full and extend to pre-existing partial allowances & live send-time revalidation. |
| PR #847 comment 4 (`OFFLINE-JOURNAL-UNKNOWN-20261204`) | Coordinator source review comment | `onSend` catch allows `returnToReview()` when `journalUnreadable` is true, losing prepared state and inviting retry despite unreadable cross-tab journal | **FIX** in M04: fence `returnToReview()` and stale reset on `!journalUnreadable` and add rendered regressions. |
| PR #856 (`integration/permit-nonce-qualification-20261204`) | `375cca9132baae4d023b66606eec53d01db2f936` | Canonical `/^0x[0-9a-fA-F]{64}$/` check in `permitReader.nonce()`, `pay.permitNonce.test.ts` (7 ABI word controls), 4 rendered `Pay.test.tsx` checkout cases | **INCLUDE** in full and extend to execution-time nonce/replay/no-silent-downgrade checks (M03). |

## 3. Concise Requirement Matrix

| Milestone | Requirement | Current Gap on `main` (`c421830a`) | Planned C06 Resolution |
|---|---|---|---|
| **M01** Settings & Reapproval | Invalidate stale review/auth on settings change; allow legitimate reapproval after verified revoke; preserve valid confirmed approval; bind approval scope to account/chain/token/spender/amount/invoice/settings; fence stale async ops; avoid unrecoverable settings dead-ends. | Settings change drops whole `approval` including `generation`; `revokeApproval` returns `void`; no same-tab `Pay -> Settings -> Pay` generation continuity; `refreshContext`/`refreshBuffer`/`onContinue` lack full settings-revision fencing; `onPrepare`/`onRevoke` don't re-verify manifest after settings change; `onPrepare`/`onSend`/`onRevoke` lack mutually exclusive revision guards; `permitDeclined` not cleared on `forget()`. | Add bounded in-memory `approvalGeneration.ts` (cleared on lock/session/forget); add `ApprovalPlan.generation`, `CheckoutApproval`, `previousCheckoutApproval`, `approvalScope`, `revokeApproval -> Promise<Hex>`; enforce `session.chainId === ctx.chain.chainId`; fence async flows & re-verify manifest on settings drift. |
| **M02** Allowance Correctness | Handle zero, partial, exact, excessive, unknown/malformed, failed reads, external modification, and pending/reverted/replaced/ambiguous approvals; exact integer units; no silent unlimited approval; revalidate before execution. | Partial confirmed allowance after stale drop or pre-existing partial allowance lacks `mustRevoke` block & prompt; `onSend` uses stale `plan.have` from `onPrepare` without pre-send `readAllowance` revalidation; no explicit `classifyAllowance` / `revalidateAllowance`. | Add `classifyAllowance` & `revalidateAllowance` in `payExec.ts`; add `pay.approval.partial` across 4 locales + `securityKeys.ts`; enforce `mustRevoke` in `Pay.tsx` & `FinalPreview`; revalidate live allowance before `grantApproval` and `sendPayment`. |
| **M03** Canonical Permit Validation | Enforce 32-byte canonical nonce reads; validate domain/chain/token/owner/spender/amount/nonce/deadline; detect nonce change/replay between prepare, sign, and execute; require fresh disclosure for fallback; never silently downgrade an already-authorized permit. | `permitReader.nonce` uses loose `BigInt(call(...))` (accepts `0x00`, empty `0x`, oversized words); `permitReader.domainSeparator` accepts non-32-byte hex; `preparePayment` lacks `guardPermit`; `sendPayment` never re-checks permit nonce/state before submitting `payERC20WithPermit`. | Port #856 canonical 32-byte nonce & separator checks; add `guardPermit` in `txGuard.ts`; bind permit metadata in `payExec.ts` and re-run `classifyPermit` + `guard()` in `sendPayment` (fail closed without silent downgrade; route `PermitRejectedError` back to explicit Prepare + disclosure). |
| **M04** Stale Payment & Approval Recovery | Recover expired router deadline, expired buffer quote, gas rise, stale prepared builds, settings revisions, wallet rejections, account/chain switches, interrupted auth, ambiguous outcomes; distinguish unsubmitted vs potentially submitted; fix `OFFLINE-JOURNAL-UNKNOWN-20261204`. | `sendPayment` & `pay.ts` throw generic `UserFacingError` on stale deadline/buffer/gas; `onSend` catch strands user in `prepared` forever; no deadline check before approval; no post-stale Revoke panel; Revoke active during delay & concurrent with Prepare; offline reset ignores `journalUnreadable`. | Add `PreparedPaymentStaleError`; pre-approval deadline + gas-buffer checks; `onSend` stale drop & `resumePhase`; guard offline/stale resets on `!journalUnreadable`; port post-stale Revoke + delay/revoke mutual exclusion; add comprehensive regressions. |
| **M05** Compose #847 & #856 | Combine #847 Bug #4/#5 + W-K + #856 cleanly on `main` without Bug #3 `wss:` scope creep; verify combined workflows, typecheck, lint, builds, bundle scan, and secrets check. | Untested combined behavior on `c421830a`. | Compose cleanly, add `Pay.c06Acceptance.test.tsx`, update `apps/web/DEVIATIONS.md` #26, verify all suites and builds. |

## 4. Qualification & Remediation Ledger (M01–M12)

- **Tracking PR:** [#885](https://github.com/djshellshoxxx/GhostPay/pull/885) (`feat/c06-wallet-authorization`, forked from `c421830afb2082118ca07a249b7d805ab302dc95`, reconciled with `origin/main` `71c839a071dd6d10291ed3cbeb7c11f7413599c1`).
- **M00–M05 (`8998c8f3`, `d3dcaafa`, `98a9d33b`, `d72f4329`, `cc59e9c7`, `5ff4ea2d`):** Completed reconciliation of PR #847 (Bug #4/#5, W-K follow-up `4421aadf86`/`8856c8a51b`, partial allowance containment, `OFFLINE-JOURNAL-UNKNOWN-20261204`) and PR #856 (canonical 32-byte ERC-2612 nonce/domain checks), omitting out-of-scope Bug #3 (`wss:`) and keeping all Nov 25 excluded products dormant.
- **M06 Fuzz Testing (`0424d3c3`):** `apps/web/src/lib/c06.fuzz.nocov.test.ts` passed 10/10 deterministic `fast-check@4.10.2` properties × 10,000 runs = **100,000 aggregate cases** (seeds `20261209`..`20261218`, `28,627 ms` suite runtime, 0 failures).
- **M07 Stress Testing (`b1178f0b`):** `apps/web/src/lib/c06.stress.nocov.test.ts` (9/9 tests: 1,000 Prepare/Approve/Revoke/Reapprove/Send & fault-injection cycles in `20,008 ms`, `sentPayments=100`, `revokedCount=200`, `faultRejections=500`, `unauthorizedDuplicates=0`, `heapDeltaMb=20.04`; concurrency levels `2, 5, 10, 25`) + `apps/web/src/views/Pay.stress.nocov.test.tsx` (25 overlapping React/jsdom cycles in `22,382 ms`, 0 console errors, bounded `approvalGenerationCount() <= 64`) passed `10/10` (`49.12s`).
- **M08 Browser QA (`12f89470`):** `apps/web/e2e/c06-wallet-authorization.spec.ts` passed under genuine headless Chromium (`Google Chrome 158`) in both profiles:
  - Full profile (`c06-wallet-authorization.spec.ts`, `flows.spec.ts`, `offline-session.spec.ts`, `accessibility.spec.ts`): **25/25 passed** (`4.5m`), 0 axe violations across audited states, 0 CSP violations, 0 unexpected off-origin egress requests, 0 page errors.
  - Lean profile (`GHOSTPAY_LOCAL_BUILD_PROFILE=lean c06-wallet-authorization.spec.ts`): **3/3 passed** (`1.4m`), 0 axe/CSP/egress/page errors.
  - Engine limit: Only Chromium (`Google Chrome 158`) is installed in this VM; Firefox and WebKit are unavailable locally.
- **M09 Security Audit (`59ecf908`):** Read-only `C06 Security Auditor` subagent reported **0 Critical, 0 High, 0 Medium, 3 Low** findings (`LOW-1` post-sign `already_allowed` approval plan population & status retention, `LOW-2` `onSend` local `actualAllowance` clear on live zero allowance, `LOW-3` `onRevoke` `PostBroadcastError` transition to `'submitted'`), all remediated in `Pay.tsx` with 3 regression tests (`113/113` passed, `npm audit --omit=dev --audit-level=high` = `0` vulnerabilities, clean `build-pages.sh` verifying `384` modules and `18` site files exclusion-clean).
- **M10 Bug Audit (`28665bcc`):** Fresh read-only `C06 Bug Auditor` subagent reported **2 functional edge bugs** (`Bug 1` `onContinue` revision fence & disabled state against double-clicks and overlapping `onRevoke`; `Bug 2` preserving `pay.approval.partial` detail in `transactionOutcome.ts` `afterApprovalDetail`), both remediated in `Pay.tsx` and `transactionOutcome.ts` with targeted regressions (`119/119` passed).
- **M11 Final Gate (`d54a14f7`):** PASSED. Local final gate (`chain-adapters` `573 passed | 22 skipped` anvil-only, `tx-review` `170 passed`, `web` lib/i18n `222 passed`, `Pay` views `106 passed`, `vitest.nocov` `20 passed`, Chrome 158 `c06` `3/3` full + `3/3` lean E2E passed, clean full & lean builds + `scan-bundle.mjs` 21 files, `ci:scan-secrets`, `ci:check-tx-origin`) and all PR #885 hosted GitHub Actions checks passed (`Deploy to GitHub Pages`, `Post-deployment smoke test`, `Release gates`, and `Mergify Merge Queue` skipped by design on PRs).
- **M12 Reconciliation & Merge:** Merged `origin/main` (`71c839a0`) into `feat/c06-wallet-authorization` (clean `'ort'` merge; zero C06 code conflicts), running post-merge-base sanity & full hosted CI before merge to `main`.


