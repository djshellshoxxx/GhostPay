# Read-only donor uniqueness and ownership inventory — 2026-12-01

Scope: source/metadata comparison only. No repository edits, ref changes, fetches, PR mutations, merges or external messages. Evidence is written only to this task directory. Read AGENTS.md, docs/ai/WORKFLOW.md, HANDOFF.md, STOP_WORK_20261125.md, SECURITY.md and relevant privacy invariants/threat-model source. All ten owner exclusions remain binding.

Pinned baseline: origin/main 0934ea094cb1db90293b74d2d1e9d9324e09a883. Checkout initially 81dde55244d2b6341f0cf4c0ffb9d784e89b270d; untracked GhostPay/ and docs/handoffs/RECOVERY_CROSS_ENGINE_20261201.md were preserved. Parent owns fetch/integration and active-chat coordination.

## Recommendation: #777 is a unique, bounded donor

PR #777 head 0e31e4a0489fa8ebf02ce0bc4751b3bcfce0fb3d, branch automation/20261128/bug/netstate-reconnect-clock-skew. Merge-base with pinned main: 70458ebe3ae4a5502d7c39ae25d37342dbde971b. Four unique commits: ownership 722ed876ee471c8bafb7ae42908db5158c423a8d; regression fadc52bbc13dcec67d0cee449b5b7a497eea3e85; fix 763bc8ace72f10f9baef0edf3e056c3410fc2916; handoff 0e31e4a0489fa8ebf02ce0bc4751b3bcfce0fb3d.

packages/ux-core/src/netstate.ts is still baseline blob 18a29c06d6a33d4023759a5236bb07cfe85ffee2 on both pinned main and #818 head 560245e74e173481b1ef0badc0526af3bce21fc2. Donor changes it to 992ffecb66c3b6bdfa40c0fbb709aad07cb78f4b. One runtime line adds clockSkewSec: undefined to browser-online endpoint reset. This invalidates an observation while existing reachability becomes unknown. No network probe, new wiring or feature activation occurs.

Donor regression packages/ux-core/src/netstate.reconnect.test.ts is absent on pinned main and pinned #818. The complete PR has only runtime, new45-line regression, additive ACTIVE_WORK claim and19-line handoff. Original baseline and fresh warning thresholds remain covered by donor intent. Parent sibling privacy_bug_review independently executed in-memory TS5.9.3 synthetic baseline/donor tests:15 fixtures per source, ages0/300000/300001 × skews-600/-120/0/120/600. Main6 wrong stale clock warnings; donor0; all30 input states immutable. This worker did not run native Vitest, build, lint or browser tests. Donor's historical1296-scenario comment is prior evidence, not a fresh execution here.

Ownership coverage: complete current open PR metadata pages1=100,2=96,3=0, with exact heads, is saved. Targeted complete changed-file reads were made for #777, #726, #761, #228, #327, #326, #354. An attempted complete196-PR changed-file refresh was cancelled at the parent's request before yielding a completed aggregate; NO complete fresh changed-file census is claimed. Pinned-main ACTIVE_WORK search finds only the older netstate.stale-summary claim at3021–3025, owning netstate.ts and netstate.stale.test.ts. The reconnect claim exists on #777. Main source already contains effective stale handling, but this inventory does not independently close the old ownership claim. Parent sibling explicitly confirmed it performs review only and will avoid the reconnect hunk. Current active-chat exclusions and final overlap/integration ownership remain parent-managed.

## Other selected donors

- #726 head e721985ad9258f2e9c6ce7d0cdcc5cf87146db71: duplicate runtime AND regression. reconcile.ts blob b0d63dfb4846d61f4c199bc9374932677abbe0e7 and reconcile.exact-tolerance.test.ts blob a6fedfa548606b97f4eff9ad190e409208bbc4aa are exact on main and donor. Do not reintegrate; residual documentation can be retained separately.
- #761 head be1eb6cf0e2b097f6430c83bfcc3dc3ce5045764: preserved test-only candidate, not a second runtime fix. PrivacyControls.donor300.test.tsx is absent on main, donor blob7425cbe3842903fba5ffb57f446c6d77f1165337. Its three production dependencies PrivacyControls.tsx, SensitiveContent.tsx and privacyMode.tsx have exact identical donor/main blobs69e42c41…,f9c14f85…,88e9c67d…. This gives a small independent future qualification candidate. No native test execution or complete final-head overlap clearance is claimed.
- #228/#327/#354 production blobs differ from main; difference alone is not uniqueness proof. They are NOT recommended for integration based on this inventory. Their original branches/PRs remain preservation records pending semantic qualification.

## Pipeline ownership check requested by parent

All196 open PR titles and head branch names filtered for privacy-pipeline, pipeline, chaining or executor: zero matches. Pinned-main ACTIVE_WORK has one privacy-pipeline mention at4422, a privacy-profiles claim explicitly excluding packages/privacy-pipeline. No direct active pipeline claim was found in these searches. This is bounded claim evidence, not a complete all-PR file overlap proof. No implementation audit was performed by this inventory worker. Parent's privacy pipeline agent owns the separate consent/plan-mutation assessment.

## Evidence files and limits

branch-uniqueness-pr-metadata.json: fully paginated196-row metadata census.
branch-uniqueness-blobs.json: exact #777/#726/#761 Git batch object results.
branch-uniqueness-selected-privacy-blobs.json: selected production dependency blob comparisons.
branch-uniqueness-current-main-claims.json: exact pinned-main ownership search matches.
branch-uniqueness-777-files.json: precise donor file inventory and relevant patches.

No deployment, release qualification, native security audit, real funds, wallet operation or source/ref mutation occurred.
