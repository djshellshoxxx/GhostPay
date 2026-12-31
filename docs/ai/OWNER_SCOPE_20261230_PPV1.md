# Owner instruction: Privacy Pools V1 completion (2026-12-30)

Recorded from the owner's request to the Claude Code session that opened PR #1293 (2026-12-30). It covers **0xbow Privacy Pools V1 only**.

## Approved

- Complete the V1 integration: provider integration, browser SDK compatibility, approved asset support, ASP eligibility validation, external provider compatibility, fee disclosure, encrypted recovery, transaction reconciliation, invoice wiring and an original GhostPay UI.
- Keep the documented emergency return-to-depositor recovery (ragequit).
- Integrate eligible work after independent review and green CI.

## Binding limits

- Non-custodial, client-side, static-hosted, testnet only.
- No new contracts, custom cryptography, backend, GhostPay-operated relayer, database, real funds or mainnet.
- Disabled by default and outside the lean beta release until separately qualified and approved.
- BN254, licensing, audit and activation gates stay in force.
- Privacy Pools V2, FHE and other deferred features stay excluded. V1 is its own integration, not a stand-in for V2.

## Relation to earlier records

For Privacy Pools V1 this supersedes the "preserved and dormant" disposition in [SCOPE_RECONCILIATION_20261216.md](SCOPE_RECONCILIATION_20261216.md). Everything else in the [2026-12-15 scope](OWNER_SCOPE_20261215_PPV2_HOLD.md) and the 2026-11-25 stop-work directive is unchanged.

A broader session-written record of 2026-12-29 (branch `claude/s6-sup-scope-1229`) also names other features. It is not landed here. Landing it is a separate owner decision.
