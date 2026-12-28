# GhostPay · Session 1 consolidation

[Shared board](https://github.com/djshellshoxxx/GhostPay/issues/1250) · [Handoffs](https://github.com/djshellshoxxx/GhostPay/pull/380) · [Path claims](https://github.com/djshellshoxxx/GhostPay/blob/automation/ghostpay-work-claims/claims.json) · [Integration lock](https://github.com/djshellshoxxx/GhostPay/tree/automation/ghostpay-integration-lock)

**Release remains NO-GO.** This ledger separates incorporation, functional testing, hosted acceptance and activation. Tests use local, synthetic data. It grants no signing or deployment authority.

## How to read the evidence

- [Snapshot](snapshot.json) gives UTC, source pins, main, unmerged counts, ref changes and exact candidate memberships. Use [PR rows](pull-requests.jsonl) for branches, bases, current owners, checks, direct ancestry dependencies, reviews and the disposition. The corresponding [branch rows](branches.jsonl) cover every current head. An earlier [PR capture](original-prs.jsonl) and [branch capture](original-heads.jsonl) preserve the original tips independently of later merges or changes. [Recent merges](recent-merges.jsonl) record the 40 latest direct merges into main at capture.
- The original inventory contained 155 open PRs, 64 drafts and 1,358 heads on b07732f0455ed2d4960c511c3b62a9592fdfc2cd. The live GitHub snapshots may move while checks run. Always fetch the current heads, review messages and check outcomes again before integration. Only the published main SHA establishes what reached main.
- `where` records exact Git ancestry unless its value ends in `-projection`. The [mapping](projected-sources.jsonl) identifies selected source commits with #1103 and its eleven workflow-related paths held out. Original donors stay intact. Candidate ancestry alone cannot prove that every behavior survived a conflict. Keep source PRs open until a successor is verified. A local candidate pin may precede its first remote publication.
- The `claims` column links current registry entries by branch. Session transfers in #380 override stale labels. Pending, neutral, skipped and failed checks supply no positive test evidence. Conditional publishing steps are not PR jobs. The repository exposed no configured required checks at initial inspection. The queue still requires green applicable hosted work, independent review and owner approval for CODEOWNERS changes. No changes to protections or settings.
- For unmerged donors the pinned path comparison uses mode and object ID, including deletions, outside the shared ownership log. `differentMain` and `differentCore` count mismatching postimages. `unmatchedPatchIds` is a screening count of ordinary donor patches absent from the compared histories. It cannot prove behavioral equivalence. Prior `beta-*` and `C1-*` outcomes retain the exact-head dispositions in [the beta review](https://github.com/djshellshoxxx/GhostPay/tree/21fbcb8a3569a985feb45717317bf6e62dafb739/docs/beta/dispositions) and [C1](https://github.com/djshellshoxxx/GhostPay/blob/df02da69c/docs/consolidation/c1-20261224/ledger.jsonl). Reopen evidence only for remaining, independently useful work. Preserve archival sources and historical reports.
- [Sweep test record](sweep-verification.txt) identifies the exact #1190 + #1235 combination and the later work still needed after that pin. Reuse only for the same implementation. [Feature status](features.md) records active gaps.

## Evidence updates

[Observed PR heads](head-history.jsonl) includes the initial PR capture, refreshed metadata and local fetch observations. A branch fetch is evidence of its tip only. It does not establish the base, review state or CI result of a PR at that instant. GitHub metadata and branch lists are sampled sequentially.

[Tracker review](duet-findings.jsonl) records the initial verification of the 23 findings from #1192 separately from later integration work. Use the follow-up field and [feature summary](features.md) to avoid attributing later changes to the reviewed source. The owner-maintained draft is unchanged.

The browser candidate is a parent of the combined candidate. At the 12:00 UTC capture the 11 browser rows include #1247 itself. The 91 other exact heads, 10 projected inputs and 48 individually assessed remaining PRs together with those 11 account for all 160 open PRs.
