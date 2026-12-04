# CDL link privacy repair — 2026-12-02

## Continuation: footer landmark, forced colours, palette tests and `ws` (2026-12-02/03)

Worker: Claude Code session `newghostpay-a5`, same branch and PR #827. First-stage head
`784e8eecf80ed6692d362d603a9d9adbe62e2588`; main `09af80e3412f94eda138c331cc270cfe7b6de1aa` merged with `--no-ff`
(the only conflict, `docs/ai/ACTIVE_WORK.md`, keeps both records verbatim).

### Root causes

1. **Postbuild rejection** (first stage, unchanged): b462329e put the absolute CDL URL in the executable app entry.
   Reproduced locally by running the unchanged `scan-bundle.mjs` on each entry in a synthetic dist: 0934ea09 passes;
   main 09af80e3 fails with exactly `index.html: unexpected origin or hostname "https://djshellshoxxx.github.io/circuitdriftlabs/"`
   (the CI 46983261604 error); 784e8eec and this candidate pass.
2. **Duplicate landmark**: b462329e added a second top-level `<footer>` after `#root`, so with JavaScript the page had
   the AppShell footer plus the outer one (axe `landmark-no-duplicate-contentinfo` and `landmark-unique`, moderate).
3. **Forced-colours serious `color-contrast` on Home**: not a visible rendering defect in Chromium. On a synthetic
   fixture (light system scheme, `forced-colors: active`), Chromium forces the badge link's `color` to LinkText
   `rgb(0, 0, 159)` and its background to Canvas white, and the painted label pixels are `rgb(0, 0, 159)` on white
   (13.99:1). But the computed `-webkit-text-fill-color` of the link and its label span stays at the author colour
   `rgb(230, 232, 236)`, and axe 4.14 reads that value: it reported `.cdl-home > span` at `#e6e8ec` on `#ffffff`,
   1.22:1. The dark system scheme passes only because `#e6e8ec` happens to contrast with black. Fixture matrix,
   light/dark × forced none/active:

   | Configuration | Forced light | Landmark findings |
   | --- | --- | --- |
   | 1 previous palette + previous markup | pass | none |
   | 2 new palette + previous markup | pass | none |
   | 3 previous palette + new badge/footer (safe link; no `.cdl-home` rule exists there) | pass | duplicate contentinfo, landmark-unique |
   | 4 new palette + new badge/footer (safe link) | **serious color-contrast 1.22:1** | duplicate contentinfo, landmark-unique |
   | 4b candidate CSS + duplicate outer footer | pass | duplicate contentinfo, landmark-unique |
   | 5 repaired candidate | pass | none |

   The palette tokens are not involved (forced colours select the unchanged light tokens); the hard-coded badge
   colours are. Normal (non-forced) light and dark rendering of the badge is 14.07:1 in every configuration.
4. **Palette contracts**: `responsive-pages.spec.ts:134` and `print-targets.spec.ts:154` still expected the previous
   dark tokens (`rgb(5, 9, 18)`, muted `rgb(168, 195, 218)`); the intentional new values are `#0E1116` and `#A8B2BC`.
5. **Audit** (independent of the theme): `npm audit --omit=dev --audit-level=high` fails on `ws` 8.21.0,
   [GHSA-37g9-w4hg-h9qr](https://github.com/advisories/GHSA-37g9-w4hg-h9qr) (high; 8.x patched in 8.23.0, re-read
   2026-12-03 UTC, not withdrawn). Main never reaches the audit because its build fails first.

### Repair (retained branding)

The CDL theme, colours and local `cdl-mark.svg` are **retained**; nothing from b462329e is rolled back except the
second footer element.

- `AppShell.tsx`: the shared footer (BrowserChecks, help, privacy and source links unchanged) now ends with the CDL
  link `./help.html#circuit-drift-labs`, new tab, `noopener noreferrer`, name "Circuit Drift Labs (opens in a new
  tab)" using the translated `app.shell.newTab` suffix.
- `index.html`: the outer footer is gone; the identical script-free fallback sits inside `<noscript>`. One
  contentinfo landmark exists with JavaScript on and off.
- `appearance.css` (cherry-picked unchanged from #798 `0a35e7ca`): inside `@media (forced-colors: active)`, the link
  and hover use `LinkText` on `Canvas` with a `LinkText` border, focus uses `Highlight`. System colours only, no
  `forced-color-adjust: none`; normal, hover, dark and print styling unchanged.
- Palette expectations (cherry-picked unchanged from #798 `37fc04d1`): the two specs and the `qrKinds.test.ts` frame
  contrast fixture use `rgb(14, 17, 22)` / `rgb(168, 178, 188)` (`#0e1116` / `#171b22`); every assertion, the white
  print canvas, the legible print note, saved light/dark/system and reload checks are kept.
- `ws` 8.21.0 → 8.23.0 override, lock entry and THIRD_PARTY row (cherry-picked unchanged from #798 `1a3a2e40`).
  Registry integrity `sha512-wCkmX8QM…` matches the lock; 8.23.1 (2026-11-27) is newer than two weeks and not used.
  One installed `ws` copy remains (exact override).
- Not taken from #798: `3b7b67dc`, which adds the CDL URL to `ALLOWED_URLS`. This repair needs no allowlist change.

Contrast pairs checked by hand for the retained dark palette: accent `#E8532A` on bg 5.14:1, surface 4.72:1,
info 4.83:1, error 4.89:1; on warn `#2a2106` 4.33:1 and ok `#062a1e` 4.20:1. A source scan of every warn/ok notice
found no link, link button, legend or context help inside them (only `SafeText`, `Mono`, `CopyButton`), so those two
low pairs do not occur as ordinary text today. Primary buttons are `#0E1116` on `#E8532A`, 5.14:1.

### New and changed tests

- `e2e/cdl-hosting-boundary.spec.ts`: JavaScript on and off; exactly one contentinfo and zero axe findings for
  `landmark-no-duplicate-contentinfo`, `landmark-unique` and `landmark-contentinfo-is-top-level` on the app entry.
  The local build is mounted at `https://djshellshoxxx.github.io/GhostPay/` (same origin as `/circuitdriftlabs/`)
  and at `https://ghostpay.example/tools/ghostpay/`. Requests are classified CDL first, then app directory, else
  unexpected (aborted); nothing reaches a real host. Asserts local logo and guide URLs under the mount; before the
  deliberate click only app-directory requests, no preconnect/dns-prefetch/prerender/speculation rules, no off-app
  prefetch/preload, no ping, and the synthetic query only on the document request; guide without script or opener;
  one outbound GET to the exact URL with no referrer, query, fragment or body; app URL unchanged and, with
  JavaScript, one synthetic unsaved Pay draft retained after the guide closes.
- `e2e/static-help.spec.ts`: the first-stage JS on/off navigation test now finds the link through the single
  contentinfo landmark and asserts the count.
- `AppShell.i18n.test.tsx` and `AppLean.test.tsx` (lean and full): the footer link's name, href, target and rel.

`noopener` gives no storage isolation between sites on one origin; shared-origin warnings, the dedicated-origin and
payment-manifest gates and the testnet exceptions are unchanged. Chromium device emulation is not Safari, iOS or
real-device qualification.

Review follow-up (same continuation): the independent AI review found no critical or important defect and two
minor test issues, both fixed (logo `naturalWidth` is polled; specs that navigate to real hostnames launch Chromium
with `--host-resolver-rules=MAP * ~NOTFOUND , EXCLUDE localhost` via `e2e/no-real-dns.ts`, merged with the configured
launch options). It also noted two pre-existing items from b462329e/hosting, both addressed here: the CDL focus ring
(`#4FB6C4`, 2.24:1 on the light page) now uses the theme `--focus` token with a both-theme ≥3:1 browser check, and
the guide's CDL section states that on GitHub Pages GhostPay and the CDL site share one origin (and its storage) with
the account's other Pages sites. This is an AI review, not a professional audit or a GitHub approval.

### Verification (local, Windows, Node 26.13.1 / npm 12.0.2; CI uses Node 22)

- `npm ci --ignore-scripts --no-audit --no-fund --prefer-offline` and `npm run build:libs`: passed; installed `ws` 8.23.0.
- `npm audit --omit=dev --audit-level=high`: exit 0, "found 0 vulnerabilities".
- Unit: `vitest run src/scanBundle.test.ts src/privacyInvariants.test.ts` 93 passed;
  `src/AppShell.i18n.test.tsx src/AppLean.test.tsx src/lib/qrKinds.test.ts` 44 passed.
- `npm run typecheck -w @ghostpay/web` (includes `e2e/`): passed. ESLint on every changed web source and spec:
  passed (the full-workspace lint needs a 4 GiB heap and is left to CI). `git diff --check` and
  `bash scripts/scan-secrets.sh`: passed.
- Browser, before the review follow-up commit, full and lean builds each including the unchanged postbuild scanner,
  `e2e/{cdl-hosting-boundary,static-help,accessibility,responsive-pages,print-targets}.spec.ts` on all four projects:
  **full 55 passed / 3 failed, lean 55 passed / 3 failed, 0 skipped**. Every forced-colours route audit passed on
  desktop, pixel-7, iphone-se and ipad-mini, as did the palette, saved-theme, reload and print checks. The same three
  failures in both profiles are local-environment only:
  - `static-help.spec.ts:10` (help and privacy): the built guides carry a third stylesheet. `localBuildProfile.mjs`
    removes the app CSS from the guides only when `path.resolve()` (backslashes on Windows) equals Vite's
    forward-slash `context.filename`, so the strip never runs on Windows. Unchanged file; passes on Linux CI.
  - `responsive-pages.spec.ts:99` (native 200% zoom): fails its precondition `innerWidth === 640` (got 624; the
    headed Windows window has a classic scrollbar) before any page is checked.
- The review follow-up commit (focus ring, guide sentence, resolver rule, poll) was typechecked and linted locally;
  its browser re-run was stopped by Claude Code during the build because the machine ran out of memory (about 100 MB
  free), so its browser results come from hosted CI only.
- Not run locally: the complete full and lean suites, the clean-tree Pages build and final-site verification
  (`scripts/pages` needs `O_NOFOLLOW`; 31 of 112 Pages script tests fail on Windows for that reason), payment,
  recovery and wallet/receipt suites beyond the specs above. Hosted CI is the qualification for these.

### Integration

Exact-head hosted results, the integration-lock generation and the merge outcome are recorded in the PR #827
description, so recording them does not create a new unqualified head. #798 still contains `3b7b67dc` (the CDL
`ALLOWED_URLS` entry): after this PR lands, merge main into #798 and revert that commit there before #798 merges;
its three other baseline commits are identical to the ones here. No publication or deployment is requested.

## First stage (ChatGPT `ef9ad3f56150`, head `784e8eec`)

Base: `b462329e362c6188488ccf550d769e051ee27da2`.
Branch: reuse `fix/static-guides-back-to-top`, previously merged by #768 at
`2b416c0069a04241dff9925e87c99c6d04f21cfa`; advance normally without rewriting history.

## Defect and repair

The branding commit added the absolute CDL homepage URL to the executable app entry.
The unchanged postbuild scanner rejects that URL. The same failure appeared in
[CI 46855143661](https://github.com/djshellshoxxx/GhostPay/actions/runs/46855143661)
and [Hosting kit 46855143776](https://github.com/djshellshoxxx/GhostPay/actions/runs/46855143776).

The app's local CDL logo now opens `./help.html#circuit-drift-labs` in a new tab,
with `noopener noreferrer` and an accessible new-tab label. The script-free help
section offers the exact CDL homepage through an explicit link and explains that
visiting it contacts GitHub Pages. Both navigation steps suppress referrers.
The relative guide URL works on directory-based self-hosted copies as well as Pages.

No scanner, URL allowlist, CSP, headers, dependency, transport, payment, recovery or
activation setting changed. The theme and local SVG remain intact. `noopener`
does not isolate storage between sites sharing an origin; existing hosting gates
and shared-origin disclosures remain necessary and unchanged.

## Verification performed locally

- Installed locked dependencies with `npm ci --ignore-scripts --no-audit --no-fund --prefer-offline`;
  no package manifest or lockfile changed. Node `v24.22.3` and npm `11.19.1`.
- `npm run build:libs`: passed.
- Before the repair, the new source-entry scanner regression failed with the exact
  CDL URL error (1 failed, 58 passed). The actual full web build also failed in
  postbuild with that same error.
- After the repair, `npm exec -- vitest run src/scanBundle.test.ts src/privacyInvariants.test.ts`
  from `apps/web`: **93 passed**. Negative cases still reject CDL URLs in the app
  document and executable JavaScript.
- `npm run build -w @ghostpay/web`: passed, including typecheck and postbuild scan.
- `GHOSTPAY_LOCAL_BUILD_PROFILE=lean npm run build -w @ghostpay/web`: passed,
  including typecheck and postbuild scan.
- `node --test scripts/pages/*.test.mjs`: **112 passed**, zero failures or skips.
- ESLint for the two changed test files, `npm run ci:scan-secrets`, and
  `git diff --check`: passed.
- Independent AI source review found no blocking defect in the five-file runtime,
  test and ownership diff. This is not a professional audit or a GitHub approval.

The browser regression covers JavaScript enabled and disabled, zero external
HTTP requests before the explicit outbound click, the local logo, a null opener,
the preserved app tab, and the exact outbound GET without referrer/query/fragment/body.
The external destination is fulfilled by a synthetic fixture, never contacted.
Local browser execution is unavailable: the system Chromium launcher has no binary,
and the standard pinned Playwright Chromium download returned HTTP 403. Hosted
browser results must be checked; no local browser pass is claimed.

## Separate existing security blocker

*Superseded by the continuation above: the `ws` 8.23.0 pin is now in this branch.*

`npm audit --omit=dev --audit-level=high` exits 1 on the unchanged dependency tree:
nine affected package entries trace to the `ws` advisory
[GHSA-37g9-w4hg-h9qr](https://github.com/advisories/GHSA-37g9-w4hg-h9qr).
The repository override still pins `ws` to `8.21.0`; the reported affected range
is `>=8.0.0 <8.23.0`. This link-only change does not waive or repair that dependency
gate. Do not merge a failing candidate or lower the audit threshold.

## Integration and next worker

*First-stage text; the continuation's Integration section above is current.*

At preflight, the integration lock was released at generation 79, ref
`fbec58ead92206d60b0223c3f308b7cf1962508e`. No lock was acquired by this work.
Open #776/#789/#818 overlap the HTML/guide test files in other hunks; their source
and refs were preserved. No overlap in the scanner regression was found in those PRs.

Re-read current main, the task head, live PR checks and the integration lock.
Require exact-head hosted qualification and preserve the security gate. Resolve
the separate dependency blocker in its own scoped work before integration, then
acquire the released lock using the documented non-force compare-and-swap protocol,
merge only the reviewed passing candidate, and release the owned generation.
Keep all ten stopped products dormant. Do not dispatch publication for this repair.
