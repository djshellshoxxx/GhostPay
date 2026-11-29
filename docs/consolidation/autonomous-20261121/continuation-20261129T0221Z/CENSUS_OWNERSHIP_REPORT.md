# GhostPay census, ownership and preservation checkpoint

## Snapshot and scope

The complete remote snapshot was collected from **2026-11-29 02:27:06.604 UTC to 02:27:07.380 UTC**, pinned to main `0934ea094cb1db90293b74d2d1e9d9324e09a883`. Current-main AGENTS, STOP_WORK, WORKFLOW, HANDOFF and ACTIVE_WORK were read before source review. All ten owner exclusions remain binding. This worker made no remote changes, acquired no lease and ran no runtime tests.

There are **886 branch refs, 847 distinct branch heads and 174 open PRs**. Branch pagination returned nine populated pages followed by an empty tenth page; PR pagination returned two populated pages followed by an empty third page. Full raw responses, terminal pages, exact ref mappings, PR heads/bases and collection times are preserved. The snapshot is a bounded read interval, not an atomic GitHub transaction.

## All-ref graph comparison

The local full commit graph resolved all 886 branch heads and all 174 PR comparisons without a missing commit or ancestry-query error. Against pinned main, 496 refs are strict ancestors, one is main itself, 360 diverge, 26 are ahead, and three have unrelated histories. Each ref has its exact head, tree, merge bases and ahead/behind result in `branch-relationships.json`.

The following partition gives each ref exactly one mechanical disposition, with precedence frozen archive, coordination, main reachability, exact main tree, exact PR head, other PR ancestry, residual:

| Disposition | Refs |
| --- | ---: |
| Reachable from main | 492 |
| Frozen owner-stop archive | 34 |
| Exact open-PR head | 173 |
| Otherwise retained in open-PR ancestry | 31 |
| Coordination ref | 2 |
| Residual requiring historical or semantic evidence | 154 |
| **Total** | **886** |

The raw overlapping flags separately record 497 refs reachable from main including main itself, 177 refs matching an open-PR head, and 105 non-main refs that are ancestors of a different open-PR head. Those flags are not additive. The 174 PRs have 173 distinct source SHAs. Two refs have the current-main tree but are already assigned by higher-priority categories.

**The 154 residuals are branch refs, not unique features, defects or outstanding behavioral obligations.** They include historical and documentation work whose prior semantic dispositions must be preserved. No global behavioral unresolved count is established; it remains `null`. This complete graph refresh repairs the prior missing per-ref mechanical evidence, without claiming semantic completion or replacing the November 24 classifications.

## Delta from the latest complete durable machine snapshot

The comparison baseline is the recovered **872-ref/160-PR** dataset preserved in ledger commit `9bd649af752380714423125b3732898f734d7bf2`. Its exact Git blob and SHA-256 identities are in `baseline-provenance.json`. Later comments reported counts, but did not provide a later complete recoverable per-ref map.

The delta contains **14 new refs, 15 advanced refs, zero absent refs, 16 newly open PRs and two PRs no longer open**. All 15 changed refs are proven fast-forwards. The new open PRs are #779–#794. Fresh individual reads confirm **#355 and #569 closed unmerged**, with source heads `0fb2831a1b89430c69896f6db57306cd5518e55f` and `c30283d28ec15f0c4fddb8a80d1c5f60ee590401` retained. Twelve existing PRs have changed head, base or draft metadata: #380, #636, #643, #665, #720, #722, #753, #760, #761, #769, #770 and #773. All before/after identities are recorded in `delta-from-durable-872.json`.

New stacked ownership must be preserved: #780 targets #770's branch; #791 targets #789; #792 targets scanner composition #784; #793 targets #774's live-clock branch; and #794 targets #772's direct-sweep branch. Their paths and ancestry do not authorize independent extraction.

## Frozen archives

**All 34 frozen archive refs exactly match the owner manifest. All 34 original source branches remain present; 33 remain at their archived SHA.** The known exception is `nodata/brave-meitner-974y9e`, now `b05addc2fa9e353b34e959f0e1b345d4baaeeaff`, while its archive remains `57505cb294cf1780036ff004d60e3fcb7b75917a`. PR #636 explicitly carries the F04 dashboard/containment HOLD. Its advancement is preservation evidence, not eligibility to integrate stopped dashboard behavior.

## Coordination and owned work

The integration ref is `automation/ghostpay-integration-lock` at `489f8d50b8382433381b981d00ad9b170197d7e2`: **generation 79 remains held by `claude-cloud-lead-ghostpay-6a`**. Its recorded expiry does not release it. The protocol is `git-ref-nonforce-cas`; only an explicitly released current record permits acquisition through an expected-head, non-force update. This worker did not take or change the lock.

The atomic work-claims ref remains `411c7213439fd88f7d16405d87e0afbb3f692230`. Active claims retain primary direct-sweep review/signing and live fees, cross-tab sweep integrity, Create stale-result handling, secondary-provider manifest readback, duplicate-journal capacity, scanner route/cancellation behavior, and scoped recovery/privacy documentation. Preserve their exact path and scope boundaries.

The current #380 head `9bd649af752380714423125b3732898f734d7bf2` adds an explicit `780bf72daae5-root` claim under `continuation-20261129T0215Z/`: evidence/ownership only, #616's 19 incremental source paths, scanner source/control-flow review, and inventory. Its `followup616`, `scanner_review` and `inventory` workers must not be duplicated or overwritten. Scanner remains owned by #270/#784; current comments contain coordination requests but no affirmative extraction agreement. #792 is the owned scanner follow-up.

## Narrow dispositions and next work

| Source | Supported outcome |
| --- | --- |
| #761 local recomposition `64ff0ff375a3ce1ca927cfcf28a6bee7038d4873` | Independent Standards/preservation review found no hard documented violation or material heuristic issue. Three-path diff only; exact original test and handoff, additive registry; every main leaf preserved. See the separate 231-word review and proof. Hosted qualification, Spec review and legitimate integration coordination remain separate gates. |
| #254 `2b4b1e912350cb18c630a68b5c1990426e29dbc0` | The November 28 source reconciliation supersedes the old unclaimed-residual description: four directly matched test intents, ten related/partial, one exact Bitcoin boundary unproven. Eight cited current-main blobs remain unchanged. This is historical Bitcoin proof-of-concept material outside approved beta scope, not unowned beta work. |
| Broad sweep composition `2748c9bfd55bd226c7801c15a7acdd955ab70339` | Root owns semantic reconciliation. There are seven best common ancestors, so this worker deliberately did not select an arbitrary single-base delta. No missing-object blocker is claimed. |
| Guard pair `63994db6cff8b3b3ca698427eee9e95904230546` / `1d28f24d86f40c7af5d4187f5d0b3b0d0bf79c78` | Own-delta path/blob maps and current PR path overlaps are saved. Different source blobs do not prove missing behavior; relayer and scanner/sweep overlaps constrain any extraction. |
| Recovery `371d235c3e5926014c00e027196b6aa567ea1b82` | Own-delta source/path overlap map is saved. A separate source reviewer is checking a possible post-sign permit-expiry regression oracle; no unique merge-ready fix is claimed here. |

The per-ref map, all 174 PR path maps, selected donor mode/blob comparisons, current owner evidence and source-only limits accompany this report. Preserve historical semantic evidence and source refs. Continue only a demonstrated, in-scope, unowned or explicitly coordinated obligation; exact-hosted-head checks and the integration lock remain necessary for promotion.
