# P13 repository reconciliation (GP-FHE-FINAL, Worker J part 1), 2026-12-09

Status: research record, AI-assisted, read-only. It merges, rebases, closes and comments on nothing. P13 stays
dormant: not exported to the app, settlement refused (`P13_SETTLEMENT_DISABLED`), testnet only (31337, 11155111).
Machine-readable copy: `/home/user/research/reconcile.json` (schema `ghostpay.p13.reconcile/v1`, outside the repo).

## 1. Main moved during the run

| | SHA | Note |
| --- | --- | --- |
| `origin/main` at task start | `1366f40c47fc4d61b10b6eb48916d1d34b628e5f` | #915 |
| `origin/main` at reconciliation | `27b2acd0ea2098636ec3c8c69916eb649faa5bf1` | merge of #901, 2026-12-09T14:37:10Z |

The tree of `27b2acd0` (`a4f87b82`) equals a clean `git merge-tree` of `1366f40c` and the #901 head `c263d247`. Every
"vs main" figure below is against `27b2acd0`.

## 2. Method

- `git fetch --no-tags --depth=200 origin <branch>:refs/remotes/origin/<branch>` for each head branch (the clone was
  already shallow).
- `gh api repos/djshellshoxxx/GhostPay/pulls/N` for metadata. Exact-head CI comes from
  `.../commits/<head>/check-runs?per_page=100`, which returns the latest run per check.
- `git merge-base --is-ancestor`, `git rev-list --left-right --count`, `git cherry`, and `git merge-tree --write-tree`
  (git 2.43.0), both against main and between PRs.
- Sequential merges were simulated and the combined trees tested in a scratch clone made with `git clone --shared`,
  with GhostPay's root `node_modules` symlinked. The GhostPay repository got only the fetched remote-tracking refs and
  this file.
- "Actively owned" means the last commit is under 48 h old at about 14:45Z, or a live claim exists in
  `docs/ai/ACTIVE_WORK.md`.

## 3. PR classification

| PR | Branch @ head | Scope | Behind / ahead main | Conflicts with main | Classification |
| --- | --- | --- | --- | --- | --- |
| #901 | `nodata/ecstatic-edison-63nu1t` @ `c263d247` | GP-P13-CV dormant settlement verification library, DEVIATIONS P13-53 | merged | none | **Integrated** (merged during this run) |
| #905 | `nodata/friendly-hamilton-of2le4` @ `c315ec56` | phase C-F security fixes ported onto CT-1 | merged | none | **Integrated** (merge `79389d42`) |
| #888 | `qual/p13-tfhe-qa-hardening-20261208` @ `dc006b64` | TFHE qualification runner, schema v2, workflow | merged | none | **Integrated** (merge `608fad6f`). The branch still exists and is still the base of #902 |
| #858 | `test/privacy-acceptance-fhe-20261205` @ `98e8a398` | FHE/privacy acceptance tests | 169 / 0 | none | **Integrated** via `2779e806` ("Merge #858 ... into main line", landed by #863). The PR itself closed unmerged |
| #922 | `nodata/friendly-hamilton-of2le4` @ `b4f998b0` | AI-assisted audit fixes (SA, SB, QA, FZ); router NatSpec; DEVIATIONS P13-53..55 | 96 / 10 | `packages/confidential-amounts/DEVIATIONS.md` | **Implemented-but-unmerged, Actively owned, Blocked** (DEVIATIONS ID collision, section 4) |
| #936 | `qual/p13-tfhe-soak-2h-20261209` @ `5fc38b0d` | rssPeakMB fix, 245-round resumable TFHE soak, audit hardening, workflow verifies 6 receipts | 68 / 7 | `docs/ai/ACTIVE_WORK.md` | **Implemented-but-unmerged, Actively owned** |
| #902 | `qual/p13-sdk-boundaries-20261208` @ `3ddd8c58` | SDK proof-boundary qualification (verdict BLOCKED by design) | 117 / 6 | `docs/ai/ACTIVE_WORK.md` | **Implemented-but-unmerged, Blocked**: stale stacked base, 7/29 of its tests fail on main (section 5) |
| #866 | `claude/p13-owner-decision-brief` @ `225c0688` | `OWNER-DECISIONS.md`, `ADR-P13-01-protocol.md` (D1-D8) | 163 / 4 | none | **Unfinished, Dormant** (draft; last commit 2026-12-06). Contradicts ADR-0030 (section 4) |
| #882 | `claude/hopeful-rubin-qg5opn` @ `bc607254` | `IMPLEMENTATION.md` section 12 | 150 / 1 | none | **Superseded** in content: it describes main at `c421830a` (708 tests), before #905, #888 and #901. Last commit 31 h old |
| #872 | `fix/ct-c-2-event-log-privacy-20261207` @ `81b48c21` | CT-C-2 (#414) false-positive classification, event-log tests | 150 / 1 | `docs/ai/ACTIVE_WORK.md` | **Implemented-but-unmerged, Actively owned** (draft, test-only) |
| #442 | `audit/ct-c-2-fee-event-forensics-20261121` @ `4bfaffa5` | CT-C-2 fee-byte forensics test | 1984 / 2 | none | **Superseded, Dormant**: same issue #414 as #872, earlier and narrower. Files are disjoint, so this is a judgement, not a git fact |
| #907 | `nodata/peaceful-newton-7qq1bn` @ `61229a71` | coordinator ledger, not P13 code | 69 / 5 | none | **Actively owned** |
| #925 | `test/gp-system-invariants-a` @ `322aea16` | system invariants, no P13 path | 69 / 10 | none | **Actively owned** (out of P13 scope) |
| #869 | `claude/hygiene-docs-tooling-1796545912` @ `a152ba30` | hygiene docs, no P13 path | 150 / 1 | `docs/ai/ACTIVE_WORK.md` | **Dormant, Blocked** |
| #380 | `integration/ghostpay-autonomous-ledger-20261121-5ceb` @ `7eac1a68` | consolidation ledger, no P13 path | 1984 / 79 | `ACTIVE_WORK.md`, `GHOSTPAY_MASTER_COMPLETION_LEDGER.md` | **Dormant, Blocked** (last commit 2026-11-28) |
| #944 | `nodata/eager-maxwell-ysloxr` @ `ced25ca3` | this mission: native tfhe-rs differential crate, research docs | 68 / 4 | `docs/ai/ACTIVE_WORK.md` | **Actively owned, Unfinished** (draft) |

`git cherry` found no patch-equivalent commits in main for any open PR. Every commit listed as ahead is a real
difference, apart from merge commits.

## 4. Conflicts

**DEVIATIONS ID collision (verified, now live on main).** #901, now in main, defines **P13-53** as "Dormant settlement
verification library (GP-P13-CV)" (line 420 at its head). #922 defines **P13-53** as "Input, pins and copy" (line 397),
**P13-54** as "Stealth key unsealed only under a lease" and **P13-55** as "Store concurrency". `git merge-tree` reports a
textual conflict in `DEVIATIONS.md` between main `27b2acd0` and #922. Before #901 merged, the conflict appeared in
either merge order. #922 has to renumber its items (for example to P13-54..P13-56) and rebase. #936 adds no new ID; it
appends an addendum to P13-32. #902 does not touch `DEVIATIONS.md`. The note in #922's PR body that it would conflict
with "#888 and #902" is out of date: #888 is merged, and the live conflict is with #901.

**Decision-status contradiction (docs).** #866's `ADR-P13-01-protocol.md` says D1 was "Accepted as a research lane
only, owner decision D1, 2026-12-06". Main's `docs/adr/ADR-0030-p13-confidential-amount-modes.md` (updated 2026-12-09)
says D1-D8 "remain open". Only the owner can reconcile the two.

**Path-ownership overlaps.**
- #902 edits `qualification/tfhe-provenance.mjs`, which falls under the `qualification/tfhe-*.mjs` glob claimed by #888
  (merged) and by #936. The hunks differ and merge cleanly, but a semantic review is still needed.
- Main's `ACTIVE_WORK.md` still lists `DEVIATIONS.md` under the #905 claim (branch `nodata/friendly-hamilton-of2le4`,
  now #922). #901 appended to the same file.
- The `ACTIVE_WORK.md` claims for #901 and #888 are stale on main: both PRs are merged.
- `docs/ai/ACTIVE_WORK.md` is edited by #380, #907, #925, #936, #902, #872, #869 and #944. Every resulting conflict is an
  append conflict.
- `THIRD_PARTY.md` is edited by #869 and #944. They merge cleanly with each other.

**Sequential simulation on `27b2acd0`** (order 922, 936, 902, 866, 882, 872, 442, 944):
- #922 conflicts in `DEVIATIONS.md`.
- #936, #902, #872 and #944 conflict in `ACTIVE_WORK.md`.
- #866, #882 and #442 merge cleanly.
- Pairwise, #922 merges cleanly with #936 and with #944, and #936 conflicts with #944 only in `ACTIVE_WORK.md`.
- A pairwise #922 x #902 merge shows 4 conflicts. They come only from #902's pre-#905 base.

**Stale bases.**
- #902 is still stacked on the merged #888 branch (merge-base `1717079d`).
- #866, #882, #872 and #869 are based on `c421830a` or older.
- #442 and #380 are 1984 commits behind main.

## 5. Combined-tree tests (measured here)

| Tree | Command | Result |
| --- | --- | --- |
| `1366f40c` + #922 + #901, code-identical to `27b2acd0` + #922 (only `DEVIATIONS.md` differs) | `tsc -p tsconfig.json --noEmit` in `packages/confidential-amounts` | exit 0 |
| same | `vitest run --coverage=false` | 101 files, **2258/2258 passed**, 114.66 s. Coverage thresholds not evaluated |
| #902 head alone | `node --test qualification/sdk-boundaries/*.test.mjs` | 29/29 pass |
| `1366f40c` + #902 | same | **22 pass, 7 fail**. Each failure is `MANIFEST_MISMATCH: SDK chain preset does not match the pinned manifest`, raised by the check that #905 added to main (`src/backends/zama-sdk.ts:301`, commit `9e225cbd`) |
| `1366f40c` + #922 + #901 + #936 + #902 | same | 22 pass, 7 fail (same cause) |
| #936 head alone | `node --test` over the 15 qualification files | 95/95 pass |
| `1366f40c` + #922 + #936 | same | 95/95 pass |
| `1366f40c` + #922 + #936 | `tfhe-verify.mjs <receipt> --require-clean` for the 6 receipts in #936's workflow | 6/6 `verified:true` |

The #902 result means its green exact-head CI does not represent main. Its `pull_request` CI tests a merge with its
base branch `qual/p13-tfhe-qa-hardening-20261208`. That is inferred from the PR's base ref and GitHub's
`pull_request` semantics; it was not read from the workflow logs.

**Evidence staleness.** The committed TFHE receipts are bound to commits from before #922; the soak receipt's
`gitCommit` is `b49ac28c`. #922 changes `src/backends/zama-artifacts.ts` (`origins: []` becomes
`origins: Object.freeze([])`). The file's sha256 is `9073b04a...` on main and `ff657966...` with #922. The receipts
still verify on their own, but they describe the tree before #922.

## 6. Exact-head CI (snapshot at about 14:43Z; check-runs, latest per check)

| PR | Head | success | queued | skipped | neutral | failure | Overall |
| --- | --- | --- | --- | --- | --- | --- | --- |
| #901 (merged) | `c263d247` | 40 | 0 | 3 | 1 | 0 | success |
| #922 | `b4f998b0` | 15 | 23 | 3 | 1 | 0 | **pending**: the full TS, contracts and e2e matrix is queued |
| #936 | `5fc38b0d` | 14 | 23 | 3 | 1 | 0 | **pending**. "Offline TFHE qualification (Node + Chromium)" succeeded; the main matrix is queued |
| #902 | `3ddd8c58` | 35 | 0 | 3 | 1 | 0 | success against its stale base only |
| #866 | `225c0688` | 8 | 0 | 13 | 1 | 0 | success (docs path filter) |
| #882 | `bc607254` | 8 | 0 | 13 | 1 | 0 | success (docs path filter) |
| #872 | `81b48c21` | 38 | 0 | 3 | 1 | 0 | success |
| #442 | `4bfaffa5` | 34 | 0 | 3 | 1 | 0 | success |
| #907 | `61229a71` | 8 | 0 | 13 | 1 | 0 | success |
| #925 | `322aea16` | 36 | 1 | 3 | 1 | 0 | pending (`typescript` queued) |
| #869 | `a152ba30` | 41 | 0 | 3 | 1 | 0 | success |
| #380 | `7eac1a68` | 4 | 0 | 0 | 0 | 0 | success (CodeQL only) |
| #944 | `ced25ca3` | 0 | 3 | 0 | 1 | 0 | pending |

The neutral run is Mergify Merge Queue. The skipped runs are Pages deploy, smoke and release gates, plus path-filtered
jobs on docs-only PRs. The legacy commit status (`security/snyk`) is success on every head checked. No exact-head
failure was observed.

## 7. Remote branches matching `p13|fhe|confidential|tfhe|zama`

`git ls-remote --heads origin` returned 1096 heads, of which 9 match.

| Branch | Head | PR | Class |
| --- | --- | --- | --- |
| `claude/p13-owner-decision-brief` | `225c0688` | #866 | Unfinished, Dormant |
| `fix/p13-844-followup-20261203` | `689cafd1` | #862 (merged) | Integrated (ancestor of main) |
| `fix/p13-fhe-continuation-20261204` | `1d019377` | #862 (merged); base of #858 | Integrated |
| `future/p13-confidential-amounts` | `ca420b12` | none found | Superseded: one commit adding a 28-line `HYBRID_FHE_ZK_RESEARCH_20261203.md`; main holds a 285-line version |
| `privacy/p13-audit-fixes-20261203` | `d5c08682` | #844 (merged) | Integrated |
| `qual/p13-sdk-boundaries-20261208` | `3ddd8c58` | #902 | Implemented-but-unmerged, Blocked |
| `qual/p13-tfhe-qa-hardening-20261208` | `dc006b64` | #888 | Integrated (branch retained) |
| `qual/p13-tfhe-soak-2h-20261209` | `5fc38b0d` | #936 | Implemented-but-unmerged, Actively owned |
| `test/privacy-acceptance-fhe-20261205` | `98e8a398` | #858 | Integrated (via #863) |

Six P13 branches do not match the keywords: `nodata/friendly-hamilton-of2le4`, `nodata/ecstatic-edison-63nu1t`,
`nodata/eager-maxwell-ysloxr`, `fix/ct-c-2-event-log-privacy-20261207`, `audit/ct-c-2-fee-event-forensics-20261121` and
`claude/hopeful-rubin-qg5opn`.

`backup/p13-phaseF-20261203` is cited by main's ACTIVE_WORK and DEVIATIONS as the phase C-F source, but no head or tag
on origin matches it. UNVERIFIED: whether it exists anywhere else.

## 8. Authoritative FHE implementation candidate

- **Base:** `origin/main` `27b2acd0`. It holds:
  - the CT-1 Zama fhEVM adapter, manifest, decrypt scheduler and `future/p13` lifecycle/store/terms/modes;
  - the #905 security port;
  - the #888 qualification tooling;
  - the #901 dormant settlement verification library.
- **Next increment:** #922 @ `b4f998b0`, on the same lineage as the merged #905. It is the only open PR that changes P13
  production source. It merges with main apart from `DEVIATIONS.md`, and its code with main passes typecheck and 2258/2258
  vitest tests. It is blocked on renumbering P13-53..55 and on its queued CI.
- **Qualification layers, not implementation:**
  - #936: tooling and soak evidence; only the `ACTIVE_WORK.md` conflict remains.
  - #902: blocked on rebase, retarget and fixture updates for main's chain-preset check.
  - #944: native tfhe-rs differential research, additive.
- **No competing implementation exists.** `future/p13-confidential-amounts` is a superseded doc commit,
  `backup/p13-phaseF-20261203` is not on origin, and every other keyword branch is an ancestor of main.

## 9. Not verified here

- Hardhat contract tests: #872 and #442 tests, and the #922 router (NatSpec-only change; 0 non-comment lines changed).
- Lint, build and coverage thresholds on the combined trees.
- The review snapshots cited in PR bodies: #866 `0223feb4` and #442 `7c5d0708`.
- How the queued CI runs ended after the snapshot.
- Whether #902's CI ran against the merge with its stale base. This is inferred, not read from logs (section 5).
