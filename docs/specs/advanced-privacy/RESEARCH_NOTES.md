# Research notebook and recovered specification leads

Research date: 2026-12-01. GhostPay integration baseline checked with `git ls-remote origin refs/heads/main`: `0934ea094cb1db90293b74d2d1e9d9324e09a883`. This is a bounded primary-source/source-code review, not an exhaustive survey or live service/security qualification. No copied upstream runtime code, installed dependency, deployed contract or third-party network test is part of this checkpoint.

## Method and source hierarchy

Read the owner directive before catalogs. Compare requirements to actual owning code, current manifests and existing unmerged work. Prefer standards authors, original papers, official project documentation and immutable GitHub source over summaries. Resolve upstream branch names to full commit SHAs; inspect actual license files as well as per-package manifests. Record what was not read or executed. Context7 is already installed and working; no installation was needed. It was used to navigate Noble/snarkjs library documentation; pinned upstream source remains the reuse authority.

The three lane notebooks contain detailed source/reuse evidence for [shielded protocols](shielded/RESEARCH.md), [network/private retrieval](network/RESEARCH.md), and [confidential amounts/sponsorship](confidential/RESEARCH.md). They include maintenance/version drift, audit-scope limits and failed or unavailable source lookups. No star count, GitHub badge, passing old test or “audited” package description establishes GhostPay security.

## Existing work recovered as specifications

Main's [module catalog](../../future/modules/modules.json) intentionally links many documents on separate `future/*` branches. These are preserved source inputs, not absent features to reinvent. The following exact remote branch tips were freshly checked with `git ls-remote` on the research date and inspected through `git show`; the documents' internal baseline is older than their branch tips. No donor ref was modified or merged.

| Module | Exact specification tip | Existing design worth preserving | Remaining developer delta |
| --- | --- | --- | --- |
| P06 roles | [`db5b5cdaf08a08fc11ee3e772f96410ff1da6738`](https://github.com/djshellshoxxx/GhostPay/blob/db5b5cdaf08a08fc11ee3e772f96410ff1da6738/docs/future/modules/P06-key-role-separation/SPEC.md) | Scoped nonserializable handles, role allowlists, epochs, distinct service/spend authority | Map actual session/secret APIs, add runtime authority tests and recovery-index contract; [S02/S04/S06](SUPPORTING_PRIVACY.md) |
| P08 linkability | [`80bc065fa666b31445ad6a1078e0d751dcfe4259`](https://github.com/djshellshoxxx/GhostPay/blob/80bc065fa666b31445ad6a1078e0d751dcfe4259/docs/future/modules/P08-linkability-analysis/SPEC.md) | Bounded evidence, unknown coverage, acknowledgement tied to exact plan/evidence/rules, zero egress | Integrate existing hygiene rules in one consumer; measure false positives; [S03](SUPPORTING_PRIVACY.md#s03--sweep-hygiene-local-linkability-analysis-and-weak-heuristics) |
| P11 metadata/timing | [`7af8c93edbaa98677c5c3f18ed3b8c997bb37b13`](https://github.com/djshellshoxxx/GhostPay/blob/7af8c93edbaa98677c5c3f18ed3b8c997bb37b13/docs/future/modules/P11-metadata-timing-policy/SPEC.md) | Required-field protection, re-signing boundary, bounded horizon, no price authority | Current-format field classification and per-helper negative tests; [S01](SUPPORTING_PRIVACY.md#s01--metadata-minimization-and-bounded-amounttiming-policy) |
| P12 proofs | [`6131e3c28e05438d8c796af74665cf74f51b7453`](https://github.com/djshellshoxxx/GhostPay/blob/6131e3c28e05438d8c796af74665cf74f51b7453/docs/future/modules/P12-selective-disclosure-proofs/SPEC.md) | Registered semantics, verifier-owned expected context and replay policy; preference for simpler authenticated evidence | Keep current checksum receipts honest; select/review any new proof construction independently; [S05](SUPPORTING_PRIVACY.md#s05--selective-disclosure-evidence-and-future-proofs) |
| P17 fee outputs | [`18fc7f914b57d3c659df4950f0b9fd57520917ee`](https://github.com/djshellshoxxx/GhostPay/blob/18fc7f914b57d3c659df4950f0b9fd57520917ee/docs/future/modules/P17-private-fee-outputs/SPEC.md) | Quote/operation/output binding, exact conservation, distinct publisher keys, unsupported mode | Select a qualified private-output protocol; native public relayerFee is insufficient; [S08](SUPPORTING_PRIVACY.md#s08--private-fee-outputs-and-optional-service-boundary) |
| P18 egress/artifacts | [`70862d040066167bc3ba2d311913b92a6b327fc5`](https://github.com/djshellshoxxx/GhostPay/blob/70862d040066167bc3ba2d311913b92a6b327fc5/docs/future/modules/P18-telemetry-release-integrity/SPEC.md) | Separate reproducibility/authenticity, existing-tool adapters and no mandatory server | Exact future build/trace evidence and source/artifact binding; [S07](SUPPORTING_PRIVACY.md#s07--static-artifact-egress-and-local-diagnostics-evidence) |

Other lane notebooks pin P01/P02/P03/P09/P10/P14/P15 and the existing P13 implementation. This is not a claim that every historical module branch or all 40 specs received a line-by-line audit. Archived products, P07 synchronization, cross-chain P16 and new hosted programs are excluded from development scope. Additional architecture 5a–5l and future-only product proposals remain cross-references; they must not delay canonical spec 18 recovery or current core fixes.

## Additional reusable GitHub implementations

### Noble Curves: existing dependency, preserve reviewed primitives

Repository head inspected: [`paulmillr/noble-curves@e7316eb26d4d052bd6786cd954c1ed33b8484ec0`](https://github.com/paulmillr/noble-curves/tree/e7316eb26d4d052bd6786cd954c1ed33b8484ec0), commit date 2026-09-08. Its [manifest](https://github.com/paulmillr/noble-curves/blob/e7316eb26d4d052bd6786cd954c1ed33b8484ec0/package.json) reports 2.4.0, matching GhostPay core-crypto's declared version; package tarball/lock integrity is a separate pin. The actual [MIT license](https://github.com/paulmillr/noble-curves/blob/e7316eb26d4d052bd6786cd954c1ed33b8484ec0/LICENSE) was read. Source locations include `src/secp256k1.ts` and `src/abstract/weierstrass.ts`; use existing GhostPay wrappers and exact vectors rather than reimplementing point operations.

The inspected audit directory contains Trail of Bits 2023 and Cure53 2024 reports. Their presence is historical evidence, not a new audit of this head or GhostPay. Context7's Noble documentation and pinned README describe immutable bigints/strings and nondeterministic JS memory behavior: zeroization is best effort. No complete memory-erasure or compromised-origin protection claim is appropriate. No upgrade or new primitive adoption was performed.

### ScopeLift stealth-address SDK: differential/interoperability source

Inspected [`ScopeLift/stealth-address-sdk@88bcc27c3b6163080ee18f330dfd6336dc8bd2e2`](https://github.com/ScopeLift/stealth-address-sdk/tree/88bcc27c3b6163080ee18f330dfd6336dc8bd2e2), commit date 2026-04-30, release merge for 1.0.0-beta.5. The actual [MIT license](https://github.com/ScopeLift/stealth-address-sdk/blob/88bcc27c3b6163080ee18f330dfd6336dc8bd2e2/LICENSE) was read. GhostPay core-crypto already declares that version as a dev dependency. Inspected source inventories include `src/lib/actions/{getAnnouncements,getAnnouncementsForUser,scanAnnouncementsForUserUsingSubgraph,watchAnnouncementsForUser}` and `src/lib/helpers/logs.ts`.

Useful role: independent encoding/discovery oracle and explicit historic-to-live scan boundary comparison. This review inspected inventories and version/license metadata, not every action implementation or an audit. Do not assume watcher cancellation cancels in-flight work, that a subgraph supplies completeness, or that its hidden requests honor GhostPay transport. Browser network/cancellation/reorg behavior needs exact-release source review and differential tests. No replacement SDK is added.

### Rust Payjoin: research outside the current EVM app

GitHub search located [`payjoin/rust-payjoin@56911c114049df5996e9b1bf0271587237fe8e08`](https://github.com/payjoin/rust-payjoin/tree/56911c114049df5996e9b1bf0271587237fe8e08), commit date 2026-11-30 (“Fix gateway authorities without a valid host”). Inspected root/package manifests, README and source inventories `payjoin/src/core/{send,receive,psbt,persist.rs,hpke.rs,ohttp.rs}` plus FFI layout. `payjoin/Cargo.toml` reports 1.3.0, Rust 1.85 and explicit wasm32 dependency handling. This is not proof that GhostPay's optional JavaScript/FFI peer `payjoin@0.25.0` is interchangeable or deployable on Pages.

**License discrepancy:** root README says MIT, while the inspected [core manifest](https://github.com/payjoin/rust-payjoin/blob/56911c114049df5996e9b1bf0271587237fe8e08/payjoin/Cargo.toml) declares **MITNFA**; the FFI subtree separately contains MIT/Apache license files. The root LICENSE lookup did not return a root license. Treat the precise selected subtree/artifact and transitive licenses as unresolved; do not simplify the core license to MIT or copy code until resolved. README also warns that the crate lacks independent Rust/Bitcoin security review. Recent commits and protocol coverage do not override that limitation.

Useful research: bounded sender/receiver state machines, strict PSBT policies, session persistence, OHTTP integration and local regtest/fuzz structure. Prefer evaluating an existing browser-capable binding under its actual license over porting protocol cryptography manually. No upstream tests/build/FFI/WASM experiment ran in this checkpoint.

## Primary-source interpretation notes

| Source read | Narrow conclusion used | What remains unproven |
| --- | --- | --- |
| [ERC-5564](https://eips.ethereum.org/EIPS/eip-5564), [ERC-6538](https://eips.ethereum.org/EIPS/eip-6538) | Established stealth roles/announcements and public registry bindings | End-to-end anonymity, recovery completeness, private gas funding or compatibility of a new scheme |
| [EIP-712](https://eips.ethereum.org/EIPS/eip-712) | Typed hashing/domain separation; application replay protection is separate | A signature alone authorizes arbitrary retries or proves payment |
| [RFC 9497](https://www.rfc-editor.org/rfc/rfc9497.html) | Defined DLEQ machinery in specified OPRF contexts | An audited secp256k1 GhostPay receipt protocol; no suite/transcript was selected here |
| [BIP 352](https://bips.dev/352/), [BIP 77](https://bips.dev/77/), [BIP 78](https://bips.dev/78/) | Normative Bitcoin scanning/collaboration references and retrieved status | Browser package compatibility, complete light scanning or app chain authorization |
| [W3C Referrer Policy](https://www.w3.org/TR/referrer-policy/), [SRI editor draft](https://w3c.github.io/webappsec-subresource-integrity/) | Particular request/resource-integrity controls | IP/Origin secrecy, malicious top-level-page safety or current engine enforcement without tests |

Research conclusions are deliberately smaller than marketing claims. The next experiment/decision is recorded in each lane and [D01–D12](COMPOSITION.md#decision-register). Update notes when a primary source changes; never mutate an old source pin to imply it was reviewed at a newer release.
