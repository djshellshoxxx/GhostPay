# Private retrieval and network privacy: research and source notes

Researched 2026-12-01 against GhostPay `0934ea094cb1db90293b74d2d1e9d9324e09a883`. This ledger distinguishes inspected source, upstream claims and proposed GhostPay work. No upstream code was copied, installed, compiled, benchmarked or audited in this lane. The engineering/developer documents are [ENGINEERING.md](ENGINEERING.md) and [DEVELOPMENT.md](DEVELOPMENT.md).

## 1. Findings that change the implementation plan

1. **Stage 1 is already wired.** `apps/web/src/lib/scanPrivacy.ts` imports the browser transport entry and `createIndexerSource`, not the general advanced `createScanSource` factory. It preserves reorg/receipt/reconciliation behavior by decorating the scanner's existing RPC client. Earlier imported “not wired” guidance needs this qualification. PIR, a real light client, OHTTP and general quorum composition remain distinct future integrations.
2. **Privacy, inclusion and completeness are separate.** Current `scan-source/src/evidence.ts` explicitly keeps interval completeness unverified for all modes. PIR's manifest hashes protect consistency with a publisher's database, not the completeness of extraction from the chain. Current `LightSource` checks header identities, not per-log receipt evidence. Do not treat an available upstream `eth_getLogs` method as proof of any stronger contract.
3. **There are now reusable OHTTP implementations to evaluate.** The inspected HPKE JS repository contains a separate `@hpke/ohttp` package and standards-vector tests. It is a better candidate for an adapter spike than assuming GhostPay's recalled framing plus fake HPKE is qualified. The package's version and source need an exact dependency selection; no automatic adoption is recommended.
4. **Computational PIR changes the trust/cost tradeoff.** SimplePIR/DoublePIR are single-server constructions under a computational assumption, unlike the present two-server XOR scheme. Their native reference implementations and offline hints are substantial porting and epoch-refresh concerns. A performant native research benchmark is not a mobile-browser benchmark. [Paper](https://eprint.iacr.org/2022/949)
5. **A permissive license is not a security recommendation.** SealPIR labels itself research software; its native SEAL dependency needs a fresh version/security review. Upstream Microsoft SEAL currently flags a critical update floor at 4.4.0. Do not reproduce old README setup commands as a current safe dependency set. [SealPIR source](https://github.com/microsoft/SealPIR/tree/cf55f10be7bffba4e78d5ba32764284ac828d6cd), [SEAL notice](https://github.com/microsoft/SEAL/blob/61cc4c779e4fac2ef13f8d3daab716298d345e2e/README.md)

## 2. Primary standards and research

| Source | What was checked | Consequence for GhostPay |
| --- | --- | --- |
| [RFC 9458](https://www.rfc-editor.org/rfc/rfc9458.html), especially sections 3, 4, 6, 7 and Appendix A | Published OHTTP framing, authenticated key configuration, request/response context, actor and correlation model, example vector | Use a standards implementation and independent vectors; assess key distribution and relay/gateway separation; no private-network claim from encryption alone |
| [RFC 9292](https://www.rfc-editor.org/rfc/rfc9292.html) | Binary HTTP has its own valid framing, padding, truncation and invalid-message rules | A JSON HTTP wrapper is not an OHTTP interoperability test; parser limits and malformed vectors are separate tasks |
| [RFC 9180](https://www.rfc-editor.org/rfc/rfc9180.html) | HPKE defines KEM/KDF/AEAD construction and context APIs | Use reviewed library suites and primitive vectors; no custom crypto or unreviewed negotiation |
| [Tor SOCKS extensions](https://spec.torproject.org/socks-extensions.html) | TCP proxy boundary and remote DNS concern | Node/local proxy tests can check remote DNS handling; page JavaScript cannot supply a browser SOCKS dialer |
| [WHATWG Fetch](https://fetch.spec.whatwg.org/#request-class) | Browser request API and CORS/network model | App network control must stay within browser APIs and explicit endpoint policy; CORS/mixed-content behavior needs real engines |
| [Tor Browser security levels](https://support.torproject.org/tor-browser/features/security-levels/) | Script restrictions vary by selected level | Explicitly document the JavaScript prerequisite and unavailable behavior; no automatic security-level weakening |
| [Henzinger et al., USENIX Security 2023](https://www.usenix.org/conference/usenixsecurity23/presentation/henzinger), [ePrint 2022/949](https://eprint.iacr.org/2022/949) | Single-server SimplePIR/DoublePIR, preprocessing/hint tradeoffs and reference implementation | Research alternative if real independent replicas cannot be justified; requires separate parameters, port and benchmark review |
| [Nym official documentation](https://nym.com/docs) | Current docs advertise mix-fetch and related transport SDK surfaces | Versioned browser SDK, exit/linkability and resource evaluation remains needed; no source pin or package approved here |
| [i2pd configuration](https://docs.i2pd.website/en/latest/user-guide/configuration/), [tunnels](https://docs.i2pd.website/en/latest/user-guide/tunnels/) | HTTP proxy/outproxy and local operator configuration | Ambient/proxy boundary differs from native page capability; no new GhostPay operator program implied |

These notes paraphrase relevant constraints rather than reproducing standards or source code. RFC 9180 is an Informational CFRG/IRTF document; RFCs 9458 and 9292 are Standards Track. No claim here treats standards status as an audit of an implementation.

## 3. GitHub search method and immutable candidate ledger

Used GitHub repository search for OHTTP TypeScript implementations, then inspected commit metadata, directory inventories, manifests, source excerpts and actual license files through the GitHub connector. Also inspected the primary research authors' PIR repository and Microsoft/a16z upstreams. Branch names were resolved to full SHAs before the artifact links below were recorded. Failed `cloudflare/ohttp` and `simplepir/master` lookups were not treated as evidence that code exists; the selected SimplePIR default branch is `main`.

### A. HPKE JS OHTTP: preferred evaluation candidate, no adoption yet

- Repository/commit: [`dajiaji/hpke-js@0e2379c5902c8b4015e096b4c7f693fba6cc073a`](https://github.com/dajiaji/hpke-js/tree/0e2379c5902c8b4015e096b4c7f693fba6cc073a). Latest inspected commit timestamp 2026-11-28; it updates a sample's build dependency, not an audit result.
- Inspected: [`packages/ohttp/README.md`](https://github.com/dajiaji/hpke-js/blob/0e2379c5902c8b4015e096b4c7f693fba6cc073a/packages/ohttp/README.md), [`deno.jsonc`](https://github.com/dajiaji/hpke-js/blob/0e2379c5902c8b4015e096b4c7f693fba6cc073a/packages/ohttp/deno.jsonc), [`src/client.ts`](https://github.com/dajiaji/hpke-js/blob/0e2379c5902c8b4015e096b4c7f693fba6cc073a/packages/ohttp/src/client.ts), source/test directory listings including `standard.ts`, `keyConfig.ts`, `responseKeys.ts`, `vectors.test.ts`, `keyConfig.test.ts`, `http.integration.ts`, `streams.test.ts`.
- Package metadata at this source: `@hpke/ohttp` version `0.2.0`; explicit primitives and encoding; separate Node entry. Source selects a mutually supported key/suite and copies public-key bytes into its client closure. Tests and README examples exist; this lane did not run or exhaustively inspect them.
- Actual license: [package MIT license](https://github.com/dajiaji/hpke-js/blob/0e2379c5902c8b4015e096b4c7f693fba6cc073a/packages/ohttp/LICENSE), copyright 2023 Ajitomi Daisuke; retain notice for reuse. Root is MIT too. This does not clear all transitive artifacts.
- Compatibility inference: TypeScript/ESM and a browser API are promising for an adapter. Actual target-engine suite support, bundled package provenance, CSP behavior and peak memory remain unmeasured. Do not use upstream CDN examples in GhostPay.
- Security/maintenance limits: active source and test presence are evidence of activity, not independent audit or vulnerability absence. OHTTP subpackage is relatively new at this pin; review its implementation and upstream issues/advisories before selection. Use standard encoding only initially.

### B. `ohttp-ts`: independent interoperability candidate

- Repository/commit: [`thibmeu/ohttp-ts@ba4079b51e0ab57b8f48938cbd8081b37f80c864`](https://github.com/thibmeu/ohttp-ts/tree/ba4079b51e0ab57b8f48938cbd8081b37f80c864). Inspected commit timestamp 2026-11-29; message describes gateway example hardening and RFC request-vector decoding.
- Inspected [`package.json`](https://github.com/thibmeu/ohttp-ts/blob/ba4079b51e0ab57b8f48938cbd8081b37f80c864/package.json), [`src/client.ts`](https://github.com/thibmeu/ohttp-ts/blob/ba4079b51e0ab57b8f48938cbd8081b37f80c864/src/client.ts), source directory inventory and actual [MIT license](https://github.com/thibmeu/ohttp-ts/blob/ba4079b51e0ab57b8f48938cbd8081b37f80c864/LICENSE).
- Metadata: `ohttp-ts` `0.7.2`, ESM, `bhttp-ts` `0.7.2`, `quicvarint` `0.2.2`, peer `hpke ^1`. The source has bounded message options and outer request defaults for omitted credentials/referrer and manual redirects. These details still require adverse integration tests.
- Use as a separately maintained comparison implementation, not proof by shared round-trip success. Review all peer/transitive versions and response authentication. Its streaming-draft support is outside the first GhostPay adapter. No audit report or executed upstream CI evidence was obtained here.

### C. SimplePIR and DoublePIR: reference algorithms, not browser dependencies

- Repository/commit: [`ahenzinger/simplepir@e9020b03bf2872c75b8954e749e32408b5db87ed`](https://github.com/ahenzinger/simplepir/tree/e9020b03bf2872c75b8954e749e32408b5db87ed), inspected default head dated 2023-01-13. This stale source timestamp makes maintenance review material.
- Inspected [`README.md`](https://github.com/ahenzinger/simplepir/blob/e9020b03bf2872c75b8954e749e32408b5db87ed/README.md), [`pir/simple_pir.go`](https://github.com/ahenzinger/simplepir/blob/e9020b03bf2872c75b8954e749e32408b5db87ed/pir/simple_pir.go), directory listing and [MIT license](https://github.com/ahenzinger/simplepir/blob/e9020b03bf2872c75b8954e749e32408b5db87ed/LICENSE), copyright 2022 Alexandra Henzinger.
- Source is Go with cgo/C routines and native compilation flags, not a drop-in WebAssembly/TypeScript package. Parameter selection, setup hint, query and recovery logic are present. The README labels the code a research prototype.
- The paper reports substantial hint/per-query tradeoffs on native server hardware; neither those results nor this inspection establishes a viable mobile build. A browser port must preserve parameters/semantics and prove malformed-input limits, fresh randomness, epoch/hint authenticity and bounded memory. Do not hand-port lattice crypto as an ordinary feature task.
- Reuse posture: study protocol and test structure under licensing review; no copied runtime code, no selected version, no security audit claim. Single-server computational assumptions do not fix dishonest database omissions.

### D. SealPIR: comparison reference with a dependency warning

- Repository/commit: [`microsoft/SealPIR@cf55f10be7bffba4e78d5ba32764284ac828d6cd`](https://github.com/microsoft/SealPIR/tree/cf55f10be7bffba4e78d5ba32764284ac828d6cd), inspected head dated 2024-11-19.
- Inspected root CMake, [`src/CMakeLists.txt`](https://github.com/microsoft/SealPIR/blob/cf55f10be7bffba4e78d5ba32764284ac828d6cd/src/CMakeLists.txt), source file inventory (`pir_client.cpp`, `pir_server.cpp`, `pir.cpp`, `main.cpp`) and actual [MIT license](https://github.com/microsoft/SealPIR/blob/cf55f10be7bffba4e78d5ba32764284ac828d6cd/LICENSE). Native C++17 project; source calls `find_package(SEAL 4.0 REQUIRED)`. The project README describes research use and old dependency setup.
- Upstream SEAL security notice was read separately at [`61cc4c779e4fac2ef13f8d3daab716298d345e2e`](https://github.com/microsoft/SEAL/blob/61cc4c779e4fac2ef13f8d3daab716298d345e2e/README.md), head dated 2026-11-25. It calls 4.4 a critical security update; do not infer that a successful old minimum-version build is acceptable. Exact affected-advisory mapping and a compatible patched build were not performed.
- Reuse posture: architectural/benchmark reference only. No current browser packaging, pinned compatible SEAL tree, transitive review, audit or device qualification was established. A future evaluation must verify memory-safe hostile ciphertext handling and current upstream security guidance before any integration.

### E. Helios: real browser bindings, proof semantics still require source tracing

- Repository/commit: [`a16z/helios@77a88ee29cae45c9fdc7d9c776b58cb2fd78f8b5`](https://github.com/a16z/helios/tree/77a88ee29cae45c9fdc7d9c776b58cb2fd78f8b5), inspected head dated 2026-11-25 with version-bump message `0.12.1`.
- Inspected [`README.md`](https://github.com/a16z/helios/blob/77a88ee29cae45c9fdc7d9c776b58cb2fd78f8b5/README.md), [`helios-ts/README.md`](https://github.com/a16z/helios/blob/77a88ee29cae45c9fdc7d9c776b58cb2fd78f8b5/helios-ts/README.md), [`rpc.md`](https://github.com/a16z/helios/blob/77a88ee29cae45c9fdc7d9c776b58cb2fd78f8b5/rpc.md), root inventory and actual [MIT license](https://github.com/a16z/helios/blob/77a88ee29cae45c9fdc7d9c776b58cb2fd78f8b5/LICENSE).
- Upstream documents TypeScript/WASM provider bindings, explicit shutdown, consensus/execution endpoints and a weak-subjectivity checkpoint root of trust. `rpc.md` lists receipt/log methods; it does not establish the exact omission/inclusion semantics required by GhostPay. Current GhostPay only has an injected header-checking interface.
- Reuse posture: evaluate exact Sepolia support, configuration defaults and proof paths; never adopt upstream mainnet examples or automatic external checkpoint fallbacks. Browser binding existence is now verified as source documentation, replacing the older “whether a binding exists is unknown” research question. GhostPay engine compatibility and accepted proof semantics remain unknown. No external audit report was inspected.

## 4. Existing module specifications recovered for reference

These local remote-tracking Git objects were read for contracts/status/headings; this is not a new live ref freshness claim or an approval to integrate them:

| Module | Immutable spec | Detail to retain |
| --- | --- | --- |
| P01 | [Tor-compatible hosting](https://github.com/djshellshoxxx/GhostPay/blob/25017e720df43d371f956830ba7fd6cb5f81590f/docs/future/modules/P01-tor-onion-hosting/SPEC.md) | Browser entry isolation, independently packaged static artifact, no deployment authority |
| P02 | [RPC policy](https://github.com/djshellshoxxx/GhostPay/blob/a453777b5b66933571294da3d9aa7be6843070a4/docs/future/modules/P02-rpc-policy/SPEC.md) | Purpose/destination consent before chain checks, imported policy preview, no unconsented fallback |
| P03 | [Local discovery/private retrieval](https://github.com/djshellshoxxx/GhostPay/blob/ccfd4c225505ca9ed2ef1ecc6fa5d962a8f1f464/docs/future/modules/P03-local-stealth-scanning/SPEC.md) | Local keys/matching, coverage and recovery independent of a service |
| P10 | [Private submission](https://github.com/djshellshoxxx/GhostPay/blob/8cd3f30f38006668ec6544f88d05084a1d68f369/docs/future/modules/P10-private-submission/SPEC.md) | Wallet-controlled submission cannot claim app routing; timeout is uncertain outcome, not a rebroadcast instruction |

P10 is adjacent but not implemented by this retrieval plan. Public-mempool avoidance does not hide on-chain payment data, and a provider acknowledgement is not settlement. The parent portfolio should retain these boundaries when composing payer/sponsor and pool features.

## 5. Research remaining before implementation selection

- Read/trace full selected OHTTP primitive, framing and response-authentication implementations and current advisory/issue histories. Run independent standards vectors and both-direction interop; inspect package registry provenance against source. This lane obtained no formal audit and did not execute upstream tests.
- Assess a real independent operator topology and common-control risk without conducting intrusive tests. DNS suffix heuristics alone cannot establish noncollusion. Any new hosted GhostPay program remains unauthorized.
- Decide authenticated PIR epoch publication/completeness semantics. If the design trusts a publisher for event completeness, say so and preserve independent rescan; do not claim the hash root proves chain extraction.
- Trace actual Helios log/receipt verification code at the chosen release and validate adversarial omission fixtures. Determine checkpoint freshness/trust, explicit no-fallback endpoint policy and testnet support without broadening chain scope.
- Benchmark page counts, manifest growth, preprocessing/hint churn, memory and battery on actual supported mobile/Tor engines. Compare range downloads first; complexity is justified only by an evidenced improvement in the stated threat model.
- Pin current Nym/I2P artifacts, licenses and exact APIs only if those lanes are selected. The official documentation was checked; these dependencies were not inspected or approved here.

No network privacy mechanism removes malicious JavaScript at the application's origin, wallet/provider disclosure or on-chain correlation. Final security claims must be scoped to the exact shipped artifacts, tested paths and assessed assumptions.
