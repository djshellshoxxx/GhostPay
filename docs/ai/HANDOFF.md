# AI development handoff

## Standard payment integration, 2026-12-20

- Base `d428dffc57472149bf64bfced016965a972e3b7a`. All 261 inventoried PR tips rechecked. [PR #1033](https://github.com/djshellshoxxx/GhostPay/pull/1033) selectively ports work from draft #1032 at `11c368763e49c9d1298aab388e433ff5baf5c3db`. Its PR description pins the sources and four reverts. Prior logs and planning inventories remain on the donor refs. No historical result qualifies the current commit.
- Integrated additional payment, key, recovery and release work from #753, #769, #770, #772, #774, #781, #796, #836, #838, #845, #847, #854, #885, #886, #897, #908, #914, #920 (selected recovery checks only), #929, #940, #941, #947, #955 (canonical recheck only), #966, issue #975, #994, #1010, #1014, #1023–#1024 and #1026–#1031. Preserve the source refs. Scope and ownership are recorded in [ACTIVE_WORK.md](ACTIVE_WORK.md).
- The [reproduction steps](../beta/CORE_BETA_COMPLETION_TRACKER.md) cover library, CLI, browser, Pages and separate ERC-20 journeys. At `0c7d6516c` the local acceptance command passed all three stages. Hosted Pages, mobile engines and both Tor Browser fixture jobs passed on that revision. It also had failing CI checks. Use the current PR checks for integration.
- At `0a1aab782` the updated direct sweep review and provider checks passed all 22 Pages cases and both ERC-20 journeys. The browser now shows fees and net amount before direct signing. A changed provider requires a fresh manual scan. See the [public recovery guide](../../apps/web/help.html) for backup types and retry guidance.
- At `e73284e34` the release build verifies every npm installation in its dependency inventory against the lockfile. The initial uncorrected build at `0c7d6516c` reproduced byte for byte but failed the offline SBOM check. Discard that candidate for release purposes.
- Keep the [offline key reader](../../tools/offline-recovery/README.md) and [attempt reader](../../tools/payment-journal-reader/README.md) separate from the hosted site. Close older tabs before upgrading. A browser vault alone is insufficient protection against site data loss.
- Unsigned, testnet only. Hosted CI, native Tor verification, release trust roots, independently verified chain data and signed deployment manifests remain separate gates. The normal unconfigured Pages build disables payment. Never supply synthetic keys or test manifests to satisfy release checks.

## Lane A + Lane B result, 2026-12-17 (lead session `01Tj2Yd2ty97sH1h9nNq5Zgp`)

Main pin `d428dffc57472149bf64bfced016965a972e3b7a`. Scope: standard-payment beta; nothing merged to main by this worker.

- **Lane A:** branch `claude/kind-noether-z6oaeu`, draft PR #1032. 37 source PR heads net (41 merged, 4 reverted: #920, #943, #955, #981). Heads and CI per PR are in the #1032 body. Dependencies, workflow, contract, relayer, crypto and dormant-module PRs were left out on purpose; list in #1032.
- **Lane B:** #1030 (CLI `export` refuses wrong-typed optional fields, head `a71937a62`), #1031 (sweep discard salvage keeps good locks and never drops a pending lock; backup merge order, head `a967faf68`). Both drafts, red first, lead re-ran red on base and green on head. B3 (`claude/release-trust-1797493641`, head `e0ff00fd7`) reviewed `releaseKeys.ts` and `bundledManifests.ts`: no defect, claim commit only, no PR.
- **Real results.** First full `node scripts/agent/affected.mjs --run --checks typecheck,lint,test` on `13f241b67` (root config changed, so full suite): exit 1. Typecheck and lint clean. Tests: 1 failure in `packages/qr-exchange` (`optical-boundary.test.ts`, from #943) and 2 in `apps/web` (`attemptStatus.differential`, `lifecycle.regressions` case 8). Hosted CI on the same head was red in `ts-test (rest-0)`, `ts-test (web)`, `e2e (full)`, `e2e (lean)` for the same causes plus the `c12-sweep-safety` e2e (from #920).
- **Causes, each checked:** #943 and #920 were green only on a base older than main commit `e051cc005` (2026-12-10, vault-only seller keys, QR header read); main now needs backup before the meta address shows, and reads the QR header twice. #955 returns `rpc-error` for a reorged block whose transaction still reports it; main's own `lifecycle.regressions` case 8 expects `pending`. #981 carries the older expectation. Not settled by rule: all four merges reverted, none edited or closed. Owners of those PRs must refresh against main or settle the finality semantics.
- **After reverts (head `3752c2c61`), scoped re-runs only:** qr-exchange 17 files, 297 tests passed; web system-invariants, attemptStatus, WalletAttempts 11 files, 114 tests passed; chain-adapters 28 files, 573 passed, 22 skipped (no forge or anvil here, a skip is not a pass); typecheck clean for web and chain-adapters. **Not re-run:** the full 71-workspace suite and any e2e. Hosted CI on #1032 is the gate. `bash scripts/scan-secrets.sh`: OK on the Lane A branch.
- **Not run anywhere:** forge, anvil, solc, browser matrix beyond one local Playwright repro of the c12 spec (failed before the revert, then removed with #920).
- **Open items:** `discardSweepJournalAfterReview` in `apps/web/src/state.tsx` drops the legacy sessionStorage journal without salvaging its locks (file claimed by other PRs, not touched). `RELEASE_PUBLIC_KEYS` is not frozen (hardening only). CLI `--out -` writes a file named `-`; `export --in X --out X --force` overwrites input. Context7 was down all session; no library API was needed.

Refreshed 2026-12-16 (scope reconciliation worker); the 2026-12-03 body below is kept for its dated findings. Read the [2026-12-15 owner scope](OWNER_SCOPE_20261215_PPV2_HOLD.md) and [reconciliation](SCOPE_RECONCILIATION_20261216.md) first.

- **Current pin (2026-12-16):** main `d428dffc57472149bf64bfced016965a972e3b7a` (merge of #1005). Open PRs: 237, of which 185 are drafts (GitHub search API, 2026-12-16). Integration lease generation 90 was released after #1005. `main` still has no branch protection (`404 Branch not protected`, 2026-12-16). #938, #971, #1003 and #1005 are merged; #1008 (owner scope) is open.
- **Superseded below:** the sweep-journal known-gap bullet. #947 (cross-tab Web Lock) is a clean open draft, not landed; do not describe it as merged.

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
