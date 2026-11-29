# GhostPay read-only inventory — 2026-11-29

Checked from **2026-11-29 02:08:06 UTC** through **2026-11-29 02:11:15 UTC**. Main remained `0934ea094cb1db90293b74d2d1e9d9324e09a883`, tree `1ffed94d3568537da2d0d370136b53f3bb116b9d`.

## Full current enumeration

- **886 branches**, **847 distinct heads**, **174 open PRs**.
- Branch pages: eight pages of 100, terminal page nine of 86. Open PR pages: 100, terminal 74. Unique identities were validated; all 174 same-repository PR head refs match the branch map.
- **154 drafts**; **95** target main and **79** target another branch. No fork-headed PRs in this snapshot.
- These counts match the prior reported 886/847/174 checkpoint. Matching counts alone do not prove unchanged tips.

## Archival integrity

All **34** frozen `archive/owner-stop-20261125/` refs exactly match the manifest at main, blob `32a80827fbb8d2f3fc834e5c18e2d291942eb3ba`. All **34** original branch names remain present. **33** original tips are unchanged from the manifest.

The already-known exception is #636, `nodata/brave-meitner-974y9e`: original/frozen `57505cb294cf1780036ff004d60e3fcb7b75917a`; current source `b05addc2fa9e353b34e959f0e1b345d4baaeeaff`. Fresh GitHub compare reports 815 ahead, zero behind, and merge base equal to the original source, preserving its ancestry. This is an ancestry statement, not an 815-commit semantic audit. #636 remains open; its excluded dashboard changes remain held. No archive or source ref was changed by this task.

## Integration lease and enforcement visibility

Current lock branch `automation/ghostpay-integration-lock` is `489f8d50b8382433381b981d00ad9b170197d7e2`. Actual lock JSON is **held**, generation **79**, owner **claude-cloud-lead-ghostpay-6a**. Its expiry timestamp does not release it.

The branch metadata advertises protection disabled and required status contexts empty. Repository rulesets returned an empty array. The dedicated branch-protection endpoint returned **403 Resource not accessible by integration**, so its detailed settings could not be inspected. Owner-defined review, exact-head, security/browser and lease gates remain binding; no auto-merge or takeover is authorized.

## Newest six open PRs

| PR | Exact head | Base branch | State |
|---|---|---|---|
| #794 | `519777adc6851523efa5dd25e05e3a558ff54bb1` | `ux/nov28-sweep` | Draft |
| #793 | `0f6d50de8fa8844aed7dbba0c86c9cfdc3fae18f` | `qa/direct-sweep-live-clock-20261128` | Draft |
| #792 | `4c8b0b27d5c0b351bce83b4c664aaead3a6064e1` | `integration/scan-recovery-769-781-248` | Draft |
| #791 | `83447394a371555122b2186b8e819e3d57e67521` | `integration/owner-priority-20261128` | Draft |
| #790 | `c3602a9c4e05cdec54908bf7d472d7a1a25c8b26` | `main` | Draft |
| #789 | `8ce1298ffe1aeec26525e8da42921593b489e6af` | `main` | Draft |

Metadata review preserves the distinct #772/#794 and #774/#793 sweep designs and their parent targets. #792 remains a test/evidence follow-up to #784; #791 targets #789; #790 is QA tooling on main; #789 is the recovery/navigation composition. Descriptions report scoped qualification, but this inventory task did not independently requalify their checks or approve a combined candidate. Empty assignee arrays do not establish that any of this work is unowned.

## Comparison to an older exact branch map

Compared with `branches-872-recovered.json` at immutable ledger `0f7c06b636c8c04c0b0ff9ce8dcbcb5d540812ab`, blob `5cdd916068697dd67a35981ccb362169b74d5ceb`: **14 added names**, **15 changed tips**, **zero missing names**. These are changes from the older 872-ref recovery artifact, not changes since the latest 886-ref count checkpoint. Exact names and heads are in `baseline-diff.json`.

All 14 added names have fresh main comparison metadata and path lists in `added-ref-comparisons.json`. #793 is 4 ahead / 29 behind main and #794 is 6 ahead / 3 behind main, reflecting their stacked donor bases. The other 12 are ahead with zero behind. The one added ref without an open PR, `claude/pages-beta-qual-20261127` at `4e125dc633fca7ccc5a69a6621400f8ec6d5d9b1`, contains four documentation paths only; it is not a missing runtime implementation.

## Source-pinned ownership and ledger readback

At **2026-11-29 02:11:53 UTC**, the existing ledger branch `integration/ghostpay-autonomous-ledger-20261121-5ceb` remained `0f7c06b636c8c04c0b0ff9ce8dcbcb5d540812ab`. The lock content Git blob is `027232f52fd8ccc0bb0d768f33eddbc64b79ff5e` at lock commit `489f8d50b8382433381b981d00ad9b170197d7e2`.

Each newest PR's own exact-head `docs/ai/ACTIVE_WORK.md` was read. Source-pinned excerpts and blob IDs are preserved in `newest-six-ownership.json`:

| PR | Recorded owner |
|---|---|
| #789 | ChatGPT coordinator 7127cc2b05b6 |
| #790 | ChatGPT `/root/fee_analysis`, delegated by lead; original QA-lab donor remains with Codex |
| #791 | ChatGPT coordinator 7127cc2b05b6 |
| #792 | ChatGPT coordinator 7127cc2b05b6 and assigned reviewers; original scanner integration remains with Codex |
| #793 | ChatGPT coordinator 7127cc2b05b6, privacy_status reviewer; donor remains with its Codex owner |
| #794 | ChatGPT `/root/feature_status`, delegated by lead; donor owner retained |

These claims are existing ownership records, not new assignments, release permissions or automatic transfer to this consolidation task. Original donor and archived/mixed-feature holds remain binding.

## Files and limits

- `branch-map.json`: all 886 exact branch identities, head SHAs, archive flags, open-PR relations and the scoped fresh divergence metadata.
- `open-pr-map.json`: all 174 PRs, exact head/base, draft state, author, assignees, requested reviewers, labels and text references. Text references are not verified issue links or ownership.
- `newest-six-prs.json`: full current descriptions retained as source evidence.
- `archive-integrity.json`: all 34 original/frozen comparisons and fresh #636 ancestry evidence.
- `integration-lock.json`, `protection-evidence.json`, `summary.json`: raw lock, access-limited enforcement evidence and machine-readable findings.

No runtime tests or remote mutations were performed. Global semantic unresolved count remains unknown. This refresh preserves, and does not replace, the authoritative historical branch dispositions or qualify a merge.

