# Architecture Decision Records

Format: Status / Context / Decision / Consequences. All ADRs below are **Accepted** unless noted.

## ADR-0001 Stealth scheme 1 derivation (pinned)
Context: ERC-5564 leaves `h()` implementation to the reference code. Decision: `S = p_eph · P_view` serialised as a 33-byte compressed SEC1 point; `s_h = keccak256(S)` (32 bytes); view tag = `s_h[0]`; `h = int(s_h) mod n` must be non-zero; `P_stealth = P_spend + h·G`; address = last 20 bytes of `keccak256(uncompressed_xy)`; `p_stealth = (p_spend + h) mod n`, reject zero. Matches `@scopelift/stealth-address-sdk@1.0.0-beta.5` (`getSharedSecret` default compressed output, `keccak256` of it). Consequence: differential tests against that package; test vectors regenerated from it and independently cross-checked by a second implementation inside the test suite (pure noble). A change of hash requires a new scheme id.

## ADR-0002 Invoice signing key
Decision: dedicated invoice-signing keypair (secp256k1 ECDSA via noble, EIP-191-style domain-separated digest over canonical CBOR-free JSON bytes), never the spend/view keys. The signature binds the payload; trust requires pinning the signer public key (merchant profile / embed). Bare links: integrity self-check only. UI wording must not say "verified seller".

## ADR-0003 No on-chain invoice id
Decision: no invoice id in any contract call or event. Single-use enforcement is client-side (nonce + expiry in the invoice, and the seller's local record). Consequence: a payer can pay the same invoice twice; sellers reconcile by amount/time from their scanner. Reduces fingerprinting.

## ADR-0004 Libraries and pinned versions
`viem` 2.x, `@noble/curves` 2.x, `@noble/hashes` 2.x, `@noble/ciphers` 2.x, `vite` 8.x, `react` 19.x, `vitest` 5.x, OpenZeppelin Contracts 5.x, Foundry 1.8.5, solc 0.8.28. Exact versions in lockfile and `THIRD_PARTY.md`. No other crypto library. Imports use explicit `.js` subpaths.

*Amendment 2026-10-21 (honest status):* the sentence "no other crypto library" holds for code written in this repository but **not for the installed dependency closure**. The pinned `viem` 2.57.7 depends on `@noble/curves` 1.9.1 and `@noble/hashes` 1.8.0, `ox` brings `@noble/*` 1.x including `@noble/ciphers` 1.3.0, and `@scure/bip32`/`@scure/bip39` bring more 1.x copies, so two major versions of noble are installed and viem's internal signing/hashing runs on the 1.x copies. `THIRD_PARTY.md` section 1 records the details and options (accept and amend, `overrides`, or wait for viem). No decision has been taken; this ADR stays Accepted for GhostPay's own code. Which 1.x modules end up in the web bundle has not been measured.

## ADR-0005 Envelope encryption
Decision: AES-256-GCM via Web Crypto, random 96-bit nonce, key random per invoice, AAD = `"GPI1" || chainId || signerPubKey`. Fragment form `#gpi=v1.<base64url>`. Label: bearer link, anyone holding it can read it.

## ADR-0006 No blocklist / no admin in contracts
Decision: contracts contain no sanctions list, admin, or pause. Sanctions/compliance policy, if any, is applied in the hosted frontend and relayer service (the parts the operator controls), documented in the Terms. Consequence: owner carries compliance responsibility for the services they run.

## ADR-0007 Owner wallet only via deployment manifest
Decision: `FEE_RECIPIENT` is a constructor argument. The UI reads recipient and contract addresses from `deployments/<chainId>.json` (signed in the release). No wallet address appears in source or config defaults. See FEE_SCHEDULE.md.

## ADR-0008 Multi-chain strategy
Decision: EVM first (identical contracts, CREATE2 deterministic addresses where feasible), then Bitcoin via BIP-352 Silent Payments, then others per MULTICHAIN_SPEC.md. Chain adapters are pluggable behind one interface; the EVM adapter stays the reference.

## ADR-0009 Sponsorship without ERC-4337 for MVP
Decision: gasless sweep uses ERC-2612 permit plus an EIP-712 sweep authorisation consumed by `GhostPaySweepRelayer`. ERC-4337 deferred to scheme `0x47500002`.

## ADR-0010 Invoice schema field shapes and signature coverage
Context: the first implementation (packages/invoice-schema) fixed shapes the specs left open. Decision: the signature covers the full canonical plaintext invoice (including private fields) and is verified after decryption; the AES-GCM tag and AAD bind the ciphertext separately. `amountPolicy`, `feePolicy`, `tax` shapes are those in `packages/invoice-schema/src/schema.ts` and are normative for v1. The meta-address decoder accepts only two distinct 33-byte keys (single-key/identical-key forms rejected as a key-reuse hazard). Address inputs must be lowercase hex (`/^0x[0-9a-f]{40}$/`, `packages/invoice-schema/src/schema.ts`); mixed-case and EIP-55 checksummed forms are **rejected**, so a client must lowercase before building an invoice. *(Corrected 2026-10-21: this ADR previously said "lowercase or strictly EIP-55", which the code never implemented; audit 01 section 5 item 5. Accepting EIP-55 would be a schema change and needs a new decision.)* An invalid signature does not throw in `parseFragment`; it returns `signatureValid:false` and the UI must block "verified" wording.

---

## ADR-0011 Supported chains and tokens policy
Status: Accepted (policy). **Nothing is enabled beyond testnets.**
Context: audit 01 G-24, G-27; MULTICHAIN_SPEC section 2 lists candidate chains but code and docs lacked a rule for when a chain or token may be enabled. `chains.ts` lists nine chains, two enabled (Ethereum Sepolia, Base Sepolia, both testnets, without any deployment). `tokens.ts` lists only Sepolia and Base Sepolia USDC, whose addresses came from search snippets rather than the issuer page (`TODO-VERIFY.md`).
Decision:
1. A chain is enabled only when every item of `docs/operators/chain-enablement-checklist.md` is complete and linked in the pull request. Mainnets additionally require an independent audit of the exact commit, an authenticated manifest (ADR-0015, DEPLOYMENT_MANIFEST.md) and an owner-approved fee recipient.
2. Chain and token tables live in code (`chain-adapters`) and change only by reviewed pull request. They are allowlists: an unknown chain or token fails closed (`CHAIN_DISABLED`, token not on allowlist).
3. A token may be listed only if its address is verified from the issuer's official documentation, it passes the router's balance-delta checks on a real deployment, its blacklist/pause/permit properties are documented, and (for relayed sweeps) it is a USD stablecoin with ERC-2612 `permit`. Fee-on-transfer, rebasing and ERC-777-style tokens are unsupported by design. DAI-style permit is unsupported. USDT has no permit and relies on the direct path or the gas buffer.
4. Tier-1 EVM chain candidates remain those in MULTICHAIN_SPEC (Base, OP, Arbitrum One, Polygon PoS, Ethereum, then BNB/Avalanche/Gnosis); Gnosis is not in the code. Bitcoin (BIP-352) and Solana remain planned (`packages/btc-silent-payments` exists but is not integrated).
Consequences: onboarding a chain is slow on purpose. The tables are tiny today and the app can only pay on testnets, and only once a manifest exists.

## ADR-0012 Quote rules (fiat-priced invoices disabled until feeds are verified)
Status: Accepted. Implementation state: code path exists, feature effectively off.
Context: invoices may price in fiat with a quote (DEVELOPER_SPECIFICATION Module C, Playbook Proposal 1). `quote.ts` reads Chainlink `latestRoundData` with positivity, staleness, round-integrity and decimals checks and fails closed, but `FEEDS` is an empty table because no feed address has been verified against docs.chain.link. The Create page still offers "Fiat price" with a warning (audit 01 G-03, W-06).
Decision:
1. **Fiat-priced (`fiat_quote`) invoices are disabled** on every chain until a feed is added to `FEEDS` after verification (address from the oracle provider's documentation, decimals, heartbeat; `maxAgeSeconds` derived from the heartbeat; tests against the real feed on a fork/testnet). Until then the Pay page refuses them with a plain message, and the Create page should hide or disable the option rather than only warn (audit G-03; the change was being made by the web agent when this was written and has not been verified).
2. A quote is a quote plus an explicit token amount, never "exact fiat settlement". The payer sees source, timestamp, token amount, fee and minimum net. Rounding favours the seller on the seller's side and the payer pays the rounded-up amount (`fiatToTokenAmount`), tested by property.
3. Quote adapters are allowlisted (`chainlink` only today; `uniswap-twap` is specified but not built). The app never silently switches source; a failed or stale read blocks payment.
4. Stale, zero, negative or oversized answers, decimals mismatches and L2 sequencer downtime (design not yet built) all block payment.
5. The relayer does not use an oracle: token price is fixed at 1.0 (USD stablecoins only) and the native price is an operator constant. This is acceptable on testnets and must be replaced before mainnet (audit R-03, G-26).
Consequences: the visible product today is token-priced invoices only.

## ADR-0013 Fee behaviour: bypass by direct payment, immutability trade-off, blacklist risk
Status: Accepted (restates FEE_SCHEDULE principles with the consequences found in audits 02 and 04).
Context: FEE_SCHEDULE makes the checkout fee (25 bps), the sponsor fee and the policy-account flat fee enforceable only where funds pass through GhostPay contracts. Recipient and rate are `immutable`; no admin, pause or rescue exists.
Decision and consequences, stated plainly:
1. **Direct payments bypass the fee.** A payer can send to the one-time address without the router. The fee cannot be enforced on direct transfers, forks of the client, or non-EVM tiers. The UI and docs say so and never promise otherwise. Direct payments also skip the router's metadata checks, so their announcements are unverified payer claims (audit S3-02).
2. **Immutability is a deliberate trade-off.** No admin means no rate change, no pause and no key that can be used to redirect fees; it also means a defect or a bad recipient can only be fixed by deploying a new router and shipping a new manifest and release. Old clients keep using the old router.
3. **Blacklist and ETH-rejection risk (audit D5, contracts M-01).** If a token issuer blacklists the fee recipient, or the recipient cannot receive ETH, every router payment of that asset at or above the dust threshold (400 base units) reverts with no on-chain remedy. Requirements for the recipient are in `docs/operators/deployment-runbook.md` section 2: accepts ETH, hardware wallet or multisig, not the deployer key, clean history. Mitigations are operational (monitoring, rehearsed migration); a pull-vault redesign was suggested by the contracts review and is **not adopted**, because it would make the router hold balances.
4. Dust payments below 400 base units pay no fee by rounding. The gas buffer carries no fee.
5. Compliance and tax consequences of collecting a percentage are the owner's responsibility (ADR-0006, FEE_SCHEDULE section 6); a terms page and sanctions-policy decision are still missing.
6. The fee recipient is never in source; it enters only through the deployment manifest (ADR-0007).

## ADR-0014 Policy-account scheme (`0x47500002`): status
**Implementation inventory correction, 2026-11-09:** the historical "contracts only" description below is superseded by the existing off-by-default testnet client in `apps/web/src/features/policy` and `packages/policy-scheme`. Its create/pay/scan/deploy/withdraw and policy-record restoration pieces do not provide complete payment verification or lost-key recovery. [ADR-0027](ADR-0027-policy-end-to-end-gates.md) records the current code, required end-to-end acceptance gates and the unresolved recovery design. The original experimental/release gate remains in force.

Status: **Experimental, contracts only. Not enabled. Do not market as theft-proof.**
Context: `PolicyAccount` and `PolicyAccountFactory` exist with unit, fuzz and invariant tests, but: the router hard-codes scheme id 1 so nothing announces scheme `0x47500002` (contracts review M-02); `core-crypto`, `invoice-schema` (`schemeId: 1` literal) and `chain-adapters` have no derivation, ABI, scanner, vectors or UI; there is no guardian or recovery path, so a lost key locks funds and a stolen key can contest destination changes forever (design analysis D6, contracts DEVIATIONS); the factory's fee-token dependency can freeze counterfactual accounts (M-03); the destination becomes publicly linked after the first withdrawal (D1).
Decision:
1. The scheme stays out of the app, the relayer and every release until a follow-up ADR covers: announcement path (router change or a second router, public-contract change so CONTRACTS_SPEC first), TypeScript derivation with per-chain vectors, scanner and sweep UI, a recovery or guardian design, interoperability review, and an independent audit.
2. The manifest may carry the optional policy fields (the validator accepts them); the `flatSecurity` capability in `adapter.ts` now reports `available` (not `enforced`) when the manifest carries a policy section and `not_deployed` otherwise; audit A-17 recorded a hard-coded `not_deployed`, which has since changed.
3. Documentation describes it as "contracts only, experimental, recovery open". F-SECURE (flat fee) is specified but nothing in the UI can charge it.
Consequences: policy-account code is liability until the above is done; reviewers may reasonably propose deleting it from release builds.

## ADR-0015 Hosting gating
**Proposal, 2026-11-12:** [ADR-0029](ADR-0029-github-pages-static-beta.md) proposes a GitHub Pages static EVM beta (lean profile, demonstration build by default, testnet manifests only) and maps each gate below to its current state. Until the owner accepts it, this entry governs.

Status: Accepted. **Hosting is intentionally not configured.**
Context: a frontend compromise is total compromise (design analysis D7): a malicious bundle can derive attacker stealth addresses, sign sweeps without wallet confirmation and swap the manifest. At the audited commit the manifest is unauthenticated (S3-01), the in-app release-hash widget is self-attested (S3-04), no release is signed, no key fingerprint is published, and no legal review of the fee model has happened.
Decision: no public instance (Cloudflare Pages, GitHub Pages, IPFS/ENS, Tor, or any domain) and no hosted relayer is operated, advertised or linked from the README until all of these exist and are recorded:
1. Manifests authenticated: compiled into the hashed bundle and read back from the chain before payment is enabled (DEPLOYMENT_MANIFEST.md section 3).
2. Signed releases: signed tag, `SHA256SUMS`, SBOM, release manifest, reproducible build verified on a second machine, signing-key fingerprint published out of band (`docs/operators/release-and-verify.md`).
3. A deployed and smoke-tested testnet deployment with a manifest, recorded with transaction hashes.
4. Owner decisions: fee recipient, licence, terms and privacy notice, sanctions position, legal advice (ADR-0006, FEE_SCHEDULE section 6).
5. A host with header control as primary (Cloudflare Pages `_headers`); GitHub Pages only as a labelled degraded mirror; IPFS/Tor only with their stated limits (`docs/operators/mirror-hosting.md`).
The release workflow therefore stops at a draft GitHub release and contains a disabled publication stub; enabling it requires a new ADR.
Consequences: users cannot "just try it" on a project-run site. This is intended for a pre-audit financial tool.

## ADR-0023 Policy-account recovery (spec 16): design choice and client-side measures
**Design review, 2026-11-09:** [ADR-0027](ADR-0027-policy-end-to-end-gates.md#recovery-design-blockers-requiring-a-revised-adr-0023) identifies a continuous-owner-activity counterexample to the bounded-griefing claim below. Cancellation rate limiting does not solve an indefinitely renewed inactivity timer. This proposal is not an accepted recovery implementation and remains a blocker to enablement.

Status: Proposed. **Design only for the contracts; nothing here enables scheme `0x47500002` (ADR-0014 still governs).**
Context: spec 16 asks for an ADR choosing guardian design A, dead-man design B, or neither. Today a lost owner key locks the account (the owner key is scheme-1-derived from the seller spending and viewing keys, so losing the seller key backup loses it), and a stolen owner key can cancel every withdrawal and every destination change forever (griefing freeze; funds can still only reach the destination). Requirements: no admin (ADR-0006), bounded griefing, guardian privacy, cost, setup burden. The experimental web client (`apps/web/src/features/policy`, off unless `VITE_GHOSTPAY_EXPERIMENTAL_POLICY=1`, testnets only, no pinned deployment) needed a recovery story that works without a contract change.

Evaluation:
| Criterion | A: guardians in `policyHash` | B: dead-man recovery by the destination key | Neither |
| --- | --- | --- | --- |
| Lost owner key | guardians + threshold rotate owner after `2*delay` | destination key rotates owner after `T_rec` without owner activity | funds locked |
| Stolen owner key | guardians can outvote; thief can still cancel | thief cancels recovery (unless rate-limited, see below) | griefing freeze |
| No admin | kept (guardians are user-chosen) | kept | kept |
| Griefing | guardian cancel loops; needs expiry/rate limits | owner-cancel loops; needs a rate limit | owner cancel loops |
| Privacy | guardian set hidden behind a root until used, then linked | no new party; destination is already linked after first withdrawal (D1) | - |
| Meta-address / vectors | **new format** (`guardiansRoot`, `threshold` in the pre-image), new scheme version | unchanged if `T_rec` is an implementation constant; new implementation address only | unchanged |
| Cost and UX | guardian onboarding, ERC-1271 for contract guardians, collusion analysis | none at setup; recovery needs the destination wallet | none |

Decision:
1. Choose **B** as the design for the next PolicyAccount revision, not A: it adds no parties, keeps the meta-address format, and covers the dominant failure (lost seller backup while the destination wallet survives). A is rejected for now (setup burden, collusion and privacy analysis, new scheme version); revisit if users ask for social recovery with data. C (7579 module) stays out (spec 15).
2. B as specified for that revision (CONTRACTS_SPEC section 4 must be edited first, then code, tests and an external audit before any enablement):
   - `T_rec` is a constant of the implementation, at least 90 days (spec floor 30 d); "activity" means an owner-signed action accepted by the account (request, cancel, proposal), tracked as `lastOwnerActionAt`.
   - `proposeRecovery(newOwner, deadline, nonce, destSig)`: EIP-712 `Recover(address newOwner,uint256 deadline,uint256 nonce)` signed by the **current destination** (ECDSA, or ERC-1271 when the destination is a contract); allowed only when `block.timestamp >= lastOwnerActionAt + T_rec`; effective after a further `2*delay`.
   - `cancelRecovery(id, ownerSig)`: EIP-712 `CancelRecovery(bytes32 id)` by the owner; allowed **once per proposal window of `T_rec`** so a thief holding the owner key cannot block recovery forever; the second proposal after a cancel cannot be cancelled again inside `T_rec`.
   - `executeRecovery()`: permissionless after the timer; sets `owner = newOwner`, clears pending withdrawals (they were signed by the old key) and keeps the destination unchanged. Recovery can never change the destination or move funds; only the destination ever receives funds (invariant).
   - State machine: `Idle -> (proposeRecovery, inactivity >= T_rec) -> RecoveryPending -> (cancelRecovery, at most once per T_rec) -> Idle | (executeRecovery after 2*delay) -> Idle(newOwner)`.
   - Fix M-03 in the same revision: pull-based factory fee or fee-token fallback, so a frozen fee token cannot block deployment.
3. Threat model of B: a destination-key thief alone can take ownership after `T_rec` of owner silence plus `2*delay`, but withdrawals already go to that destination, so B adds no theft path beyond "destination compromised"; a thief with both keys wins (as today). An owner-key thief can delay recovery by one cancel per `T_rec` (bounded griefing). Destination-key loss plus owner-key loss leaves funds locked (stated). Collusion is not applicable (no third parties).
4. Test plan for that revision: fuzz `proposeRecovery` timing and signer (only the destination, only after inactivity); fuzz cancel rate limit; invariant "only the destination receives funds" across recovery; invariant "recovery never changes destination"; differential EIP-712 vectors in `packages/policy-scheme`.
5. **Client-side measures adopted now (no contract change)**, in `packages/policy-scheme` and the experimental web feature:
   - Policy record `ghostpay-policy-record` v1 (meta-address, policy pre-image, limits; canonical JSON, strict parser that refuses unknown keys and re-checks root, hash and meta-address; vectors in `packages/policy-scheme/vectors/client-v1.json`). Without it the account cannot be deployed or withdrawn; the UI makes the download prominent.
   - Policy re-discovery: the unblinded `policyHash` is matched locally against candidate destinations, the delay presets and known limits roots (`findPolicyFromCandidates`, bounded to 100 000 tries). Policies with limits still need their record.
   - Owner-key re-derivation: the owner key of every account is re-derived from the seller keys and the announcement, so the seller key backup is the owner key backup; no per-account key is stored.
   - Account guard: the client reads the account's own events, flags every pending withdrawal not signed on this device and every destination proposal, and offers an owner-signed cancel that any wallet can relay. This is the only defence today against a stolen owner key ("delayed, not prevented").
   - Withdraw planning mirrors the two-bucket window (`windowHeadroom`) at the earliest execution time and subtracts pending requests, so requests that would revert are not signed.
Consequences: the scheme remains experimental and unaudited; lost seller keys still lock funds until the B revision ships and is audited; users must store the policy record next to the seller key backup. Number note: ADR-0020..0022 are separate files; this entry takes 0023.

## ADR-0025 Local invoice-to-payment matching and encrypted receipt archive (G-04)
Status: Accepted (web app only).
Context: on-chain data carries no invoice id (audit G-04). COMPLETION_PLAN 2c offered an invoice reference in announcement metadata (links every payment of a seller across invoices for any chain observer) or local matching (private, less exact).
Decision:
1. **No invoice reference on chain.** Announcements, metadata and payment calls are unchanged. Matching runs only in the seller's browser.
2. **Opt-in registration.** "Create invoice" offers an unchecked box to register the invoice. Only the digest, nonce, chain, asset, expected router net amount (computed from the fee policy) and validity window are stored; line items, memo, fiat totals, meta-address and signer key are not. Fiat-quoted invoices cannot be registered (paid amount unknown in advance).
3. **Storage.** Registrations and archived receipts live inside the existing encrypted reconciliation vault (viewing-key HKDF, AES-GCM, per seller and chain scope, CAS writes, stale-session guards). Document version 2 added them and version 3 (current, written by `reconciliationVault.ts`) adds the reorg cutoff time `invalidatedAt`; version 1 and 2 documents upgrade on the next write (`validateDocument`); older clients cannot read newer versions. Bounds: 500 registrations and 500 receipts per scope, enforced on write, decrypt and import.
4. **Matching.** A verified, live, unlinked router-scan observation is a candidate for an open registered invoice with the same chain, asset and exact net amount, whose canonical block timestamp is no earlier than invoice creation minus five minutes. Exact requires a unique pairing in both directions and canonical block time before expiry. Late scans of pre-expiry blocks can still match. Post-expiry blocks and legacy records without block time stay ambiguous for manual review. `blockTimestamp` is optional in version 1 records, preserving old encrypted vaults; wall-clock `recordedAt` never fills the field. Imported or reorg-invalidated observations never take part; an invoice linked to an invalidated observation reopens.
5. **Confirmation.** Nothing is linked automatically. The seller confirms an `exact` proposal; the vault re-runs matching on the current decrypted document inside the CAS loop and refuses anything not still exact. Ambiguous cases can only be resolved by the existing manual annotation. Saturated (read-only) vaults refuse registration, confirmation and archiving; deletion stays available.
6. **Receipts.** Seller-issued receipts can be archived (signature verified on archive), exported as plaintext JSON after a confirmation, and deleted one by one or all at once. A receipt never counts as payment evidence and never feeds matching or links.
7. **Lifecycle.** Removing registrations or receipts never changes observations, links or reorg tombstones. Encrypted backups carry registrations and receipts; import merges by digest or signature, keeps the local entry on a nonce conflict and refuses to exceed the bounds.
Consequences: matching can miss payments made by other clients that compute a different gross, payments of identical amounts stay ambiguous, and old block-time-less records require manual review. The vault size and scope identifier remain visible to anyone with access to browser storage; plaintext receipt exports leak payment details if mishandled.

## ADR-0026 Local reconciliation and receipt archive (implementation record)

[ADR-0026](ADR-0026-local-reconciliation-and-receipt-archive.md) is the implementation-level description of the ADR-0025 entry above (matching, receipts, privacy and lifecycle). It records no new decision.

## ADR-0030 P13 confidential amount modes

Status: Proposed (2026-12-03; ported onto main 2026-12-09), needs the owner's acceptance. [ADR-0030](ADR-0030-p13-confidential-amount-modes.md) keeps exactly three P13 modes (standard, confidential-fhe, shielded-zk), completes CT-1 with its native ZK input proofs without presenting them as a separate mode, records no-go for verifiable FHE and for a distinct hybrid FHE + ZK mode, and binds the mode to the invoice by seller-signed terms with no downgrade or substitution. No contract, circuit or new cryptography; P13 stays dormant.

## ADR-0031 Optional reference indexer service for the public `/v1/logs` API
Status: Accepted as a testnet reference implementation (unaudited, not deployed, no GhostPay-operated instance). Owner decision D8b (2026-12-03) first deferred it beyond beta; the owner overrode D8b in the session of 2026-12-10 and approved merging it as an optional, unwired package. It is still not part of the beta and nothing deploys or enables it.
Context: `packages/scan-source` `createIndexerSource` already consumes `GET /v1/logs` (Feature 5 stage 1), but no server, versioned wire contract, rollback semantics or response bounds existed (research note `docs/research/2026-11-03-claude-handoff/04-private-scanning-indexers.md`, slices SCAN-A/SCAN-B). Spec `docs/specs/ideas/05-private-rpc-padded-queries.md` rejects a GhostPay-*operated* indexer; this ADR does not change that.
Decision:
1. **Optional, separate workspace.** `packages/light-indexer` (Node >= 22.13, ESM, no runtime dependencies). Nothing in `apps/web` or the lean build imports it; the client never depends on it. Operators self-run it against their own RPC.
2. **Wire contract v1** in `docs/specs/indexer-logs-api-v1.md`: closed parameter grammar (`chainId`, `from`, `to`, `pageSize`, `cursor`; unknown parameters rejected), grid-aligned windows, window/record/byte caps, block-boundary pagination with `next`, header-continuity fields, fixed error codes. It is a superset of what the reference client already reads, so the client is unchanged.
3. **Pagination fails closed for the existing client.** Pages hold whole blocks; a cut page's headers stop short, so `createIndexerSource` (which ignores `next`) raises `CONTINUITY`. A result cap can never look like a complete window.
4. **Index only ERC-5564 Announcer events** (address and topic-0 filter) and serve every well-formed one as emitted, including what anyone can post (other schemes, odd key or metadata lengths), so a page matches an RPC read; only undecodable logs are counted as `omitted`.
5. **Hand-rolled rollback-safe storage on `node:sqlite`** rather than Ponder. Store, ingester and page builder are about 580 lines including docs: header chain with parent links, per-block transactional commits, common-ancestor rollback, halt beyond `maxReorgDepth` (default 128). Ponder (MIT, 0.18.4 at the inspected commit) would add PostgreSQL or PGlite, viem >= 2.35 and a large transitive tree, uses a time-window "finalized" boundary (180 s default) that must not become GhostPay's finality label, and still needs a custom HTTP layer to expose `/v1/logs`. The task's threshold ("Ponder only if hand-rolled reorg storage turns out large") was not met. Revisit if multi-chain or mainnet-scale backfill is ever in scope.
6. **Privacy rules.** No viewing/spending key, view tag, derived address or match capability reaches the server; no per-user parameter; no client IP, forwarding header or per-request logging, only aggregate counters (source-guard test). What the operator can still observe (IP, window cadence, timing, fingerprints) is listed in `docs/threat-model/light-indexer-delta.md`. No PIR, MPC or blinded tokens.
7. **Evidence.** Contract tests run the unmodified client against the service over loopback HTTP, and on anvil with the compiled `ERC5564Announcer`, real JSON-RPC and an `evm_snapshot`/`evm_revert` reorg. CI runs the anvil test with `REQUIRE_ANVIL=1` (rest-shard anvil lane).
Consequences: operators can serve the existing client without new client code; integrity stays `unverified` (an operator can withhold announcements inside reported blocks); `node:sqlite` is experimental in Node 22 (warning on start); default `confirmations = 0` because a lag makes the client's newest window fail closed. Deviations from `docs/remote/privacy-specs/network-privacy.md` 4.7 are in `packages/light-indexer/DEVIATIONS.md`. Number note: ADR-0027..0030 are taken (0030 is P13 confidential amounts); this entry takes 0031.

*Amendment 2026-12-24 (client follows `next`):* decision 3, and the "without new client code" consequence, described a client that ignored `next`, so a window with more than one page of announcements failed with `CONTINUITY` on every scan. `createIndexerSource` now follows `next` within the requested window (at most 64 pages, one `maxBytes` budget for all of them, `version`/`chainId`/`announcer` identical and `head` never moving back between pages) and runs the unchanged continuity and second-source checks on the joined window; a gap, a fork between pages or a bad `next` still fails closed. Server behaviour and wire contract are unchanged. A continuation request carries a block number chosen by the server (see the threat-model delta). This does not remove the effect of spam: one block over the server's page cap still answers `BLOCK_EXCEEDS_PAGE_LIMIT`, and a window whose pages together exceed the client's `maxBytes` (default 16 MiB, about two full 8 MiB pages) or 64 pages, or whose announcements span more blocks than `maxCrossChecks` (default 200), also fails closed on every scan. Anyone can cause these by posting across blocks.

## ADR-0032 RAILGUN provider and isolated runtime

Status: Proposed (2026-12-30), needs the owner's acceptance. [ADR-0032](ADR-0032-railgun-provider-and-isolated-runtime.md) keeps `packages/settlement-railgun` as the RAILGUN provider, runs the SDK only in the separate project `tools/railgun-runtime` behind a checked message protocol, keeps the app page policy unchanged, and asks for an ADR-0004 exception for `poseidon-lite` 0.3.0 and `@scure/base` 1.2.6 in that one package (OD-09). RAILGUN stays off by default, local chain only, and out of every lean build.
