# Recovery and navigation composition — 2026-11-28

Owner priority: #4 first, then #1, #2, #3, #5 and #6 from the November 28 status review.

## Candidate

Base main: `0934ea094cb1db90293b74d2d1e9d9324e09a883`.
Branch: `integration/owner-priority-20261128`.
Implementation checkpoint: `ced4c4f8`.

The branch preserves the histories and source heads of #770 (`0a158a51`), #773 (`03c13775`), #779 (`3abf5528`) and #776 (`420961dd`). Original PR branches remain unchanged. Additive ACTIVE_WORK conflicts retain both claims.

Two composition corrections are included: the new recovery picker reports an unsupported later export version before requesting credentials, and the static master-backup help uses the new **Recover from a file** heading. Unit regressions cover all three export families and retain rejection of unknown/malformed formats. A browser regression checks recovery from an unsupported selection by replacing it with a valid public record.

## Verification of this composition

| Check | Result |
| --- | --- |
| `npm ci --ignore-scripts --no-audit --no-fund` | Passed; Node 24.22.3 satisfies the repository engine. |
| `npm run build:libs` | Passed. |
| `npm run typecheck -w @ghostpay/web` | Passed. |
| Focused web recovery, Settings, ReceiptPanel, CreateInvoice, SellerKeys and security-key suites | 12 files, 125 tests passed. |
| ux-vault portable export and property suites | 2 files, 67 tests passed. |
| `node --test scripts/recovery/stealth-export-recover.test.mjs` | 24 passed. |
| `npm run lint -w @ghostpay/web` | Passed. |
| `node scripts/i18n/check.mjs` | 4 catalogs, 0 errors; 994 warnings remain, including untranslated strings. This is not native-language review. |
| `GHOSTPAY_LOCAL_BUILD_PROFILE=lean npm run build -w @ghostpay/web` | Passed, including bundle scan (18 files). |
| `git diff --check` | Passed. |
| Local Playwright selection of 7 relevant specs | Application built, but all 24 cases stopped at browser launch: the installed Chromium wrapper points to a missing executable. No browser journey passed locally. |

The new browser replacement regression was added after that blocked launch attempt. It needs hosted browser execution together with the composed application. Donor CI is evidence for the donor heads only; it does not certify this composition. Full resulting-head CI and independent source review remain integration gates.

## Integration status

The integration lease ref was freshly checked at `489f8d50b8382433381b981d00ad9b170197d7e2`, generation 79, held by the existing coordinator. Its elapsed timestamp does not release ownership. This candidate does not acquire or alter the lease and is not merged into main or deployed. Payments remain disabled and the 25-basis-point contract fee is unchanged.

Next in the owner's order is scanner/recovery PR #784. Preserve that worker's source branch and qualify a separate follow-up candidate against its current exact head before any integration.
