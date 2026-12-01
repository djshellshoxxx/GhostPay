# Advanced privacy: research and implementation specifications

Prepared 2026-12-01 against GhostPay `0934ea094cb1db90293b74d2d1e9d9324e09a883`. This is a documentation checkpoint requested by the owner, not evidence that these features work, an activation instruction, or approval for contracts, services, mainnet, pricing or additional chains. Existing baseline protections keep their current defaults. Runtime qualification and the integration lease remain separate.

## Reading order and deliverables

1. This inventory identifies the feature, existing specification, scope and remaining decision.
2. [Composition engineering and developer contract](COMPOSITION.md) defines shared invariants, persistence, consent, recovery, task order and qualification.
3. Each research lane has an engineering specification, developer implementation plan and source/reuse notes:

| Track | Engineering | Developer work | Research notes |
| --- | --- | --- | --- |
| Native shielded payments and external pool adapters | [Requirements](shielded/ENGINEERING.md) | [Implementation](shielded/DEVELOPMENT.md) | [Sources and reuse](shielded/RESEARCH.md) |
| Private scanning and network transports | [Requirements](network/ENGINEERING.md) | [Implementation](network/DEVELOPMENT.md) | [Sources and reuse](network/RESEARCH.md) |
| Confidential amounts and payer/gas methods | [Requirements](confidential/ENGINEERING.md) | [Implementation](confidential/DEVELOPMENT.md) | [Sources and reuse](confidential/RESEARCH.md) |
| Metadata, identity separation, sweep hygiene, evidence and offline keys | [Engineering and implementation slices](SUPPORTING_PRIVACY.md) | Same document, individually gated slices | [Additional primary sources](RESEARCH_NOTES.md) |

The lane specifications distinguish facts read in current source, proposed interfaces, measured evidence and unresolved research. A listed test is an acceptance requirement unless explicitly recorded as executed in [VALIDATION.md](VALIDATION.md). Documentation review is not a cryptographic audit.

## Scope and identifier reconciliation

The original catalog's **P14 means shielded payments**; conversational P14 means RPC provider disclosure, already retained in core. **F14 means multi-chain routing** and remains deferred. Architecture **5k aliases canonical spec 18/requirement 3q**, not another future feature. P07 device synchronization remains excluded; manual encrypted backup, recovery and local cross-tab integrity remain core.

The [November 25 directive](../../ai/STOP_WORK_20261125.md) and [AGENTS.md](../../../AGENTS.md) govern. F01/F09/F13 remain permanently archived; F02/F04/F08/F11/F12/F14 and P07 remain stopped/deferred. This work researches independently useful privacy providers without reviving those products. Cross-chain privacy P16 is recorded as outside current chain scope. No new hosted privacy-service program, subscription system, product payout workflow or fee schedule is scheduled by this document.

## Existing-spec audit

The repository already has three generations of requirements: October imported [privacy specifications](../../remote/privacy-specs/README.md) and [ideas](../ideas/README.md); November [architecture 5a–5l](../../future/privacy-architecture/README.md) and [privacy-first proposals](../../future/privacy-first/README.md); and the [40-module catalog](../../future/modules/README.md) with [common contracts](../../future/modules/COMMON.md). Preserve their requirements and original source references. This addendum updates implementation/research evidence; it cannot silently change an accepted recovery format or owner decision.

Many module specs live on original `future/*` branches rather than in main. A missing local file is not a missing specification. The catalog is historical: its `status: specification-only` fields and old “until #667 merges” language are not current implementation status. Before recovering branch work, compare its immutable head and unique diff to then-current main, excluding stopped products and unrelated changes.

| Existing family | Accuracy/completeness issue | Treatment here |
| --- | --- | --- |
| Imported profiles/chaining/hygiene/hops/amount/network/pool documents | Headers often still say “not built”; main contains PoC packages. Old paths include proposed packages that were renamed. | Map actual packages; retain requirement IDs and negative privacy claims; do not rebuild based on headers. |
| Stage 1 private scanning | Some browser indexer/transport integration already exists. | Preserve `scanPrivacy.ts`; advanced retrieval is a separate delta, not a replacement of current RPC disclosure. |
| Proofs/receipts | Proposal-grade DLEQ receipts and current redacted checksum receipts are distinct. | Reuse `ux-receipts` honestly; gate new cryptographic proof methods independently. |
| Backup proposals | Address-book exports, independent seller key recovery and future pool notes are different recovery sets. | Spec 18 remains canonical; every fund-bearing feature adds its own recovery inventory and fresh-device drill. |
| FHE and external privacy integrations | Provider versions, availability, APIs and trust models have changed. | Pin actual source and licenses; no migration by product-name similarity. |
| Catalog and future branch specs | Detailed contracts already exist, but reference a November source baseline and proposed exports. | Recover exact specs, add source reconciliation and executable task/test detail; preserve off/default gates. |

## Feature coverage and readiness

“Specified” means a reviewable design exists. “Task-ready” applies only to bounded work whose inputs and test oracle are known; it is not permission to activate the whole feature. “Gated” means an unresolved protocol, operator, audit, performance or owner choice prevents safe end-to-end implementation/qualification. None of the future mechanisms below is marked production-qualified by this research.

| Catalog / feature | Current starting point | Engineering/developer coverage | Remaining gate |
| --- | --- | --- | --- |
| P01 Tor/onion publication, P18 release/egress evidence | Browser notices, release and portable-hosting tooling; existing architecture 5a/5g/5l | Network track; supporting S07 | Artifact/origin policy, independent authenticity and real Tor browser qualification; no hosting change here |
| P02 RPC policy, P03 discovery; F15 private RPC | Existing browser stage 1 plus `scan-source`, PIR and transport PoCs | Network track | Advanced backend correctness/completeness, operator independence, browser budgets |
| P04 encrypted invoices; F03 links/QR | Existing formats and implementation branch/module documents | Supporting S01; existing F03 spec remains authoritative | Preserve exact formats and secret-bearing-link warnings; coordinate existing QR/invoice owners |
| P05 encrypted state, F06 backups; 5k/spec 18 | Vault exports and independent key recovery work | Composition C04; supporting S04 | Exact-head recovery qualification; no second backup format invented here |
| P06 roles; F16 per-client identity separation | Existing `core-crypto`, secret handles, metadata derivation | Supporting S02/S04/S06 | Derivation/address-range recovery, signer trust UX, scoped role enforcement |
| P08 linkability, F17 funds; hygiene | Existing pure helpers and testnet ledgers | Supporting S03 | Coverage-aware findings, exact-plan consent, funding/consolidation leakage |
| P09 gas sponsorship; P10 private submission | Existing payer/sponsor and transport cores | Confidential track; network transport | Approved exact protocol/version, disclosure, safe signatures, optional availability |
| P11 timing/metadata; T01 stagger/T02 intermediaries (mechanisms only) | `metadata-hardening`, `amount-blur`, `hops` PoCs | Supporting S01/S03; composition | No demonstrated unlinkability; economics/expiry/recovery; product programs remain unscheduled |
| P12 proofs; F05 selective-disclosure evidence | `ux-receipts` checksum/redaction and richer branch proposal | Supporting S05 | Registered statement and verifier expectations; independently reviewed crypto for DLEQ/ZK |
| P13 confidential amounts / 5j | Dormant P13 implementation and CT adapter/contracts PoCs | Confidential track | Provider/version/ACL/decryption/recovery/audit gates |
| P14 shielded payments / 5i | Native pool packages and active browser/recovery donor work | Shielded track first priority | Recover donors, reconcile notes/change, reviewed artifacts/circuits/contracts, browser recovery |
| P15 private withdrawals | Native/external pool exit interfaces | Shielded track | Note ownership, operator refusal, reorgs, gas/funding and exit-set leakage |
| P16 shielded cross-chain | Historical research branch | Exclusion recorded only | No expansion beyond approved EVM chain scope; explicit future owner decision required |
| P17 private fee outputs | Historical detailed branch spec; existing fee math | Supporting S08; shielded capability gate | Qualified protocol output + accepted fee authority; no prices or recipients chosen |
| P19 optional fee gateway / FEE01 policy | Historical proposals | Integration boundary recorded in supporting S08 | No new hosted program or pricing implementation authorized by this research |
| Bitcoin silent payments/Payjoin | Existing test-only packages and imported specs | Supporting S09; network research boundary | Outside current EVM app scope; no app activation or native dependency introduced |
| Privacy modes/chaining; F18 | `privacy-profiles`, `privacy-pipeline` pure planner/executor PoCs | Composition C01–C09 | Capability evidence, recovery/consent repairs, one reviewed driver at a time |

## Efficient integration sequence

Use the shared contract in COMMON.md, adapt existing equivalent interfaces, and keep one primary runtime feature at a time. Research and independent review can run in parallel. Do not build another general privacy framework or copy algorithms from papers into production.

1. Finish and qualify current payment/recovery repairs on their existing branches. Preserve exact-head CI and integration ownership requirements.
2. For shielded payments, recover compatible unique browser-prover/note-recovery work before coding. Close the note/change/unknown-submission recovery gap in isolated tests; qualify artifact identity and real browser resource use before any new deposit flow.
3. Establish composition/consent/persistence contract tests. A richer planner must not become a route around existing fail-closed network policy or signing review.
4. Add a single selected shielded driver behind a dormant capability gate. Qualification includes fresh-device exits with the publisher and optional operator unavailable. No new contract is deployed by this plan.
5. Qualify private retrieval/transport independently and then compose it with that driver. A transport benefit does not establish transaction unlinkability, and chain integrity does not establish query privacy.
6. Evaluate confidential amounts after selecting a maintained provider/version and recovery/access-control model. Keep its holding type incompatible with unsupported pool/hop/sponsor routes.
7. Add local metadata, evidence and scoped-key improvements in bounded slices; reuse existing validators and recovery formats. Private fee outputs remain gated on both settlement and approved fee policy.

Every runtime milestone must record source tree, reviewed diff, worker ownership, requirements satisfied, exact commands/results, residual findings, external assumptions, rollback/recovery drill and next action. Push meaningful checkpoints; integrate only under legitimate coordination and required checks. The [decision register](COMPOSITION.md#decision-register) keeps unresolved questions, including stale-backup allocation and payer authority, from becoming hidden defaults.
