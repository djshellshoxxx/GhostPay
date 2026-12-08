# C01 Stealth Receiving — Qualification & Reconciliation Ledger

**Branch:** `feat/c01-stealth-receiving`  
**Base SHA:** `c421830afb2082118ca07a249b7d805ab302dc95` (`origin/main`)  
**Stop-Work Boundary:** Verified against [AGENTS.md](../../AGENTS.md) and [STOP_WORK_20261125.md](../ai/STOP_WORK_20261125.md). F01, F02, F04, F08, F09, F11, F12, F13, F14, and P07 remain stopped/excluded; PolicyAccount (`0x47500002`), F18, and P13 remain dormant/off.  
**Integration Lock:** `automation/ghostpay-integration-lock` at `2878d92f2278defdabfed3c5f6515305f7cfe322` (generation 81, `base_sha` `1556904e...`, `expires_at` `2026-12-04T08:40:54.002Z` — stale/expired by >4 days).  
**Branch Protection:** `404 Branch not protected` on `main`.

---

## 1. Related PR Reconciliation

| PR | Head / Author State | C01 Relevance | Disposition |
|---|---|---|---|
| **#877** | `fix/audit-core-crypto-scalar-validation` | Enforces canonical `isScalarBytes` / `Uint8Array` checks across `core-crypto` (`stealth.ts`, `secret.ts`, `metadata.ts`). Failed CI `ts-test (rest-0)` due to `packages/hygiene/src/hop-source.test.ts:41,49` reading zeroized scalar via `unsafeRevealSecret`. | Reconciled in M01 (`core-crypto` fixes + `hop-source.test.ts` updated + additional M01 zeroization/RNG/announcement hardening). |
| **#860** | `test/privacy-acceptance-core-f18-20261205` | Mixes dormant F18 configuration tests with C01 `receiving.security-stress.test.ts` & `recovery.security-stress.test.ts`; fails `ghostid-native` & `rest-0`. | Do not import F18; cover equivalent C01 stealth receiving & recovery properties in M07/M08/M09. |
| **#818** | `integration/core-consolidation-20261201` | 100-file broad draft PR (private scan, recovery file picker, replay budget). | Preserved untouched; do not import unrelated UI/product scope. |
| **#854** | `nodata/keen-babbage-gklp72` | Threads `AbortSignal` (`'ABORTED'` error code) across `net-transport`, `chain-adapters` (`rpc.ts`, `logs.ts`, `adapter.ts`), `scanPrivacy.ts`, `scanClient.ts`. Failed CI `ts-test (rest-0)` because `packages/ux-core/src/errors.ts` lacked `'ABORTED'`. | Reconciled in M02/M05 alongside `'ABORTED'` fix in `packages/ux-core/src/errors.ts`. |
| **#881** | `fix/audit-scan-source-quorum-sethash` | Quorum testnet/range/coverage bounds, case-insensitive head hash comparison, stack-safe `setHash` in `packages/scan-source`. All CI green. | Reconciled in M02 (`scan-source` + additional `rejected`/`skipped`/abort/duplicate-conflict checks). |
| **#839** | `salvage/stacked-residue-20261203` | `scannerCore.ts` short-circuits `schemeId !== 1n` before decompressing `spendingPublicKey`. | Reconciled in M02. |
| **#779** | `claude/ghostpay-consolidation-9xhtxg-spec18-lows` | Spec 18 CR-1 validates every entry key before dedupe; CR-3 recognizes future `ghostpay-stealth-*-vN` versions as `unsupportedVersion`. | Reconciled in M06. |
| **#380** | `docs` consolidation ledger | Historical ledger/handoff comments up to GP48 (`c421830a`). | Read and verified; no active source writer conflict. |
| **#847 / #852 / #836 / #822** | Narrow bug/hardening drafts | Outside narrow C01 core or already preserved separately. | Preserved untouched. |

---

## 2. End-to-End Trace & Requirement Matrix

Trace: `meta-address` (`core-crypto/keys.ts`) -> `ephemeral derivation` (`core-crypto/stealth.ts:deriveStealthPayment`) -> `stealth address + 57B metadata` (`core-crypto/metadata.ts`) -> `payment & ERC-5564 Announcement` (`chain-adapters/router.ts`, `apps/web/src/lib/pay*.ts`, `GhostPayRouter.sol`) -> `announcement scan` (`scan-source/*`, `chain-adapters/logs.ts`, `apps/web/src/lib/{scanPrivacy,scanClient,scannerCore}.ts`) -> `ownership confirmation & receipt verification` (`core-crypto/stealth.ts:checkAnnouncement`, `chain-adapters/payments.ts`, `apps/web/src/lib/{receipts,reconciliationVault}.ts`) -> `spend-key derivation` (`core-crypto/stealth.ts:deriveStealthSecret`) -> `encrypted recovery & sweep` (`ux-vault/stealth-export-portable.ts`, `ux-vault/keystore-portable.ts`, `apps/web/src/lib/{session,keyVault,paymentKeyExport,sweep}.ts`, `scripts/recovery/stealth-export-recover.mjs`).

| Area | Primary Paths | Existing Tests | Confirmed M00 Gaps / Defects to Fix |
|---|---|---|---|
| **M01 Scheme-1 Derivation** | `packages/core-crypto/src/{stealth,secret,keys,rng,metadata,hex,errors}.ts` | `vectors.test.ts`, `differential.test.ts`, `independent.test.ts`, `properties.test.ts`, `negative.test.ts`, `hash-edge.test.ts`, `metadata.test.ts`, `secrets.test.ts`, `viewing-key-boundary.test.ts` | `deriveStealthSecret` omits `isScalarBytes(spendingSecret)` validation (silently reduces `>= n`); `checkAnnouncement` & `deriveStealthSecret` omit `isScalarBytes(viewingSecret)`; `generateKeySet` / `sharedHash` / `deriveStealthSecret` missing `try/finally` zeroization on error paths; `rng.ts` lets throwing RNG escape instead of `RNG_FAILURE`; missing `Uint8Array`/string/object runtime guards in `secret.ts`, `keys.ts`, `stealth.ts`, `metadata.ts`. |
| **M02 Scanner & Announcements** | `packages/scan-source/src/{quorum,validate,light,indexer}.ts`, `packages/chain-adapters/src/{logs,payments,scanVerify,adapter,deepscan}.ts`, `apps/web/src/lib/{scannerCore,scanPrivacy,scanClient}.ts`, `apps/web/src/views/Scan.tsx` | `scan-source/*.test.ts`, `logs*.test.ts`, `payments*.test.ts`, `scanHardening.test.ts`, `scanVerify.test.ts`, `scannerCore*.test.ts`, `scanClient*.test.ts`, `Scan*.test.tsx` | `payments.ts:160` downgrades valid payments to `'claimed'` when two providers skew across `finalityDepth`; `logs.ts` drops uppercase `transactionHash`, skips `skipped` rollback trim on mid-fetch reorg, lacks `(blockNumber,logIndex)` sort, can hit zero-progress loop, silently ignores conflicting duplicate logs at same `blockHash:logIndex`; `quorum.ts` lacks testnet/bounds checks (#881), drops `rejected`, multiplies `skipped`; `scannerCore.ts` lacks `schemeId !== 1n` skip (#839); `Scan.tsx` deep scan leaves `resume` checked silently skipping prior blocks; `scanClient.ts` lacks forward-progress guard & calls `compareProviders` when `pageFrom > last.number`. |
| **M03 Payment & Receipt Acceptance** | `apps/web/src/components/{WalletAttempts,ReceiptPanel}.tsx`, `apps/web/src/lib/{receipts,wallet,payExec,pay,attemptStatus,duplicateAttemptJournal}.ts`, `apps/web/src/views/Pay.tsx` | `pay*.test.ts`, `wallet*.test.ts`, `attemptStatus.test.ts`, `duplicateAttemptJournal*.test.ts`, `erc20*.anvil.test.ts`, `WalletAttempts*.test.tsx`, `ReceiptPanel*.test.tsx` | `WalletAttempts.tsx:23` mislabels pre-finality reverted attempts as "Included"; `receipts.ts:95` uses wall-clock `now` instead of payment `blockTimestamp`, blocking bound receipts after invoice expiry; `Pay.tsx` hides receipt verifier when expired; `wallet.ts:pollReceipt` skips null `to`, `from`, canonical `blockHash`, and `Announcement` log checks; `payExec.ts:321` passes stale `now` on `ok_to_permit`. |
| **M04 Key-Role Isolation & Spend Safety** | `apps/web/src/lib/{session,invoiceCreate,sweep,txGuard}.ts`, `apps/web/src/components/{Common,ReceiptPanel}.tsx`, `apps/web/src/views/Sweep.tsx` | `session*.test.ts`, `sweep*.test.ts`, `txGuard.test.ts`, `SellerKeys*.test.tsx`, `Sweep*.test.tsx` | `withSessionSecrets` over-exposes `spendingSecret` in `invoiceCreate.ts` & `ReceiptPanel.tsx`, and `signingKey` in `exportMasterBackup`; `sweep.ts` derives one-time spend key before RPC awaits without idle-lock tracking; `txGuard.ts` & `sweep.ts` omit `manifest.chainId === target.chainId` check; `Common.tsx` `downloadBlob` `blob:` URL lacks immediate app-lock revoke. |
| **M05 Cancellation & Concurrency** | `packages/net-transport/src/fetchTransport.ts`, `packages/chain-adapters/src/{rpc,logs,payments,scanVerify,adapter,errors}.ts`, `packages/ux-core/src/errors.ts`, `packages/ux-vault/src/vault.ts`, `apps/web/src/lib/{scanPrivacy,scanClient}.ts`, `apps/web/src/views/{Scan,Sweep}.tsx` | `scanClient.*Abort.test.ts`, `Scan.test.tsx`, `Sweep*.test.tsx`, `vault.rekey-lock.test.ts` | No `AbortSignal` in `fetchTransport`, `rpc.ts`, `logs.ts`, `createWindowedScanClient`, secondary RPC calls (#854) + missing `'ABORTED'` in `ux-core/src/errors.ts`; `Scan.tsx:393-436` writes stale `Cancelled`/notes/errors to React state after session/chain change; `Sweep.tsx:onCheckStatus` ignores route/privacy guard; `vault.ts` rekey/import/export/delete race conditions. |
| **M06 Encrypted Persistence & Recovery** | `packages/ux-vault/src/{stealth-export-portable,reconciliation-portable,keystore-portable}.ts`, `apps/web/src/lib/{keyVault,paymentKeyExport,stealthExport,tags,invoiceDraft,reconciliationVault}.ts`, `scripts/recovery/stealth-export-recover.mjs` | `ux-vault/*.test.ts`, `keyVault*.test.ts`, `paymentKeyExport*.test.ts`, `stealthExport*.test.ts`, `reconciliation*.test.ts`, `tags*.test.ts`, `scripts/recovery/*.test.mjs` | Spec 18 CR-1 key check before dedupe & CR-3 `unsupportedVersion` (#779); `keyVault.ts:authorizeKeyExport` fails open on IDB read error; `saveEncryptedVault` misreports idle-lock race; `RecoveredMasterKeys.loaded` misses `!isSessionSuspended()` and converts master keys to immutable hex strings; `tags.ts` & `invoiceDraft.ts` leave ephemeral plaintext `Uint8Array`s unzeroized. |
| **M07 Combined E2E Acceptance** | Full C01 flow (`scripts/devnet/e2e.mjs`, `apps/web/src/lib/c01StealthReceiving.acceptance.test.ts`, `scripts/beta/acceptance.sh`) | `devnet-journey.spec.ts`, `pages-devnet.spec.ts`, `erc20*.anvil.test.ts` | Needs combined M07 C01 acceptance test covering all 14 steps + cancellation/reload/RPC failure + Anvil verification (note: live public testnet remains disabled until signed manifest per ADR-0015). |

---

## 3. Milestone Scoreboard

| ID | Milestone | Status | Commit | Notes |
|---|---|---|---|---|
| M00 | Live repository reconciliation | PASSED | `f5d5491a` | Reconciled `#877`, `#860`, `#818`, `#854`, `#881`, `#839`, `#779`; recorded `ACTIVE_WORK.md` & ledger |
| M01 | Scheme-1 derivation | PASSED | `524b75d0` | Canonical scalar/Uint8Array guards, `deriveStealthSecret`/`checkAnnouncement` hardening, try/finally zeroization, RNG error wrapping, 91/91 `core-crypto` + 175/175 `hygiene` tests pass |
| M02 | Announcement/scanner integration | PASSED | `2ee6b90e` | Hardened `scan-source` (196/196), `net-transport` (199/199), `ux-core` (139/139), `chain-adapters` w/ Anvil (622/622), `scannerCore` (19/19); AbortSignal/ABORTED reconciliation (#854), quorum bounds (#881), schemeId pre-filter (#839) |
| M03 | Payment and receipt acceptance | PASSED | `fe270909` | Reverted status labeling, `blockTimestamp` invoice binding, expired seller receipt verification, `pollReceipt` logs/from/blockHash validation, `payExec` permit TTL refresh; 265/265 unit + 34/34 real Anvil ERC-20 tests pass |
| M04 | Key isolation and spending | PASSED | `43a25dd3` | Strict role-scoped key helpers (`withSigningKey`, `withMasterKeys`, `withViewingAndSigningKey`, `importSessionBytes`, `trackEphemeralSecret`), `manifest.chainId === target.chainId` / RPC chainId validation in `txGuard` & `sweep`, post-RPC sweep key derivation, download blob app-lock revoke; 26 files / 526/526 tests pass |
| M05 | Cancellation/concurrency | PASSED | `6b27a7f1` | `ux-vault/vault.ts` post-await live/generation fences, `scanPrivacy`/`scanClient` `AbortSignal` & cache/reorg/range guards, `Scan.tsx` mounted/chain/runId/tags guards; `ux-vault` `vault*` 31/31 + `@ghostpay/web` 26 scan files (406/406) pass |
| M06 | Encrypted recovery | PASSED | `pending` | Spec 18 CR-1/CR-3 (#779), `keyVault` fail-closed IDB & lock race, `paymentKeyExport` `importSessionBytes` & suspend guard, `tags`/`invoiceDraft` plaintext wipe; `ux-vault` 417/417 (20 files in 2 coverage batches), web recovery 18 files (172/172), `scripts/recovery` 49/49, Anvil `erc20Recovery` 7/7 |
| M07 | Combined end-to-end acceptance | ACTIVE | — | Combined 14-step E2E acceptance test, 5 real Anvil `erc20*.anvil.test.ts`, `scripts/beta/acceptance.sh` & `browser-devnet.sh` |
| M08 | Fuzz testing | PENDING | — | |
| M09 | Stress testing | PENDING | — | |
| M10 | QA testing | PENDING | — | |
| M11 | Independent security audit | PENDING | — | |
| M12 | Comprehensive bug audit | PENDING | — | |
| M13 | Remediation and final regression | PENDING | — | |
| M14 | Qualified merge | PENDING | — | |
| M15 | Post-merge verification | PENDING | — | |
