# C05 — Signed invoices, exact amounts and ordinary fees — Completion & Qualification Handoff

Date: 2026-12-08  
Branch: `feat/c05-signed-invoices-fees`  
PR: `#897` (`https://github.com/djshellshoxxx/GhostPay/pull/897`)  
Base SHA (`origin/main`): `71c839a071dd6d10291ed3cbeb7c11f7413599c1`  
Merged `origin/main` SHA: `79389d42ad60d58017e002f5ce031f0ebdddaf4c` (merged at `9bc3f49b`)  
Engineering HEAD (pre-docs): `ad58c35eedd61c9574bbd81c4820277a280093f8`

## 1. Status Separation

| Dimension | Status | Scope / Qualification Constraint |
| --- | --- | --- |
| `IMPLEMENTATION_COMPLETE` | `true` | All C05 arithmetic, schema/signature, link case-sensitivity, caller boundaries, CLI `run()` mapping, and `CreateInvoice` stale invalidation implemented. |
| `AUDIT_COMPLETE` | `true` (internal AI only) | Independent read-only AI audit completed (`research` subagent `9cb159a3`); Actionable Medium #1 + Low #2 single-read fixed (`2fb4fff6`). AI audit is NOT an independent professional security audit. |
| `QA_COMPLETE` | `true` (Chromium full & lean) | Real Google Chrome (`1280x720` desktop and `375x667` mobile viewport) passed under both `full` and `lean` profiles (`ad58c35e`). |
| `MERGE_READY` | `true` | All authorized local engineering, audit repairs, fuzz, build, security, and Chrome E2E gates pass; worker boundaries & stop-work directive respected. |
| `INTEGRATED` | `false` | Blocked on integration lock held by `codex-ghostpay-f483cf413900` (`automation/ghostpay-integration-lock` gen 81) and PR review/CI. |
| `FULLY_QUALIFIED` | `false` | `EXTERNAL_QUALIFICATION_BLOCKED`: local `anvil` absent, Firefox/WebKit/Tor Browser/physical devices unavailable locally, independent professional security audit unavailable, integration lock external. |

## 2. Recovered Work & Disjoint Ownership

- **Recovered PR `#796` (`ce2b3418`, commit `2804765`)**: Closed-form `grossForNet(net)` eliminating the boundary `MAX_ROUTER_GROSS` off-by-one rejection, plus caller boundary regression suites (`chain-adapters`, `web` `pay`/`receipts`, `ux-vault`, `cli`, `amount-blur`).
- **Recovered PR `#845` invoice-link half (commit `8b32531`)**: Case-sensitive `#gpi=v1.` enforcement in `packages/payment-uri/src/invoice-link.ts` while folding only scheme and host, `DEVIATIONS.md` item 10, and `invoice-link.fragment-case.test.ts`. Intentionally omitted `packages/tx-review/src/decode.ts` (owned by open PR `#891`).
- **Active-worker & stop-work compliance**: Zero edits or activations on excluded products (`F01/F02/F04/F08/F09/F11/F12/F13/F14/P07`) or overlapping PR files (`decode.ts`, `locales/*.json`, `requestFile.ts`, `useInvoiceDraft.ts`, `invoiceCreate.ts`, `pay.ts`, `receipts.ts`, `Pay.tsx`).
- **Context7 limitation**: Context7 MCP unavailable in this VM; APIs (`viem@2.57.13`, `vitest@5.0.5`, `@playwright/test@1.64.1`, `fast-check@4.10.2`, `@noble/curves@2.4.0`, `@noble/hashes@2.4.0`) verified against lockfile-pinned `node_modules` and workspace source.

## 3. Acceptance Matrix

| Requirement | Existing / Updated Implementation | Verification Evidence | Status |
| --- | --- | --- | --- |
| Closed-form exact 25 bps router fee math (`routerFee`, `routerNet`, `routerSplit`, `grossForNet`, `MAX_ROUTER_GROSS`, `MAX_NET`) | `packages/chain-adapters/src/fees.ts` | R1 red->green (`grossForNet(routerNet(MAX_ROUTER_GROSS))`); `fees.test.ts` + `fee-callers.regression.test.ts`; 100k seeded fuzz (`fees.ts`, seeds `2026120806`–`07`) | `VERIFIED` |
| `ux-fees` exact inverse parity & `MAX_AMOUNT` (`2^200`) total formatting without overflow | `packages/ux-fees/src/{amount,preview}.ts` | R4 red->green; `preview.c05.test.ts` (22 tests + 10k parity fuzz seed `2026120805`); 9/9 files, 117/117 passed (`98.79%` stmts) | `VERIFIED` |
| Strict `#gpi=v1.` case sensitivity while lowercasing scheme/host | `packages/payment-uri/src/invoice-link.ts`, `apps/web/src/lib/fragment.ts` | R2 red->green; `invoice-link.fragment-case.test.ts` (10 tests); 17/17 files, 302/302 passed (`97.5%` stmts); 10k fuzz; Chrome E2E paste refusal (`#GPI=V1.`) | `VERIFIED` |
| Canonical encoding, `ZERO_ADDRESS` token refusal, `Symbol` key refusal, hostile `toString`/getter safety, field binding | `packages/invoice-schema/src/{schema,sign,envelope,json,expiry}.ts` | R3 red->green; `c05.validation.test.ts` (6 tests incl. single-read stateful getter); 17/17 files, 848/848 passed (`98.15%` stmts); 20k schema fuzz | `VERIFIED` |
| Exact decimal formatting/parsing (`<=36` decimals, no rounding/truncation) | `apps/web/src/lib/format.ts` | `format.test.ts` (16/16); 100k seeded fuzz (`2026120808`–`09`) | `VERIFIED` |
| Caller fee-policy parity (`seller_pays` / `payer_pays`) & typed CLI `run()` rejections | `chain-adapters/adapter.ts`, `web/{pay,receipts}.ts`, `ux-vault/reconciliation-portable.ts`, `amount-blur/split.ts`, `cli/{payment-context,run,commands/receipt,commands/reconcile}.ts` | Audit Medium #1 red->green (`2fb4fff6`); `cli` 41/41 files (1056/1056 passed); `amount-blur` 11/11 (110/110); `ux-vault` recon 3/3 (75/75); `web` feeBoundary 106/106; Chrome E2E `dl.amounts` + `FeeDisclosure` parity | `VERIFIED` |
| Stale signed-invoice, QR & download invalidation on synchronous/async edits (`G03-D1`) | `apps/web/src/views/CreateInvoice.tsx` | R5 red (12/12) -> green (`CreateInvoice.stale.test.tsx` + 9 CreateInvoice suites); Chrome E2E edit amount & fee policy clears all 4 artifacts | `VERIFIED` |

## 4. Test, Fuzz, Build, Audit & QA Summary

- **`@ghostpay/invoice-schema`** (`--maxWorkers=1 --testTimeout=180000`, commit `2fb4fff6`): 17/17 files, 848/848 passed (`98.15%` stmts / `97.83%` branch / `100%` funcs / `99.32%` lines); standalone `lint` and `typecheck` passed.
- **`@ghostpay/chain-adapters`** (commit `e003e87f`, unchanged since): 29/29 files, 680 passed, 22 skipped (`payments.anvil.test.ts` 16, `router.anvil.test.ts` 2, `quote.anvil.test.ts` 4 — `anvil` binary absent locally); `97.47%` stmts / `96.56%` branch / `99.03%` funcs / `98.94%` lines.
- **`@ghostpay/payment-uri`** (commit `e003e87f`, unchanged since): 17/17 files, 302/302 passed (`97.5%` stmts / `97.11%` branch / `100%` funcs / `99.14%` lines).
- **`@ghostpay/ux-fees`** (commit `e003e87f`, unchanged since): 9/9 files, 117/117 passed (`98.79%` stmts / `98.24%` branch / `98.14%` funcs / `99.76%` lines; includes 10,000-case seed `2026120805`).
- **`@ghostpay/amount-blur`** (commit `2fb4fff6`): 11/11 files, 110/110 passed (`98.21%` stmts / `95.87%` branch / `100%` funcs / `99.7%` lines).
- **`@ghostpay/cli`** (`--maxWorkers=2 --testTimeout=240000`, commit `2fb4fff6`): 41/41 files, 1056/1056 passed (`98.59%` stmts / `97.34%` branch / `99.11%` funcs / `99.49%` lines). Note earlier 1-worker run hit 600s wall-clock limit; 2-worker run passed completely.
- **`@ghostpay/ux-vault`** (reconciliation targeted suites, commit `2fb4fff6`): 3/3 files (`reconciliation-fees`, `reconciliation-amounts`, `reconciliation-amounts.fuzz`), 75/75 passed. Full scrypt keystore run in earlier `task-323` hit 600s timeout after passing 58 stealth-export tests, 7 property tests, and 11 keystore/reconciliation fuzz tests (`@ghostpay/ux-vault` production source unchanged).
- **`@ghostpay/web` C05 unit/view/stale suites** (18 files, commit `2fb4fff6`): 18/18 files, 311/311 passed.
- **`@ghostpay/web` C05 `nocov` fuzz suite** (`apps/web/src/lib/c05.signedInvoicesFees.fuzz.nocov.test.ts`, seeds `2026120806`–`2026120811`): 4/4 tests, 230,000 cases (+ 10,000 `ux-fees` parity = 240,000 total cases).
- **Typechecks / Lints / Builds / Security** (commit `2fb4fff6` + `c05-signed-invoices.spec.ts`): 8 workspace `typecheck` passed, 6 workspace `lint` + E2E eslint passed, `full` (21 files) & `lean` (19 files) Vite builds & `scan-bundle.mjs` passed, `ci:scan-secrets` & `ci:check-tx-origin` (40 Solidity files) passed.
- **Playwright Chrome QA** (`apps/web/e2e/c05-signed-invoices.spec.ts`, `GHOSTPAY_CHROMIUM=/usr/bin/google-chrome`, `--project=desktop`, commit `ad58c35e`): `full` 4/4 passed; `lean` 4/4 passed. Covers `seller_pays` & `payer_pays` 0.25% exact arithmetic + `FeeDisclosure` + `FAKE_ROUTER`/`FAKE_FEE_RECIPIENT`, `G03-D1` stale clear on amount/fee-policy edits, fail-closed uppercase `#GPI=V1.` paste & mutated invoice amount, `375x667` mobile viewport layout & zero unexpected egress.

## 5. Audit Dispositions & External Qualification Blockers

- **Medium #1** (`packages/cli` uncaught `ChainAdapterError` in `run.ts` + `receipt.ts` + `reconcile.ts`): Fixed & regression-tested (`2fb4fff6`).
- **Low #1** (`ux-fees/src/preview.ts:253-257` unreachable `roundingExtra` defensive branch + stale JSDoc/deviation notes): Preserved intentionally as defense-in-depth invariant guard for arbitrary schedules.
- **Low #2** (`verifyInvoiceSignature` double property read): Single-read fix + stateful getter test landed (`2fb4fff6`). Plain in-memory hostile JS proxy/outer wrapper checks left minimal to preserve `SchemaError`/boolean return contracts tested by `sign.test.ts`.
- **Low #3** (`apps/web/src/lib/receipts.ts` pre-`new URL` whitespace): Left untouched to respect active worker ownership on PR `#886`.
- **External blockers**: Hosted Anvil integration tests (`chain-adapters`), Firefox, WebKit, Tor Browser, physical mobile hardware, independent professional security audit, and `automation/ghostpay-integration-lock` release/coordination.
