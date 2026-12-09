# GP-SYSTEM-INVARIANTS — Compact Fable Handoff

## 1. Exact Source Pins

- **Repository:** `https://github.com/djshellshoxxx/GhostPay`
- **Base (`origin/main`):** `e0ddf7598fdadd266a674d96f9126107174cbea1` (merged from original base `b40f2eca49318539a3c118d5a5bc797d7bd08f25`)
- **Task Branch / Draft PR:** `test/gp-system-invariants-a` / [#925](https://github.com/djshellshoxxx/GhostPay/pull/925)
- **Immutable Pre-Merge Backup Branch:** `backup/gp-system-invariants-a-20261209-62144db4` (`62144db498357f77fea38c13573f7c6fe9e5f0be`)
- **Ready-to-Paste Fable Prompt:** [`FABLE_PROMPT.md`](FABLE_PROMPT.md) (designed for minimal token usage — no full-repo scanning needed)
- **Independent Model & Harness:**
  - Model: `apps/web/src/test/system-invariants/model/{types,transitions,invariants,index}.ts` (`SYSTEM_MODEL.md`, `INVARIANTS.md`)
  - Deterministic harness: `apps/web/src/test/system-invariants/harness/{scheduler,clock,faults,multiTab,fixtures,oracleBridge}.ts`
  - Reproduction suite: `apps/web/src/test/system-invariants/interleavings.test.ts`

## 2. Scope, Pre-Audit & Peer PR Reconciliation Summary

All routine regressions (12 categories), isolation checks, 12/12 critical-guard mutations, 6 seeded fuzz campaigns (`18,500` cases at `10x`), 4 bounded stress campaigns (`12,500` ops), 3-engine native browser checks (Chromium/Firefox/WebKit), and Playwright E2E (`full` + `lean`) were completed without Fable.

**Pre-audited peer PR status (so Fable does not need to inspect open PRs):**
- PR `#920` (`6b07c1f9`): still `localStorage`-only (`FABLE-P1` open).
- PR `#885` (`950112c0`): still runs gas-buffer/simulation before disclosure, skips `payERC20WithBuffer` at `txGuard.ts:188`, and does not fix routine `INV-C04` (`FABLE-P2` open).
- PR `#914` (`a364e421`): does not touch `keyVault.ts` or `session.ts` (`FABLE-P3` & routine `INV-C06` open).
- PRs `#898` (`1c2d56f4`), `#900` (`56c4b242`), `#928` (`0daf1433`), merged `#873`: none touches `receipts.ts` or `ReceiptPanel.tsx` (`FABLE-P4` open).
- PR `#908` (`eae5cbe2`): does not touch `attemptStatus.ts` (`FABLE-P5` open).

Routine single-line defects (`INV-C04` `payExec.ts:122`, `INV-C05` `scanClient.ts:898/908`, `INV-C06` `session.ts:192`) and already-owned peer defects (`INV-C10` `#908`, `INV-C11` `#919`, `INV-C12` `#897`/`#918`) are routed in [`FINDINGS.md`](FINDINGS.md) and **excluded** from Fable escalation.

## 3. Escalated Problems (Prioritized by Financial & Recovery Risk)

| Priority | Bundle | Invariant / Probe | Active Owner | One-Line Summary | Single-Command Repro |
|---|---|---|---|---|---|
| **1** | [`evidence/FABLE-P1.md`](evidence/FABLE-P1.md) | `FABLE-INV-01` / `INV-C08` | `#920` (C12) | Synchronous `localStorage`-only sweep lock journal (`REC-P1-03`) permits concurrent 2-tab sweep admission under cross-process cache lag (6 `Sweep.tsx` call sites pre-mapped). | `npx --workspace apps/web vitest run src/test/system-invariants/interleavings.test.ts -t "INV-C08"` |
| **2** | [`evidence/FABLE-P2.md`](evidence/FABLE-P2.md) | `FABLE-INV-02` / `INV-C02` | `#885` (C06) | `sendPayment` runs `guardRouterPayment`, `assertBufferStillSufficient`, and `simulateCall` before up-to-120s disclosure + 20s lock wait (100x gas spike triggers 0 post-disclosure checks); `txGuard.ts:188` skips `payERC20WithBuffer`. | `npx --workspace apps/web vitest run src/test/system-invariants/interleavings.test.ts -t "INV-C02"` |
| **3** | [`evidence/FABLE-P3.md`](evidence/FABLE-P3.md) | `FABLE-INV-04` / `INV-C07` | `#914` (C03) | Cross-tab IDB vault delete during async scrypt in `unlockEncryptedVault` briefly leaves `verified: true` (all 5 destructive UI paths already call `loadedKeysRecoverable()`; only `BackupPanel`/status badges & direct programmatic `unlockEncryptedVault` see stale `verified`). | `npx --workspace apps/web vitest run src/test/system-invariants/interleavings.test.ts -t "INV-C07"` |
| **4** | [`evidence/FABLE-P4.md`](evidence/FABLE-P4.md) | `FABLE-INV-03` / `INV-C01` | `#898`/`#900`, `#907` lane B | `receiptBindingForInvoice` rejects with `receipt.validation.invoiceExpired` using wall clock `Date.now()/1000` even though `match.announcement.blockTimestamp` already exists on `ScanMatch` (verified in `Scan.tsx:404-417`) and `proposeInvoiceMatch` already matched `exact` or `lateAcceptedAt`. | `npx --workspace apps/web vitest run src/test/system-invariants/interleavings.test.ts -t "INV-C01"` |
| **5** | [`evidence/FABLE-P5.md`](evidence/FABLE-P5.md) | `FABLE-INV-05` / `INV-C03` | `#908` (C07) | `attemptStatus.ts:166` returns `{ state: 'pending' }` early when `HASH_ORIG` lingers in mempool and `accountNonce <= nonce`, masking linked pending (or stale-node confirmed) replacement `HASH_REPL`. | `npx --workspace apps/web vitest run src/test/system-invariants/interleavings.test.ts -t "INV-C03"` |
| **6** | [`evidence/FABLE-P6.md`](evidence/FABLE-P6.md) | `FABLE-INV-06` | Core scanner | Formal safety/liveness boundary: `!resumed` `retryFrom` floor clamp (`scanClient.ts:620,798`) + existing confirmed infinite-pin test (`reconciliationVault.replay.fuzz.test.ts:369-396`) + `LATE-M1`. | `npx --workspace apps/web vitest run src/lib/reconciliationVault.replay.fuzz.test.ts -t "characterises the pin"` |

## 4. Environment & Deferred External Dependencies

- **Foundry / Anvil / solc:** Absent in this VM (`BLOCKED_ENV_NO_FOUNDRY`); real local-contract tests (`scripts/beta/browser-devnet.sh`, `REQUIRE_ANVIL=1`) must run on a Foundry-equipped runner (`foundry v1.8.5`, `solc 0.8.28`).
- **PR `#918` (`@ghostpay/financial-oracle`):** Unmerged peer draft (`b1eb45bf`); arithmetic was not duplicated. Wire `harness/oracleBridge.ts` directly to `@ghostpay/financial-oracle` once `#918` merges.
