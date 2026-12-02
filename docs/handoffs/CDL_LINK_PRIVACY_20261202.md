# CDL link privacy repair — 2026-12-02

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

`npm audit --omit=dev --audit-level=high` exits 1 on the unchanged dependency tree:
nine affected package entries trace to the `ws` advisory
[GHSA-37g9-w4hg-h9qr](https://github.com/advisories/GHSA-37g9-w4hg-h9qr).
The repository override still pins `ws` to `8.21.0`; the reported affected range
is `>=8.0.0 <8.23.0`. This link-only change does not waive or repair that dependency
gate. Do not merge a failing candidate or lower the audit threshold.

## Integration and next worker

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
