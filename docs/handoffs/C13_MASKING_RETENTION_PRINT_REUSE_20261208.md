# C13 — Masking, clipboard, retention and address-reuse controls — Completion & Qualification Handoff

Date: 2026-12-08  
Branch: `feat/c13-masking-retention-print-reuse`  
PR: `#924` (`https://github.com/djshellshoxxx/GhostPay/pull/924`)  
Base SHA (`origin/main`): `b40f2eca49318539a3c118d5a5bc797d7bd08f25`  
Engineering HEAD (pre-docs): `8a208b1f98c2e619ae1608bcaf5985f79bb0868d` (`8a51c2fa` claim, `0f548dfe` Slice 1, `a644d837` 110k fuzz, `644ff02b` E2E, `8a208b1f` audit repairs)

## 1. Status Separation

| Dimension | Status | Scope / Qualification Constraint |
| --- | --- | --- |
| `IMPLEMENTATION_COMPLETE` | `true` (disjoint C13 core) | Hardened `apps/web/src/lib/destinationReuse.ts` (`parseStrictJson`, UTF-8 `18,000`-byte cap, exact 2-key schema + duplicate-entry rejection, write read-back verification preserving `notice ?? 'unavailable'`, non-string `destination` guard, and `Array.isArray(ownAddresses)` check), `apps/web/src/lib/metadataRetention.ts` (prototype-safe `isRetentionScope`, `128`-byte UTF-8 policy cap, write read-back verification + guarded `window.dispatchEvent`, callable `subscribe` check, `changed()` depth cap at 8, no-op `changed()` suppression on failed non-disposed `clear()` while preserving re-entrant revision awareness), `apps/web/src/lib/useInvoicePreviewRetention.ts` (null/non-object `identity` check, `hasClear` effect dependency + runtime check, `isRetentionScope` guard, `active` cleanup flag, and listener/timer availability guards), `apps/web/src/lib/usePrintTarget.ts` (`TypeError` for non-callable `onFinished`, post-`finishActivePrint()` exclusivity re-check, headless missing-`window.print` cleanup, `pagehide` & `subscribeAppLock` auto-revocation, and error-isolated `onFinished`/`finish` cleanup), and `apps/web/src/lib/downloadNames.ts` (`requested.slice(-8)` bounded extension regex). Preserved accepted clipboard safeguards (`clipboardPrivacy.ts`, `#874`/`#893`) untouched. |
| `AUDIT_COMPLETE` | `true` (internal AI only) | Independent read-only AI audit completed (`research` subagent `5c3ab8b0808160e4e4f6f71dc0298957`): `0` Critical, `0` High, `0` Medium, `5` Low; zero active-worker overlap or Nov 25 stop-work violations. All 5 Low findings (`LOW-1`..`LOW-5`) plus non-object runtime `identity` defense reproduced RED (`5/17` failed) and repaired (`8a208b1f`). AI review is NOT equivalent to an independent professional security audit. |
| `QA_COMPLETE` | `true` (Chromium full & lean) | Real Chromium (`GHOSTPAY_CHROMIUM=/opt/ms-playwright/chromium-1255/chrome-linux64/chrome`, `--project=desktop`) passed `29/29` under `full` (`c13-privacy-controls.spec.ts` 4 + `print-targets.spec.ts` 19 + `privacy-mask-history.spec.ts` 1 + `retention-resume.spec.ts` 5, `1.6m`) and `4/4` under `lean` (`c13-privacy-controls.spec.ts`, `1.2m`) on `8a208b1f`. |
| `MERGE_READY` | `true` | All authorized local engineering, red->green regressions, 13-file affected suite + V8 coverage (`100%` lines), 110,000-case fuzz campaign, root typecheck, `@ghostpay/web` lint, `full`/`lean` builds, security scans, and Chrome E2E suites passed cleanly on `8a208b1f`. |
| `INTEGRATED` | `false` | Blocked on integration lock (`automation/ghostpay-integration-lock` gen 81), PR coordinator review (`#907`), and CI. |
| `FULLY_QUALIFIED` | `false` | `EXTERNAL_QUALIFICATION_BLOCKED`: Firefox/WebKit/actual Tor Browser QA, physical mobile hardware, physical OS screen-reader/assistive-technology verification, independent professional security audit, cross-PR integration of untouched parallel surfaces (`#904`, `#906`, `#894`, `#841`, `#909`), and external integration lock. |

## 2. Recovered Work & Disjoint Ownership

- **Hardened C13 privacy/retention/print/reuse core (`0f548dfe`, `a644d837`, `8a208b1f`)**:
  - `apps/web/src/lib/destinationReuse.ts`: Strict prototype-safe JSON parsing via `parseStrictJson`, UTF-16 precheck + `18,000`-byte UTF-8 cap, exact 2-key object check (`salt`, `entries`) + unique entry check, storage read-back verification on `setItem` (`notice ?? 'unavailable'`), non-string `destination` fail-closed `undefined`, and `Array.isArray(ownAddresses)` check in `isOwnOneTimeAddress`.
  - `apps/web/src/lib/metadataRetention.ts`: Added exported `isRetentionScope`, enforced `128`-byte UTF-8 policy payload limit, added optional `getItem?` read-back check + guarded `window.dispatchEvent` in `writeRetentionDelay`, callable `subscribe` check, `changed()` re-entry depth limit (`8`), and no-op `changed()` suppression on failed non-disposed `clear()` unless re-entrant mutations bumped `revision`.
  - `apps/web/src/lib/useInvoicePreviewRetention.ts`: Added `identity` non-null/object check, `hasClear` effect dependency and runtime callable validation, `isRetentionScope` check, post-unmount `active` guard, and `window`/`document` listener/timer guards.
  - `apps/web/src/lib/usePrintTarget.ts`: Added synchronous `TypeError` for non-callable `onFinished`, post-`finishActivePrint()` exclusivity re-check (`finishCurrent.current !== undefined || finishActivePrint !== undefined`), headless missing-`window.print` cleanup (`finish(true)`), `pagehide` + `subscribeAppLock` auto-revocation, and error isolation around `finish`/`onFinished`/`element.removeAttribute`/`stopLock`.
  - `apps/web/src/lib/downloadNames.ts`: Bounded extension regex execution to `requested.slice(-8)`.
- **Untouched boundaries**:
  - Preserved `apps/web/src/lib/clipboardPrivacy.ts` (`#874`/`#893`), `apps/web/src/lib/privacyMode.tsx` (`#904`), `apps/web/src/components/{DestinationReuseNotice,MetadataRetentionControls,PrivacyControls,PrintableBill}.tsx` (`#906`), `apps/web/src/lib/sanitize.ts` (`#894`), `apps/web/e2e/print-targets.spec.ts` (`#841`), `packages/address-safety/*` (`#909`), `packages/ux-privacy/*` (`#906`), locales, `securityKeys.ts`, and all Nov 25 stop-work features (`F01/F02/F04/F08/F09/F11/F12/F13/F14/P07`; `P13/P14` dormant).
- **Context7 limitation**: Context7 MCP is unavailable in this VM; `vitest@5.0.5`, `fast-check@4.10.2`, `@playwright/test@1.64.1`, `react@19.3.1`, `@ghostpay/invoice-schema`, and Web Storage / Print event APIs were verified against lockfile-pinned `node_modules` and workspace sources.

## 3. Acceptance Matrix

| Requirement | Existing / Updated Implementation | Verification Evidence | Status |
| --- | --- | --- | --- |
| Clipboard privacy safeguards | `clipboardPrivacy.ts` (`#874`/`#893` untouched) | Preserved untouched per explicit mission constraint | `PRESERVED_UNTOUCHED` |
| Prototype-safe strict destination reuse storage, readback & runtime type safety | `destinationReuse.ts` (`checkDestinationReuse`, `isOwnOneTimeAddress`) | `c13.privacyControls.test.tsx` (5 tests), `destinationReuse.test.ts` (6), fuzz seed `2026120850` (25k cases), Chrome E2E Test 2 (`full` & `lean`) | `VERIFIED` |
| Scope-isolated fail-closed retention policies, readback, observer depth cap & clear atomicity | `metadataRetention.ts`, `useInvoicePreviewRetention.ts` | `c13.privacyControls.test.tsx` (7 tests), `metadataRetention.test.ts` (13), `MetadataRetentionControls.test.tsx` (41), fuzz seeds `2026120851`/`52`/`55` (51k cases), Chrome E2E Test 4 + `retention-resume.spec.ts` (5) | `VERIFIED` |
| Exclusive single-target print selection, headless fallback, `pagehide`/app-lock revocation & callback isolation | `usePrintTarget.ts`, `PrintableBill.tsx`, `ReceiptPanel.tsx` | `c13.privacyControls.test.tsx` (4 tests), `usePrintTarget.test.tsx` (9), `PrintableBill.test.tsx` (10), `ReceiptPanel*.test.tsx` (29), fuzz seed `2026120853` (10k cases), Chrome E2E Test 3 + `print-targets.spec.ts` (19) | `VERIFIED` |
| Neutral allowlisted download filenames & O(1) bounded matching | `downloadNames.ts` (`neutralDownloadName`) | `c13.privacyControls.test.tsx` (1 test), `downloadNames.test.ts` (8), fuzz seed `2026120854` (24k cases) | `VERIFIED` |
| Privacy mode quick-hide & fresh reveal persistence | `privacyMode.tsx` (`#904`), `PrivacyControls.tsx` (`#906`) | `privacyMode.test.tsx` (20), `PrivacyControls.donor300.test.tsx` (14), `useWalletPrivacy.test.tsx` (16), Chrome E2E Test 1 + `privacy-mask-history.spec.ts` (1) | `VERIFIED` |

## 4. Test, Fuzz, Build, Audit & QA Summary

All checks below ran cleanly on engineering HEAD `8a208b1f98c2e619ae1608bcaf5985f79bb0868d`:

- **Affected 13-file unit/component suite**: **13/13 files, 183/183 passed**, 0 failed, 0 skipped (`47.27s`):
  - `c13.privacyControls.test.tsx` (17), `destinationReuse.test.ts` (6), `metadataRetention.test.ts` (13), `usePrintTarget.test.tsx` (9), `downloadNames.test.ts` (8), `privacyMode.test.tsx` (20), `useWalletPrivacy.test.tsx` (16), `MetadataRetentionControls.test.tsx` (41), `PrintableBill.test.tsx` (10), `PrivacyControls.donor300.test.tsx` (14), `ReceiptPanel.test.tsx` (6), `ReceiptPanel.invoice.test.tsx` (16), `ReceiptPanel.profile.test.tsx` (7).
- **Scoped V8 coverage across all 5 owned files**:
  - **Combined (`All files`)**: `97.81%` Stmts / `92.88%` Branch / `100%` Funcs / `100%` Lines.
  - `destinationReuse.ts`: `100%` Stmts / `100%` Branch / `100%` Funcs / `100%` Lines.
  - `downloadNames.ts`: `100%` Stmts / `100%` Branch / `100%` Funcs / `100%` Lines.
  - `metadataRetention.ts`: `98.18%` Stmts / `97.4%` Branch / `100%` Funcs / `100%` Lines.
  - `useInvoicePreviewRetention.ts`: `93.18%` Stmts / `76.59%` Branch / `100%` Funcs / `100%` Lines.
  - `usePrintTarget.ts`: `98.18%` Stmts / `88.88%` Branch / `100%` Funcs / `100%` Lines.
- **Seeded `nocov` fuzz campaign** (`apps/web/src/lib/c13.privacyControls.fuzz.nocov.test.tsx`, `8.22s`): **1/1 file, 6/6 tests, 110,000 real cases**:
  - `2026120850` (25,000 `destinationReuse` hostile storage & array cases), `2026120851` (25,000 `metadataRetention` scope & UTF-8 policy cases), `2026120852` (25,000 `InvoicePreviewRetention` state-machine rounds), `2026120853` (10,000 `usePrintTarget` lifecycle & revocation cases), `2026120854` (24,000 `neutralDownloadName` allowlist/bounded-suffix cases), `2026120855` (1,000 `usePresentationRetention` React hook isolation transitions).
- **Typecheck / Lint / Builds / Security** (`8a208b1f`):
  - Root `npm run typecheck` passed across all workspaces; `npm run lint -w @ghostpay/web` passed.
  - `GHOSTPAY_LOCAL_BUILD_PROFILE=full npm run build -w @ghostpay/web`: `1109` modules transformed, `scan-bundle.mjs` passed (`21 files`).
  - `GHOSTPAY_LOCAL_BUILD_PROFILE=lean npm run build -w @ghostpay/web`: `870` modules transformed, `scan-bundle.mjs` passed (`19 files`).
  - `npm run ci:scan-secrets`: `OK: no committed env files or key material found.`
  - `npm run ci:check-tx-origin`: `OK: no tx.origin in 40 Solidity source file(s).`
- **Playwright Chrome QA** (`GHOSTPAY_CHROMIUM=/opt/ms-playwright/chromium-1255/chrome-linux64/chrome`, `--project=desktop`, `8a208b1f`):
  - `full` (`c13-privacy-controls.spec.ts` 4 + `print-targets.spec.ts` 19 + `privacy-mask-history.spec.ts` 1 + `retention-resume.spec.ts` 5): **29/29 passed** (`1.6m`).
  - `lean` (`c13-privacy-controls.spec.ts` 4): **4/4 passed** (`1.2m`).

## 5. Audit Dispositions & External Blockers

- **Repaired in `8a208b1f`** (after RED reproduction `5/17` failed):
  - `LOW-1` (`metadataRetention.ts`): Added optional `getItem` write read-back verification in `writeRetentionDelay` and guarded `window.dispatchEvent` availability.
  - `LOW-2` (`metadataRetention.ts`): Tracked `revBefore` in `InvoicePreviewRetention.clear` so re-entrant `register()` inside a failing `clear()` triggers final `changed()` on restoration.
  - `LOW-3` (`usePrintTarget.ts`): Re-checked `finishCurrent.current !== undefined || finishActivePrint !== undefined` after `finishActivePrint?.()` so a re-entrant `print()` inside `onFinished` retains exclusivity.
  - `LOW-4` (`destinationReuse.ts`): Added `typeof destination !== 'string'` early return `undefined` before `destination.trim()`.
  - `LOW-5` (`c13.privacyControls.test.tsx`, `c13.privacyControls.fuzz.nocov.test.tsx`): Split silent drop vs truncation unit assertions cleanly and cleaned up own `window.print` property deletion in Campaign 4 `finally`.
  - Defense-in-depth (`useInvoicePreviewRetention.ts`): Guarded `identity === null || typeof identity !== 'object'` in `usePresentationRetention`.
- **External blockers**: Firefox, WebKit, actual Tor Browser, physical mobile hardware, physical OS screen reader/keyboard verification, independent professional security audit (AI audit is not equivalent), cross-PR integration of parallel branches (`#904`, `#906`, `#894`, `#841`, `#909`), and external `automation/ghostpay-integration-lock` / coordinator merge clearance.
