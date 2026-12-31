# Owner directive: supplemental privacy features (2026-12-29)

> **Status 2026-12-31: owner confirmation open.** A Claude session wrote this record. Two records on main do not count it
> as approved: [OWNER_SCOPE_20261230_PPV1.md](OWNER_SCOPE_20261230_PPV1.md) ("Landing it is a separate owner decision")
> and the [Session 8 ledger](../consolidation/session8-20261230/LEDGER.md) ("It is treated as not approved"). The text
> below is unchanged and is here only because the RAILGUN documents cite item 1. That work rests on the owner's RAILGUN
> completion request of 2026-12-30 (`GP-1230-S8-RAILGUN` in [ACTIVE_WORK.md](ACTIVE_WORK.md)). Privacy Pools V1 (item 2)
> has its own record, the first one named above. This file approves nothing by being here, and items 3 to 7 are not
> approved.

Recorded by Session 6 from the owner's session directive of 2026-12-29. It adds to, and for the items below explicitly reverses, the owner scope of 2026-12-15 ([OWNER_SCOPE_20261215_PPV2_HOLD.md](OWNER_SCOPE_20261215_PPV2_HOLD.md)). The 2026-11-25 stop-work directive and the shared-core clarification still bind for everything not named here.

## Approved for development (testnet only, disabled for production)

1. RAILGUN integration (reverses "RAILGUN is deferred").
2. Privacy Pools V1 integration (0xbow). Privacy Pools V2 stays paused; V1 is approved as its own integration, not as a stand-in for V2.
3. Gas sponsorship.
4. Confidential transaction amounts, only through established provider protocols (no FHE, no custom primitives).
5. Anonymous withdrawals, only through approved provider protocols. No anonymity claims.
6. Privacy-preserving fee handling, with every third-party fee disclosed.
7. Shielded cross-chain payments, only through established providers; no new bridge contracts.

## Still excluded

Custom ZK shielded payment protocols (P14), Privacy Pools V2, the privacy pipeline engine, selectable privacy profiles, FHE and the Zama SDK, GhostStore, GhostTeams, GhostID, GhostPOS and archived merchant extensions.

## Constraints

Non-custodial, client-side signing, user-held keys, static GitHub Pages deployment, HTTPS and Tor where supported, testnet-only execution, explicit provider disclosures. No GhostPay-operated backend, relayer or database, no new smart contracts and no mainnet activation without separate owner approval, no purchase of provider services. These integrations stay out of the lean beta artifact and off by default until separate qualification and activation approval. Existing release, paused-module and lean exclusion gates are not weakened.

## Process

Session 6 runs one swarm per feature with at most three active at a time (initially 1, 2, 3; queue 4, 5, 6, 7). Claims: `GP-1229-S6-SUP-*` in claims.json. Payment and fund-recovery work keeps priority.
