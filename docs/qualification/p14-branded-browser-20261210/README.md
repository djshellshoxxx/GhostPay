# P14 shielded payment qualification, December 10, 2026

## Scope and ownership

The qualification subject is #963 at `ab7a125f13b4b852d9190b11925ee3634c22c50a`. The #945 audit candidate was open at `a9181e171fb03ccdeacf949b81886cf11a662ffc`. The prior integration was #896, merge `3648cd5ec6245e6e525ea8cb2681fe9e52ec5b9b`. The coordinator assigned confidential-protocol work to these existing candidates. This run used a separate evidence branch and the candidates' unmodified product source. The GitHub Actions commit is `818af97bf94aa07ef3094938b02f4834b4b593c0`. All new measurements below used synthetic data. [Coordinator](https://github.com/djshellshoxxx/GhostPay/pull/380#issuecomment-7584044986) · [Qualification subject](https://github.com/djshellshoxxx/GhostPay/pull/963) · [Audit candidate](https://github.com/djshellshoxxx/GhostPay/pull/945) · [Scope record](https://github.com/djshellshoxxx/GhostPay/issues/801#issuecomment-7592520440)

## Browser, proof and recovery evidence

| Browser tested | Commitment | Withdrawal | Recovery evidence |
| --- | ---: | ---: | --- |
| Chromium Headless Shell 156.0.8078.4 | 0.698 s | 5.043 s | Fresh browser context |
| Firefox 157.0 | 0.954 s | 7.189 s | Fresh browser context |
| WebKit 27.2 | 0.545 s | 5.192 s | Fresh browser context |
| Google Chrome Stable 158.0.8127.88 | 0.439 s | 4.642 s | Fresh browser context, hosted Linux runner |
| Tor Browser 16.0.4, Firefox ESR 153.9.0 | 1.716 s | 8.054 s | Separate process and profile, loopback |

The full Google Chrome job verified the installed brand and executable, rebuilt and rechecked the circuit artifacts, and passed the pinned proof, cancellation and recovery runner. Four tabs reserved 51 distinct indices. The separate local attempt with Chrome 159.0.8154.58 stopped before browser startup because the local environment denied Unix-domain socket creation. WebKit initially needed GTK/Graphene runtime libraries. The successful WebKit run used the repository-pinned browser and verified Debian runtime packages. [Hosted Google Chrome job](https://github.com/djshellshoxxx/GhostPay/actions/runs/48592390470/job/149315590620)

The positive fixture serves reviewed development WASM and proving keys under a scoped policy that permits WebAssembly compilation. The browser generated the proofs. The host verified them with snarkjs and rejected changed public signals. The verifier runs outside the browser and shares the same cryptographic implementation. Linux host timings are single observations. The local Chromium, Firefox and WebKit runs each passed all eight digest/redirect controls, cancellation after entry into `fullProve`, a subsequent valid proof, encrypted restore, and four-tab reservation of 51 distinct note indices. [Pinned proof runner](https://github.com/djshellshoxxx/GhostPay/blob/ab7a125f13b4b852d9190b11925ee3634c22c50a/packages/pool-circuits/scripts/run-browser-proof-qualification.mjs) · [Measurements](results.json)

The Tor Browser and geckodriver release signatures were verified, and the installed executable and browser resources matched the signed archive. Tor Browser ran headless with Standard security, fingerprint resistance enabled, and invalid certificates rejected. An isolated local SOCKS observer mapped the synthetic origin to the test server. This fixture measured browser behavior without a live Tor circuit. [Reused Tor test infrastructure](https://github.com/djshellshoxxx/GhostPay/tree/3cdf8c4f247dc8f03b130c0775e71eb2e3e2a4a0/scripts/qa/tor-privacy)

| Tor Browser 16.0.4 condition | Commitment and withdrawal outcomes |
| --- | --- |
| HTTP loopback, fixture CSP | Verified in 1.716 s and 8.054 s. Each required two artifact requests. |
| Synthetic v3 HTTP onion origin, fixture CSP | The page loaded as a secure context. Both jobs returned `ARTIFACT_LOAD` before any artifact request. |
| HTTP loopback, release response-header CSP | Each job fetched both artifacts, returned `PROVE_FAILED`, and coincided with one WebAssembly CSP diagnostic. The same process verified both proofs under the fixture policy. The host served the complete respective policies on the page and worker. GitHub Pages serves its own header configuration. |
| Separate fresh process and profile, loopback | The encrypted seed and note archive produced both independently verified proofs in 8.638 s. The verifier rejected both altered public signals. Corrupt seed, corrupt records and a changed expected withdrawal statement were rejected with zero artifact requests. |

The existing local-Anvil qualification reports a synthetic deposit of 55 units, withdrawal of 21 and detection of 34 units of change after the original context closed. That source-pinned test ends after recognizing the change. Public settlement, a second spend from that restored browser, and production fund recovery were outside the evidence collected here. [Prior chain runner](https://github.com/djshellshoxxx/GhostPay/blob/ab7a125f13b4b852d9190b11925ee3634c22c50a/packages/pool-circuits/scripts/browser-chain-qualification.mjs) · [Prior local-chain qualification](https://github.com/djshellshoxxx/GhostPay/blob/ab7a125f13b4b852d9190b11925ee3634c22c50a/docs/agent-results/zk-fhe-client-20261210/QUALIFICATION.md)

## Verification and stress

| Check | Actual result |
| --- | --- |
| Source and artifacts | 16/16 fixture pins and 10/10 circuit manifest entries matched. Both verifier bodies and verification keys matched fresh snarkjs exports. Two builds of the six-file browser fixture were byte-identical. |
| Fixture tests, prover and SDK | 32/32 fixture/acceptance tests, 205/205 prover tests and 287/287 SDK tests. The first SDK attempt lost one worker to SIGKILL after 281 passes. The isolated full rerun passed in 33.97 s. |
| Circuit checks | 8/8 selected tests across four files in 41.32 s with real artifacts required. Two 30-run properties used seeds 2026120831 and 2026120832. The prover suite separately ran 800 generated API cases with seeds 2026120811–2026120813. |
| Concurrent proving | Eight rounds over 32.237 s with two CPUs and at most two simultaneous workers. All 20 workers closed. All 16 completed proofs verified and all 16 altered-signal controls rejected. Four cancellations after actual proof-engine entry preserved the sibling operation and gave zero late replies. |
| Interrupted fetch | A same-origin connection closed after 1,024 proving-key bytes. The worker returned `ARTIFACT_LOAD` before proof generation. On the same page, restoring transport produced an independently verified proof. |
| Unavailable storage | The browser planner rejected unavailable IndexedDB with `STORE_CORRUPT` before any worker or artifact request. A native zero-quota override still allowed the small journal write. Actual disk exhaustion remains unqualified. |

The candidate reused the 0xbow-derived circuits, Circom 2.2.3, snarkjs 0.7.6, circomlib 2.0.5, poseidon-lite 0.3.0 and LeanIMT 2.2.5. Dependency and production-distribution decisions remain with the repository owner. [Third-party notices](https://github.com/djshellshoxxx/GhostPay/blob/ab7a125f13b4b852d9190b11925ee3634c22c50a/packages/pool-circuits/NOTICE)

## Completion and decisions

The existing #896 ledger counted 20/20 dormant engineering components at entry and exit (100% by that inventory). This run added qualification evidence and made zero product-source changes. The #963 report documented verified development-fixture proofs for three of the five requested browser targets on entry. With Google Chrome and Tor Browser, coverage of that specific check rose from 60% to 100%. The public-testnet settlement gate remained 0/1. The repository supplies no current, independently verified overall percentage for the integrated payment and recovery feature. Main moved from `8fd88005739c43f4d2ce7014eb870b8ad556ac81` to `80c884153344ca6041dbe71d01dd9238abe161fd` during the run. All browser evidence here applies to the pinned #963 head.

The most important fund-safety finding remains the contract's handling of repeated precommitments. #945 documents a client guard and an outstanding contract decision. The repository uses development ceremony keys. Public deployment needs replacement keys and matching verifiers from a reviewed multiparty ceremony, an independent professional audit, a proving-stack distribution decision, and approval for the deployment and app route. The protocol-fee treatment also needs an owner decision. Secure HTTP onion artifact loading and a reviewed release policy for worker WASM remain open. Restricted-device performance, native storage exhaustion and public-testnet recovery have no passing result here. [Decision register](https://github.com/djshellshoxxx/GhostPay/blob/a9181e171fb03ccdeacf949b81886cf11a662ffc/docs/qualification/gp-zk-final/EXTERNAL_AND_DECISIONS.md) · [SDK and contract finding](https://github.com/djshellshoxxx/GhostPay/blob/a9181e171fb03ccdeacf949b81886cf11a662ffc/docs/qualification/gp-zk-final/RECOVERY.md)

The source owners retain #945 and #963. The integration coordinator retains merge authority and the donor test-porting decision. #963's CI, Pages and beta-acceptance runs passed, and its CLI operator workflow recorded a failure. This evidence branch contains qualification material only. [CI on the candidate](https://github.com/djshellshoxxx/GhostPay/actions/runs/48513812070) · [CLI operator run](https://github.com/djshellshoxxx/GhostPay/actions/runs/48513811961)
