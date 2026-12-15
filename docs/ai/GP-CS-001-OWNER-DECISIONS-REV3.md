# GP-CS-001 revision 3 — owner-approved architecture decisions

Owner approval 2026-12-10. Supplements the ZK-first directive and GP-FHE-RETIRE-01. Supersedes conflicting earlier evaluation policies; existing owners must reconcile ADR-0030 and PR #866 through review. NO-GO remains.

| Decision | Approved policy |
|---|---|
| D1 | Evaluate RAILGUN; block activation pending independently verified BN254 security resolution. Audit GhostPay's own proof systems for exposure. RAILGUN is not yet an approved settlement protocol. |
| D2 | Ethereum first; one approved stablecoin on Ethereum testnet. Sepolia candidate subject to protocol support. Exact token and deployment unapproved. Subsequent compatible popular networks ranked by payment demand, adoption, liquidity and security. Bitcoin privacy deferred; preserve existing standard Bitcoin functionality. Monero and Zcash reference only. |
| D3 | Preserve signed versioned invoice privacy binding and fail-closed behavior; no silent downgrade. |
| D4 | Permit disclosed non-custodial external providers with independent verification. No sharing spending keys; prefer local proofs and note decryption. No GhostPay-operated backend, relayer or database. |
| D5 | Evaluate both client-side CSPRNG with range enforcement and manipulation-resistant randomization before selection. Retain 100–20000 ppm (0.0100–2.0000%), four decimal percentage precision, locked authorization, sender/recipient liability, atomic confidential fee. Compare grinding, bias, aborts, privacy, cost and availability. Basis, rounding and dust remain open. |
| D6 | Preserve independent recovery, separate key roles, encrypted backups and reimport verification; Tor downloadable encrypted journal and standalone offline recovery. Reconcile chain state before retry. |
| D7 | Prefer commercially permissive dependencies; verify exact licences and audit scope. |
| D8 | Preserve all security, testing, professional audit and activation gates. |

## Evaluation evidence required
Inspect existing packages/external-pools-railgun before creating duplicate integration. Verify exact deployed protocol, curve and migration status, verifier, ceremony, artifact hashes, upgrade controls, testnet availability, stablecoin address/decimals, confidential recipient/fee/change outputs, browser/Tor, provider metadata and independent recovery. Record evidence and unresolved blockers; do not assume a BN254 migration has occurred. Compare fee enforcement approaches without changing active fee behavior during FHE retirement.

No new contracts, live testnet deployment, mainnet, activation or production funds authorized by this record. Preserve standard payments and existing ownership. FHE/hybrid retirement remains governed by GP-FHE-RETIRE-01. Final protocol, deployment and asset pins, fee enforcement, independent audit and activation remain open.

Authoritative Page: https://chatgpt.com/space/page_5573c200f12081918ceeffb4b0314eff
