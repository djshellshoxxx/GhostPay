# Owner instruction: RAILGUN completion (2026-12-30)

Recorded, in shortened form, from the owner's request to the Claude Code session that opened PR #1294 (2026-12-30). The tools and skills that the request names are left out. It covers **RAILGUN only**.

## Approved

- Coordinate with the lane `GP-1229-S6-SUP-RAILGUN` (`claude/s6-sup-railgun-1229`) and the other active claims, without duplicating or disturbing their work.
- Consolidate the RAILGUN pull requests and branches, first #1013, #996 and #1138, and account for #875 and #1003, which are merged.
- Reuse established code: the `wallet`, `engine` and `cookbook` projects of Railgun-Community. Railway Wallet is a reference only.
- Complete the engineering: one reconciled provider architecture, the real SDK, encrypted local storage, the browser runtime, payment and invoice wiring, transaction review, fee disclosure, eligibility handling, recovery, reconciliation and an original GhostPay UI.
- Qualify it: local synthetic end-to-end tests, upstream conformance checks, recovery drills, mobile and browser tests, independent defensive review and CI on the exact head.
- Integrate eligible work after independent review and green CI.
- Keep auditing for missing implementation or integration until all authorized engineering is complete, and deliver a completion report pinned to a commit: merged code, verified functions, and the blockers that wait for the owner or for others.

## Binding limits

- Non-custodial, client-side and static-hosted. The core payment paths stay as reliable as they are.
- No new contracts, custom cryptography, backend, broadcaster operation, real funds or mainnet.
- Only reads of public test networks, until the owner explicitly allows transactions there.
- Disabled by default. The BN254, licensing, independent audit and owner activation gates stay in force.
- All actionable findings are resolved without weakening existing gates.
- The provenance of dependencies, artifacts and sources is verified. Only licence-compatible, verified upstream code is reused.
- The private proof of innocence (PPOI) requirements and the fail-closed behaviour stay.
- No AGPL, GPL or unlicensed material without resolving the licence requirements that apply.
- RAILGUN stays independent of Privacy Pools. FHE and the deferred features stay excluded.

## Relation to earlier records

This section is the reading of the session that recorded the instruction. The request itself does not name these records.

For RAILGUN this supersedes "RAILGUN is deferred" in the [2026-12-15 scope](OWNER_SCOPE_20261215_PPV2_HOLD.md) and in [SCOPE_RECONCILIATION_20261216.md](SCOPE_RECONCILIATION_20261216.md). Everything else in that scope and in the 2026-11-25 stop-work directive is unchanged. Privacy Pools V1 has [its own instruction](OWNER_SCOPE_20261230_PPV1.md).

A broader session-written record of 2026-12-29 (branch `claude/s6-sup-scope-1229`) also names other features. It is not landed here. Landing it is a separate owner decision.
