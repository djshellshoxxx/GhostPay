# Seller recovery-file recognition: repair carried onto #773 (2026-12-02)

Branch `ux/nov28-recovery` (PR #773). Start head `03c13775`; main `b462329e`. No new branch or PR. Nothing was rebased or
force-pushed, and nothing was merged to main. The lead integrates.

## Donors and dispositions

#818 (`integration/core-consolidation-20261201`, `560245e7`) changes none of the recovery paths after #789
(`integration/owner-priority-20261128`, `8ce1298f`). Every recovery repair below is therefore taken from #789. Donor refs
are unchanged.

| Donor | Content | Disposition |
| --- | --- | --- |
| `70782493` CR-3/UX-01 | `isUnsupportedStealthExportVersion` in the ux-vault codec, `openStealthExport` refusal, formats §9 sentence, codec and recovery-script tests | Cherry-picked with `-x` as `269eb97b` |
| `8ce1298f` merge resolution | `recoveryFile.ts` refuses a later export version before any passphrase is requested; unit cases; picker e2e "unsupported export shows no password" | Ported by hand as `570b4d2f`, with a provenance line |
| `b37a9700` (mixed) | `help.html` master-backup row, `Implemented` in both builds, which replaces main's false "Not available / Planned" row; its static check | Only the row and its check were carried, as `954c4f3e` |
| `b37a9700` other hunks | idle-lock paragraph, Pay request file, privacy.html, settings, receipts, invoice entry | Not carried (outside recognition) |
| `6488b15d` CR-1 | export de-duplication key check | Not carried (export side). `70782493` applied cleanly without it |
| `0a158a51`, `802907b1`, `420961dd`, securityKeys `home.guide.*`/`receipt.*` | keyboard links, home guide, sweeps | Not carried |
| #818-only | scanner, payment safety, browser readiness, chain-adapter fees/rpc | Not carried |

Added on this branch:
- `55e57d6a`: seeded fuzz test `apps/web/src/lib/recoveryFile.fuzz.test.ts`, using seeds `0x52454331`, `20261202` and `0xc0ffee`.
- `5bb4a7d2`: one paragraph in the user doc on unrecognized and newer files.
- `4d29e3d6`: `git merge --no-ff origin/main`, with no conflicts.

## Commands and actual results

The install ran Node 26 locally. CI uses Node 22.

`npm ci --ignore-scripts` failed with ENOSPC because the C: drive was full. I removed the partial `node_modules`. I then
built a junction-only `node_modules` from the main checkout, whose `package-lock.json` hash is identical, and pointed
`@ghostpay/*` at this worktree's packages. With that in place, `npm run build:libs` passed.

| Check | Result |
| --- | --- |
| `npm run typecheck -w @ghostpay/web` / `lint` | pass / pass |
| `npm run typecheck -w @ghostpay/ux-vault` / `lint` | pass / pass |
| vitest (web): `recoveryFile`, `recoveryFile.fuzz`, `StealthExportRecovery`, `SellerKeys.stealthExport*`, `paymentKeyExport.recovery` | 6 files, 82 passed |
| vitest (ux-vault): `stealth-export-portable*` | 2 files, 66 passed |
| `node --test scripts/recovery/stealth-export-recover.test.mjs` | 24 passed, 0 skipped |
| Playwright desktop: `recovery-file-picker` (5), `stealth-archive-recovery` (1), `static-help` (9) | 13 passed, 2 failed (baseline, below) |
| `bash scripts/scan-secrets.sh` | OK |
| `npm audit` | 33 vulnerabilities (1 critical in `ws`); baseline |

## Baseline failures from main `b462329e` (not fixed here; PR #798)

- `npm audit` fails on `ws` and `viem`.
- The CDL palette and forced-colors axe e2e fail.
- The web `postbuild` `scan-bundle.mjs` rejects the CDL footer origin `https://djshellshoxxx.github.io/circuitdriftlabs/`.
  This stops the Playwright web server and also fails main CI run 46855143661. #798 commit `3b7b67dc` allowlists the
  origin. Until then, a local run needs a temporary config that skips only the scan. I used one and did not commit it.
- `static-help.spec.ts:10` fails for `/help.html` and `/privacy.html`: it expects 2 stylesheets and finds 3. Vite injects
  the app CSS into both guides, most likely because of the new `<img src="./cdl-mark.svg">` footer. #773 passed this
  test before the main merge. I reported it to the #798 worker, who says #798 does not fix it yet.

## Findings

- A later-version export (`ghostpay-stealth-*-v2`) was reported as unrecognized or invalid. It is now reported as
  unsupported, both at selection and at open, and no passphrase field appears. This is the donor fix.
- `help.html` claimed the master backup was Planned. It now matches Seller keys.
- The fuzz run found no new defect. Every refusal is a localized `recoveryFile.unrecognized` or `error.stealthExport.*`.
  An accepted file is always the exact text that was inspected.
- One behavior is deliberately preserved and pinned by a test. A UTF-8 BOM keystore is still accepted as its unchanged
  envelope, because the keystore importer has always read files through `File.text()`. BOM and UTF-16 stealth exports and
  UTF-16 keystores are refused.

## What remains

- Hosted CI on the pushed head.
- Lean-profile and device e2e projects were not run locally.
- The baseline items above, owned by #798.
- The lead's integration review.
