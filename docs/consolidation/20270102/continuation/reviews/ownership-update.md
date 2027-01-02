# Tooling and release ownership update

GP-0102B-REV-C · independent AI source review · 2 January 2027, 13:07 UTC · [base 713a47beb603a12bf8d5db144301fd0796528328](https://github.com/djshellshoxxx/GhostPay/commit/713a47beb603a12bf8d5db144301fd0796528328)

## #1384 corrected both previous blockers

[853f2323408c985ddb58ecc14c8a556ef2ddf2f3](https://github.com/djshellshoxxx/GhostPay/commit/853f2323408c985ddb58ecc14c8a556ef2ddf2f3) merges the earlier #1384 tip `2e18173af3cb593a8c975ad5f0a65895318f0d97` and main, in that order. Tree `488fa3be62e1df77c0e95f1c093347efcd15a483` preserves all 20 non-claim files changed in #1385 byte for byte. The six claim lines inserted into #1384 match the six additions from #1385 exactly. The previous archive is unchanged. Scoped lookups find both inventory headings and the Sepolia heading. GitHub reports this composition as mergeable.

All 14 knowledge records now match the file blobs at this head. Only [NK-010](https://github.com/djshellshoxxx/GhostPay/blob/853f2323408c985ddb58ecc14c8a556ef2ddf2f3/.ai/negative-knowledge.jsonl#L10) changed. It cites the [current checks](https://github.com/djshellshoxxx/GhostPay/blob/853f2323408c985ddb58ecc14c8a556ef2ddf2f3/apps/web/src/lib/manifest.ts#L59-L63) and pins the manifest loader at `c23d133043373eb439551dc730a16fab50e970a9`.

**The inventory owner still controls integration.** GP-INVENTORY-0102 refreshed its [registry record](https://github.com/djshellshoxxx/GhostPay/blob/591b26fd8c8a46133df2b4372ea2ec00930afa7d/claims.json) at 13:02:25 UTC. The PR introduction still described the older f037949a review. Checks were pending. Two new unresolved threads on 853f2323 concern [symlinked CLI entry points](https://github.com/djshellshoxxx/GhostPay/pull/1384#discussion_r5122497458) and [rename source paths](https://github.com/djshellshoxxx/GhostPay/pull/1384#discussion_r5122497462). The cited [entry comparison](https://github.com/djshellshoxxx/GhostPay/blob/853f2323408c985ddb58ecc14c8a556ef2ddf2f3/scripts/agent/negative-knowledge.mjs#L533) uses lexical path resolution. The [PR file query](https://github.com/djshellshoxxx/GhostPay/blob/853f2323408c985ddb58ecc14c8a556ef2ddf2f3/scripts/gp/cli.mjs#L89) reads only the destination name. Leave both follow-ups and the fresh qualification to the owner. The complete #1249 history is still present.

## Intersections with active integrations

Compared with the 30 changed paths in #1384, the only shared file in each row is `docs/ai/ACTIVE_WORK.md`. None of these branches touches a knowledge pin.

| Candidate | Exact head | Other changed files | Claim additions |
|---|---|---:|---:|
| Home and receipts | `0608556fe937cbe92e83683fb984da2e9ac70942` | 7 | 28 |
| Checkout and journal | `5330faf8ecdf263c479c605c5e27d9a8da61ad24` | 4 | 16 |
| Release verification | `fd5c21a2ddda7c4c75672475261f5bce5a30692c` | 1 | 4 |

A three-way Git comparison showed conflicting claims in each combination with #1384. Preserve all intervening entries and the inventory archive, then compare every non-claim blob and requalify the resulting composition. If #1384 lands first, follow its [updated guidance](https://github.com/djshellshoxxx/GhostPay/blob/853f2323408c985ddb58ecc14c8a556ef2ddf2f3/AGENTS.md#L5) for archived claims and handoffs.

## #1387 and #1386 remain separate

- [#1387](https://github.com/djshellshoxxx/GhostPay/pull/1387) at `92f225d437dd9e4ffa967b17c23eae3537ea579a` remains an active GP-PORTABLE-0102 draft. Its merge base with the new parent is 2e18173a. At 13:07 both REST and GraphQL returned that earlier base SHA, while the live parent branch pointed to 853f2323. The 30 successful checks and one neutral check therefore provide no qualification for a new combined head. Its 24 incremental paths intersect the parent update only in the claim log. Preserve the parent’s NK-010 correction when synchronizing. Wait for the parent, retarget, review and rerun CI.
- [#1386](https://github.com/djshellshoxxx/GhostPay/pull/1386) still had the same release-only PR instructions and GP-P0-RELEASE-0102 source claim. No new comment on #1386, #380 or #1250 since 12:45 UTC established a handoff. No transfer appeared in the refreshed registry. The PR had one outstanding check at 13:07 UTC. Leave its integration with the release owner. The Q8 and Q18 record remains confined to this workflow.

This check used Git objects, scoped claims and read-only GitHub metadata. I executed no donor code, release workflow or application tests. No repository or remote state changed.
