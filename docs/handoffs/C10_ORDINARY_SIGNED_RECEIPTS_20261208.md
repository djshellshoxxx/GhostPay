# GP-C10 — Ordinary Signed Receipts and Settlement Verification (Disjoint Qualification & Boundary Hardening)

Date: 2026-12-08  
Branch: `feat/c10-signed-receipts`  
Base `main`: `ed1f19d13cb45c31cc42dff7f79a1c326bfa1cb3` (post-#887 merge)  
Coordinator lock respected: `automation/ghostpay-integration-lock` (externally held; no merge or lock takeover performed).

---

## 1. Receipt & Proof Trust Boundaries (Never Conflated)

| Format / Module | Cryptographic Mechanism | What a Valid Check Establishes | What It NEVER Establishes | Primary Code |
| --- | --- | --- | --- | --- |
| **Ordinary Signed Seller Receipt** (`GhostPay/receipt/v1\n`) | Domain-separated Keccak-256 + secp256k1 low-S ECDSA signature over canonical JSON (`version: 1`) | Control of `signerPublicKey` + integrity of signed fields (`invoiceDigest`, `chainId`, `txHash`, `stealthAddress`, `asset`, `amountMinorUnits`, `issuedAt`). With `bindReceiptToInvoice`, verifies match against opened invoice key or explicitly pinned `trustedSignerPublicKey`. | Independently proving an on-chain payment occurred, finality, or real-world seller identity. Never credits balances or marks invoices paid. | `packages/invoice-schema/src/receipts.ts`, `apps/web/src/lib/receipts.ts`, `apps/web/src/components/ReceiptPanel.tsx`, `apps/web/src/views/Pay.tsx`, `packages/cli/src/commands/receipt.ts` |
| **Unsigned Digest Receipt** (`ghostpay.receipt`, `@ghostpay/ux-receipts`) & **Payer Local Receipt** (`payExec.ts:LocalReceipt`) | SHA-256 canonical digest (optional redacted disclosure) or unauthenticated local JSON summary | Accidental-edit / integrity check only (`digest_not_signature`). On-chain status requires an injected `ChainVerifier` querying only `{ chain, txHash }`. | Seller authenticity or key ownership. Unavailable, unconfirmed, or throwing chain providers NEVER yield confirmed status. | `packages/ux-receipts/src/{parse,validate,canonical,disclose,verify,render}.ts`, `apps/web/src/lib/payExec.ts` |
| **Dormant P12 Selective-Disclosure Proof** | ZK/circuit selective disclosure (frozen/dormant) | Out of scope for GP-C10. | Not active or mounted in beta/v1.0. | `packages/selective-disclosure/**` (untouched) |

---

## 2. Worker Conflict Avoidance & Mandatory Blockers

All open PR changed-file lists were inspected via `gh api` before any edits (`ed1f19d` baseline):

| Open PR | Area | Conflict Status & Effect on GP-C10 |
| --- | --- | --- |
| **#898** (`feat/c10-signed-receipt-qualification-20261208`, head `286f2cf`) | Parallel GP-C10 worker | **ACTIVE PEER PR (UNTOUCHED).** Explicitly claims `packages/invoice-schema/src/receipts.ts`, `packages/invoice-schema/src/receipts.c10*`, `packages/ux-receipts/src/verify.ts`, `packages/ux-receipts/src/verify.c10*`, `apps/web/e2e/receipt-c10*.spec.ts`, `apps/web/playwright.c10.config.ts`, `docs/handoffs/C10_RECEIPTS_20261208.md`. Our branch is 100% disjoint from #898 and fixes remaining unclaimed bugs + CLI/Web/Fuzz/Stress/Multi-Browser QA gaps. |
| **#796 / #897** (C05) | `fees.ts`, `schema.ts`, `sign.ts`, `ux-fees/**`, `CreateInvoice.tsx`, `*feeBoundary*.test.ts` | **MANDATORY BLOCKER 1.** Owns exact `grossForNet` max-representable boundary arithmetic and caller qualification. Untouched. |
| **#873** | `ux-vault/src/reconciliation-{portable,receipts*}.ts`, `reconciliationVault*.test.ts`, `ReceiptPanel.archive.durability.test.tsx`, `receipt-archive-durability.spec.ts` | **MANDATORY BLOCKER 2.** Owns durable receipt archive (`skipUnchanged`, single archived receipt per tuple, backup receipt signature verification R1–R6). Untouched. |
| **#886** (C01) | `apps/web/src/views/{Pay,Scan}.tsx`, `Pay.test.tsx`, `ReceiptPanel.tsx`, `apps/web/src/lib/{receipts,pay,payExec}.ts` | **MANDATORY BLOCKER 3.** Owns `Pay.tsx` expired fixed-token invoice verification UI (`receiptNetAmount`) and `blockTimestamp` expiry / key-role checks. Untouched. |
| **#831 / #861 / #884** | `packages/selective-disclosure/**` | Dormant P12. Untouched. |
| **#885** (C06), **#818** | Wallet authorization, `txGuard`, `transactionOutcome`, `approvalGeneration` | Active peer PRs. Untouched. |
| **#894**, **#895**, **#835** | `ghostpay-embed-v2.js`, `qrClassify.ts`, `sanitize.ts`, `Sweep.tsx`, `packages/ux-receipts/src/{core,receipt}.test.ts` | Active peer PRs. Untouched. |

### Stop-Work Directive Compliance (2026-11-25)
All 10 stopped/excluded items (`F01/F02/F04/F08/F09/F11/F12/F13/F14/P07`) remain dormant and excluded from user-facing routes and release qualification.

---

## 3. Compact Requirement Matrix (Baseline `ed1f19d` + PR #898 Awareness)

> Legend: `Verified on ed1f19d` = directly executed in Milestone M1 (`395` passing tests across 4 baseline invocations). `Partial / Defect` = confirmed gap in disjoint `packages/ux-receipts` or external dependency blocker.

| Requirement | Implemented | Evidence | Missing | Required test |
| --- | --- | --- | --- | --- |
| Seller receipt generation | Yes (bounded by `#886` for expired UI) | `ReceiptPanel.tsx:177-212`, `packages/cli/src/commands/receipt.ts:27-114`, `ReceiptPanel.test.tsx`, `ReceiptPanel.invoice.test.tsx`, `receipt-create.test.ts` | Multi-browser positive UI matrix + expired-invoice buyer flow (`#886`) | `receipt-qa-matrix.spec.ts` (Chromium/Firefox/WebKit Full+Lean) |
| Cryptographic signing (`GhostPay/receipt/v1\n`, secp256k1 low-S) | Yes | `packages/invoice-schema/src/receipts.ts:121-126`, fixed vector `receipts.test.ts:15-21`; `#898` added input record snapshot (`e6c8283`) | Follow-up note to `#898`: `PUBKEY` regex accepts `00`/`04` on `trustedSignerPublicKey` (`receipts.ts:59`) | Preserved fixed-vector + CLI/web lifecycle tests (`receipt.c10-lifecycle.test.ts`, `receipts.c10-lifecycle.test.ts`) |
| Receipt export (deterministic canonical JSON) | Yes | `receiptJson`, `ReceiptPanel.tsx:248`, `packages/cli/src/commands/receipt.ts:187-195`, `ux-receipts/src/render.ts` | `#898` fixed caller mutation between verify & serialize; `ux-receipts/src/canonical.ts` still lacks own-descriptor/Symbol/accessor defense (`C10-D7`) | `boundary.c10.test.ts` + `receipts.c10-lifecycle.fuzz.nocov.test.ts` |
| Receipt import (strict bounds, strict JSON, Unicode) | Partial (gap in `ux-receipts`) | `parseVerifiedReceipt`, `parseStrictJson` (`invoice-schema`), `Pay.tsx:788-847`, `ux-receipts/src/parse.ts` | **Disjoint defects `C10-D5`, `C10-D7`:** `ux-receipts/src/parse.ts` uses raw `JSON.parse` (allows duplicate keys), `.length` instead of UTF-8 byte cap, allows lone surrogates, returns mutable live references, and accepts accessors/Symbols | `boundary.c10.test.ts`, `boundary.c10.fuzz.test.ts`, `receipt.c10-lifecycle.test.ts` |
| Local signature & digest verification | Partial (gaps in `ux-receipts` & `#898`) | `invoice-schema/src/receipts.ts:129-138`, `ux-receipts/src/verify.ts:73-124` | **Disjoint defects `C10-D6`, `C10-D7`, `C10-D9`:** `isAmountBase` overflows uint256; `isSafeMemo` allows lone surrogates; `validateRecord`/`validatePolicy` allow accessors/unknown policy keys. **Peer PR `#898` note:** `verify.ts` lacks `NaN`/`Infinity`/`<0` clock guard & `isAddress` check in `checkChain` | `boundary.c10.test.ts`, `boundary.c10.fuzz.test.ts`, `boundary.c10.stress.test.ts` |
| Signed invoice binding | Yes | `bindReceiptToInvoice`, `receiptBindingForInvoice`, `Pay.test.tsx:102-191`, `ReceiptPanel.invoice.test.tsx` | Additional CLI/web binding regression & 50k fuzz coverage | `receipt.c10-lifecycle.test.ts`, `receipts.c10-lifecycle.test.ts`, `receipts.c10-lifecycle.fuzz.nocov.test.ts` |
| Trusted signer validation (`explicitly-trusted-key`, no fallback) | Yes (`PUBKEY` note in `#898`) | `receipts.ts:154-164`, `receipts.test.ts:87-95`, `Pay.test.tsx:131-143` | Compressed prefix enforcement on `trustedSignerPublicKey` (`02`/`03` only) left as follow-up note for `#898`; multi-browser QA coverage | `receipts.c10-lifecycle.test.ts`, `receipt-qa-matrix.spec.ts` |
| Exact chain and asset matching | Yes (`#796` fee boundary pending) | `receipts.ts:148-149`, `web/src/lib/receipts.ts:97-103`, `cli/src/commands/receipt.ts:66-70,147-168` | `#796/#897` resolution for max-amount `grossForNet` boundary | `receipt.c10-lifecycle.test.ts`, `receipts.c10-lifecycle.test.ts`, `receipt-qa-matrix.spec.ts` |
| Exact amount and recipient matching | Yes (`#796` fee boundary pending) | `receipts.ts:150,152`, `web/src/lib/receipts.ts:101-106`, `ux-receipts/src/validate.ts:32` | **Disjoint defect `C10-D6`:** `ux-receipts/src/validate.ts:isAmountBase` accepts decimal ints > `2^256 - 1` | `boundary.c10.test.ts`, `receipt.c10-lifecycle.test.ts`, `receipts.c10-lifecycle.test.ts` |
| Transaction hash binding | Yes | `receipts.ts:151`, `Pay.tsx:830`, `ReceiptPanel.tsx:196`, `cli/src/commands/receipt.ts:167` | Cross-invoice txHash replay & mismatch web/browser assertions | `receipts.c10-lifecycle.test.ts`, `Pay.c10-lifecycle.test.tsx`, `receipt-qa-matrix.spec.ts` |
| Partial and late-payment behavior | Yes (`#886` timestamp adjustment pending) | `cli/src/commands/receipt.ts:69-70`, `docs/user/reconciliation-and-receipts.md:33-46`, `reconciliation-portable.ts` | CLI + web explicit partial/late payment tests + browser QA verification | `receipt.c10-lifecycle.test.ts`, `receipts.c10-lifecycle.test.ts`, `receipt-qa-matrix.spec.ts` |
| Expired invoice behavior | Partial (`#886` owns buyer expired fix) | Seller binding rejects expired (`web/src/lib/receipts.ts:95`, `cli/src/commands/receipt.ts:56`); `Pay.tsx` blocks expired pay view | Expired fixed-token buyer verification tracked in `#886`; seller expired denial verified in browser QA | `receipt.c10-lifecycle.test.ts`, `receipt-qa-matrix.spec.ts` |
| Duplicate receipt handling | Partial (`#873` owns durability R1–R6) | `reconciliation-portable.ts:1186-1215`, `ReceiptPanel.archive*.test.tsx` | Combined qualification blocked until `#873` merges | `receipts.c10-lifecycle.test.ts`, documented `#873` blocker |
| Imported-history reconciliation isolation | Yes (`#873` owns backup sig check) | `docs/user/reconciliation-and-receipts.md:29-46,71-76`, `b0-receipt-recovery.test.ts` | Combined recovery qualification blocked by `#873`; invariant tests in CLI/web | `receipt.c10-lifecycle.test.ts`, `Pay.c10-lifecycle.test.tsx` |
| Reorganized and unconfirmed tx handling | Yes | `cli/src/commands/receipt.ts:86-99`, `receipt-create.test.ts:58-65`, `ux-receipts/src/verify.ts:35-38,116-123` | Web `Pay.tsx` unconfirmed/no-RPC/unavailable buyer QA assertions | `Pay.c10-lifecycle.test.tsx`, `receipt-qa-matrix.spec.ts` |
| Signature alone never establishes settlement | Yes | `MEANING` copy, `Pay.tsx:1491-1493`, `ux-receipts/src/verify.ts:74` (`digest_not_signature`) | Additive UI wording + stress assertions | `Pay.c10-lifecycle.test.tsx`, `receipt-qa-matrix.spec.ts` |
| Unavailable chain evidence never confirms | Yes | `ux-receipts/src/verify.ts`, `payExec.ts:388`, `Pay.tsx:1611-1625` | 40k/60k fuzz + web QA | `boundary.c10.fuzz.test.ts`, `receipt-qa-matrix.spec.ts` |
| Stale async isolation & no overwrite of valid evidence | Yes (for local flows) | `Pay.tsx:805-845`, `ReceiptPanel.tsx:137-175`, `Pay.test.tsx:164-191`, `ReceiptPanel.invoice.test.tsx` | High-concurrency stress & rapid switching tests | `ReceiptPanel.c10-stress.nocov.test.tsx`, `Pay.c10-stress.nocov.test.tsx`, `receipt-qa-matrix.spec.ts` |
| No URL fetching / privacy disclosure | Yes | `receiptInvoiceFragment` (`web/src/lib/receipts.ts:75-87`), `ChainVerifier` `{ chain, txHash }` only | Explicit `fetch`/`window.open` spies in unit/fuzz/stress + Playwright network listener | `receipts.c10-lifecycle.test.ts`, `Pay.c10-lifecycle.test.tsx`, `receipt-qa-matrix.spec.ts` |

---

## 4. Defect & Follow-Up Register

### Disjoint Defects Assigned to This Branch (`feat/c10-signed-receipts`)
- **C10-D5 (`packages/ux-receipts/src/parse.ts`):** Uses `JSON.parse` (allows duplicate JSON keys such as `{"v":1,"v":2}`), measures `input.length` rather than UTF-8 byte length against `MAX_RECEIPT_CHARS`, and accepts lone UTF-16 surrogates.
- **C10-D6 (`packages/ux-receipts/src/validate.ts`):** `isAmountBase` validates up to 78 digits without bounding `BigInt(s) <= (1n << 256n) - 1n`, accepting uint256 overflows.
- **C10-D7 (`packages/ux-receipts/src/{parse,canonical,disclose}.ts`):** Does not reject accessors/Symbols/non-enumerable/Proxy traps consistently; `parseReceipt` returns live caller object references; `validatePolicy` accepts extra unknown keys on policy and truncation objects. *(Must preserve `verify.receipt-snapshot.test.ts:96` explicit-`undefined` asset check, `receipt.test.ts:218` `__proto__` `UNKNOWN_FIELD`, and `canonical.sparse.test.ts` sparse-array `'unsupported value type'` error.)*
- **C10-D9 (`packages/ux-receipts/src/validate.ts`):** `isSafeMemo` does not require `s.isWellFormed()`, allowing lone UTF-16 surrogates.

### Follow-Up Review Observations Left Untouched (Owned by Parallel PR `#898`)
- `packages/invoice-schema/src/receipts.ts:59`: `PUBKEY = /^[0-9a-f]{66}$/` still permits `00`/`04` prefixes for `trustedSignerPublicKey`.
- `packages/ux-receipts/src/verify.ts:107-120,179-183`: `nowMs`/`maxSkewMs` does not fail closed on `NaN`, `Infinity`, or negative `maxSkewMs`; `checkChain` calls `matchesAddress` on `sender`/`recipient` without checking `isAddress` first.
- These are NOT modified on `feat/c10-signed-receipts` to preserve 100% file disjointness with `#898`, and will be recorded in the PR review notes / handoff.

---

## 5. Milestone Ledger

### Milestone M1 — Initial Assessment & Baseline Verification
- Source SHA at assessment: `ed1f19d13cb45c31cc42dff7f79a1c326bfa1cb3` (`origin/main`).
- Workspace libs built: `npm ci && npm run build:libs` — exit 0.
- Baseline suites executed (all passing, 0 failed, 0 skipped):
  - `npm test -w @ghostpay/ux-receipts` — **8 files, 171 passed** (99.75% stmts, 98.30% branches, 98.07% funcs, 99.68% lines).
  - `npm exec -w @ghostpay/invoice-schema -- vitest run src/receipts.test.ts --reporter=dot` — **1 file, 48 passed**. *(Full `@ghostpay/invoice-schema` suite with v8 coverage ran through `envelope.test.ts` (33 passed) before cancellation due to multi-minute `fuzz.test.ts` scrypt coverage runtime; full package run remains recorded explicitly before final handoff if executed without hanging.)*
  - `npm exec -w @ghostpay/cli -- vitest run src/receipt-create.test.ts src/receipt-parity.test.ts src/b0-receipt-recovery.test.ts src/exchange-security.test.ts` — **4 files, 127 passed**.
  - `npm exec -w @ghostpay/web -- vitest run src/lib/receipts.test.ts src/components/ReceiptPanel.test.tsx src/components/ReceiptPanel.invoice.test.tsx src/components/ReceiptPanel.profile.test.tsx src/components/ReceiptPanel.archive.test.tsx src/components/ReceiptPanel.archive.regeneration.test.tsx src/components/ReceiptPanel.i18n.test.tsx src/views/Pay.proofReceipt.test.tsx` — **8 files, 49 passed**.
- Next executable action: M2a RED/GREEN repair of `C10-D5`, `C10-D6`, `C10-D7`, `C10-D9` in `packages/ux-receipts/src/`.
