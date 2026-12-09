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
  - `npm audit --omit=dev --audit-level=high` exits 1 (14 high, root advisory `ws` GHSA-37g9-w4hg-h9qr); this is the CI `ts-check` gate. See [spot check](../audits/post-consolidation-spot-check-20261203.md).
  - `REVIEWED_LOCALES` is empty: all non-English catalogs are machine drafts.
  - Release trust roots and pinned policy deployments are empty; no qualified public deployment exists.
  - Sweep attempt journal is now durable `localStorage` with cross-tab re-read (REC-P1-03, 2026-12-09; no Web Locks, see register); invoice-expired ledger state and refund authority remain open (REC-P1-04/05).
- Next action: lead decides on the `ws` advisory and branch protection; then pick an unclaimed scoped core task from the register. Re-verify any statement here against source before relying on it.

## Lead integration status (2026-12-03, 13:00 UTC)

- `main` is `1556904e` (merge of #832 at `c7621908`, consolidation batches 1 and 2 including the #827 CI repair, then
  the owner-approved R1 revert of the Circuit Drift Labs bundle-scan allowance). Its tree equals the CI-tested
  `c7621908` tree. #832 and #827 are merged. `main` still has no branch protection; D11a applies it after the draft
  fast lane (D-CI2) lands.
- Owner decisions of 2026-12-03 (all recommendations approved, on condition that every feature stays, custody stays
  with the user and the app stays client-side): [OWNER_DECISIONS_20261203.md](../engineering/OWNER_DECISIONS_20261203.md).
- Batch 3 (verified bug-fix and privacy branches, each independently re-verified red-on-base/green-on-head with
  mutation checks) is integrated on branch `nodata/keen-babbage-gklp72`; its draft PR carries the head. Per-branch
  verdicts and pending follow-ups: [consolidation ledger](../engineering/PR_CONSOLIDATION_LEDGER_20261203.md).
- Not yet in batch 3 (verification or follow-up rounds in progress): #847 follow-up `39fc1c08` and the settings
  https-only round 2, the settings downgrade confirmation (`64213ddd`), the Pay manifest disclosure, beta tracker rows
  9 and 10, Solana v1 partial scan, sweep guard, in-flight request abort, secret-box round 3, predeploy escaping
  round 3, the draft CI fast lane, and the BTC lows round 2.
- Re-verify any statement here against source before relying on it.

