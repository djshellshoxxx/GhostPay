# AI development handoff

Source-pinned on 2026-12-03 by the docs-salvage worker. Replaces the unfilled template.

- Repository: djshellshoxxx/GhostPay. Target: GitHub Pages browser beta (lean build), experimental, testnet-only, not audited.
- Main inspected: `09af80e3412f94eda138c331cc270cfe7b6de1aa` (merge of #828). This handoff lives on branch `salvage/docs-20261203`; see its draft PR for the head.
- Scope rule: [owner stop-work record](STOP_WORK_20261125.md) is binding. Ten products are stopped; only core privacy, payment and recovery work continues.
- Open PRs: at least 100 at this time (the REST list page cap was reached). Held, not to be merged as-is: #371, #621, #614, #592 (see the stop-work record). Fund-recovery and policy-account gap status: [register](../audits/fund-recovery-register-20261203.md). Consolidation tracker: [tracker](../GHOSTPAY_CONSOLIDATION_TRACKER.md).
- Docs verified in this salvage: README chain list, web/relayer workspace imports and CI shard/gate names; `REQUIRE_ANVIL` behaviour; package README dead audit links; token and Chainlink feed inventory in `packages/chain-adapters/TODO-VERIFY.md`; beta-exclusion notices; wiki passphrase-link and localization sections; fee baseline (25 bp, `FEE_BPS`).
- Test added: `apps/web/src/i18n/claimsWording.test.ts` (37 tests passed on `09af80e3`; eslint clean). No other suite was run; the full CI suite was not run locally.
- Known gaps and blockers (verified 2026-12-03):
  - `main` has no branch protection (`404 Branch not protected`). Owner action: [BRANCH_PROTECTION.md](../handoffs/consolidation-20261118/BRANCH_PROTECTION.md).
  - `npm audit --omit=dev --audit-level=high` exits 0 with `found 0 vulnerabilities` (run 2026-12-06 on a fresh `npm ci --ignore-scripts`, registry reachable). The earlier 2026-12-03 result (14 high, root advisory `ws` GHSA-37g9-w4hg-h9qr) no longer reproduces. This is the CI `ts-check` gate. See [spot check](../audits/post-consolidation-spot-check-20261203.md).
  - `REVIEWED_LOCALES` is empty: all non-English catalogs are machine drafts.
  - Release trust roots and pinned policy deployments are empty; no qualified public deployment exists.
  - Sweep attempt journal is now durable `localStorage` with cross-tab re-read (REC-P1-03, 2026-12-09; no Web Locks, see register); invoice-expired ledger state and refund authority remain open (REC-P1-04/05).
- Next action: lead decides on the `ws` advisory and branch protection; then pick an unclaimed scoped core task from the register. Re-verify any statement here against source before relying on it.

## P1/P2 worker, 2026-12-17 (Claude Code, branch `claude/optimistic-knuth-m2qafj`)

Caveman notes. Main when inspected: `d428dffc57472149bf64bfced016965a972e3b7a` (merge of #1005). Scope source: owner scope 2026-12-15, file `docs/ai/OWNER_SCOPE_20261215_PPV2_HOLD.md`. That file is on open PR #1008 only. It is not on main yet.

- Done: lane A. New `packages/sdk/README.md` and `packages/sdk/src/readme.test.ts`. README snippets are real code in the test and must match README word for word. Test also forces: every runtime export named, no anonymity word, no "verified seller" phrase, every audit mention is a denial, merchant API marked outside Pages beta. Code commit `3a5d9ddc1`, claim commit `bad650b32`. Mutation check: change one README snippet, test fails. No source change in `packages/sdk/src`.
- Measured on main, not changed. Lean build, Chromium only (Playwright device projects emulate phone sizes in Chromium; no WebKit run): `GHOSTPAY_LOCAL_BUILD_PROFILE=lean npx playwright test e2e/accessibility.spec.ts e2e/responsive-pages.spec.ts e2e/devices.spec.ts --project=desktop --project=iphone-se-chromium --project=pixel-7-chromium --trace off` gave 21 passed, 0 failed (1.6 min). So axe, 320 px reflow, 200 percent zoom, forced colors, reduced motion and device overflow show no gap on main today.
- Measured bundle, raw JS only, no code change: lean `index` chunk 1495 KB raw, 448 KB gzip; full `index` chunk 1998 KB raw, 592 KB gzip. Lazy locale chunks: ar 357 KB, ja 350 KB, es 299 KB raw. Build warns chunk over 1200 KB. Command: `GHOSTPAY_LOCAL_BUILD_PROFILE=lean npx vite build --outDir <dir>` in `apps/web`. Rolldown also warns INEFFECTIVE_DYNAMIC_IMPORT for `qr-exchange/src/readers.ts` (16 KB source, tiny gain, not worth a change).
- Skipped on purpose, claimed by open PRs (checked by local three-dot diff of all 253 open heads): `Pay.tsx`, `Scan.tsx`, `Settings.tsx`, `Sweep.tsx`, `Home.tsx`, `AppShell.tsx`, `Common.tsx`, `ReceiptPanel.tsx`, `app.css`, `apps/web/locales/en.json` and `help.html`, `privacy.html` (old tooltip PRs #766 and #841, plus #1014 to #1021, #885, #886, #908, #1004, #928, #1022 and about 50 more). 37 giant old integration PRs touch the whole tree; I treated them as stale, not as lane claims.
- Best perf win seen, not mine to take: lazy-load the big views from `AppShell.tsx` to cut the 1495 KB main chunk. Needs the `AppShell.tsx` owner. Gain not measured yet.
- Wording scan of free docs (`README.md`, `docs/user`, `docs/guides`, `docs/pages`, package READMEs, `help.html`, `privacy.html`) for anonymity, audit, mainnet-ready, verified-seller and refund claims: no affirmative claim found. `packages/cli/README.md:682` says "verified seller-owned payments": odd wording, not a claim, left alone.
- Needs P0 owner: nothing found. Nothing here touched journals, backup, vault, `Pay.tsx` send logic, policy, release or CI.
- Not run: full CI suite, forge suites, WebKit mobile config, web unit suite. Affected-check result for this branch is in the PR description.
- Next independent task: SDK README could get a mirror page under `docs/developer/api/` once #847 lands (that dir is claimed now). Locales: none marked reviewed.
