# Payer recovery after a same-nonce wallet replacement

The production payment-recovery mission remains open. PR [#971](https://github.com/djshellshoxxx/GhostPay/pull/971) adds two Pages acceptance tests. The tests exercise the existing implementation on a local EVM chain. The branch does not change payment execution or recovery policy.

| Checkpoint | Evidence |
| --- | --- |
| M0, discovery and ownership | Main `7886e1d22ab5ba51174d010c1f02989c06dbafd5`. The reservation is `d77ed892e67ad35fbce1696ddd7255ec9c37be53`. |
| M1–M5, production integration | [#908](https://github.com/djshellshoxxx/GhostPay/pull/908) recovers journal work from #800 and #821. Its handoff leaves the admission preflight and history diagnostics wiring to [#886](https://github.com/djshellshoxxx/GhostPay/pull/886). [#885](https://github.com/djshellshoxxx/GhostPay/pull/885) owns checkout authorization and [#955](https://github.com/djshellshoxxx/GhostPay/pull/955) owns payer finality. [#665](https://github.com/djshellshoxxx/GhostPay/pull/665) already covers synthetic-chain restart and replacement cases. |
| M6, local QA and review | The first browser test commit was `6b7018a7b1e4a8d8508d688f6e56546a319c4ed2`. The reviewed test source is `f19b7d943e1c02c717d6c812a96ae57beaa38515`. Both local-chain scenarios passed in 9.6 seconds on that revision. |
| M7, integration | The exact candidate needs its required hosted checks, review, and an authorized integration lease before merge. The broader production mission also needs its owner follow-ups. |

## What the browser tests establish

A seller creates a 0.5 ETH invoice in the ordinary Pages client. The payer submits exactly one transaction against Anvil with automining paused. Before closing the payer browser, the test checks that the journal holds the original hash, sender, nonce and digest of the authorized call. A wallet replacement uses the original nonce while the payer browser is closed. A fresh Chromium process opens the same on-disk profile and reconnects the matching wallet.

| Case | Evidence after mining and restart |
| --- | --- |
| Wallet cancellation | The replacement executes a zero-value self-transfer. The original has no receipt. There is no announcement, recipient credit or fee. The payer verifies and links the replacement in Wallet Attempts and sees that the original action did not execute in that transaction. |
| Wallet speed-up | The replacement executes the same router call and value. One announcement is emitted, the recipient gets 0.49875 ETH, and the fee recipient gets 0.00125 ETH under the fixture's fee policy. The payer verifies and links the replacement and sees the inclusion status. |

Before wallet connection, the panel conceals the transaction references. Connecting alone sends no transaction or receipt lookup. After the payer explicitly checks and links the replacement, the journal holds both hashes. A second checkout of the same invoice reaches neither a wallet send nor either RPC broadcast method. The original account's pending and latest nonces and the recipient balances corroborate that result.

The tests reuse the Pages wallet, RPC bridge, signed local manifest, checked-in router, seller and checkout fixtures, and native browser profile. Each case restores its local chain snapshot and removes its test profile. All transaction execution is on a loopback Anvil fixture.

## Verification

The normal repository command is `BROWSER_DEVNET_MODE=pages bash scripts/beta/browser-devnet.sh`. The Pages workflow selects the new spec using its existing suffix matcher.

- Local runtime used Chrome for Testing 156.0.8078.4, Anvil 1.8.5 and solc 0.8.28. The focused runner selected the two new cases and split typechecking from the lean Pages runtime build after the combined build's TypeScript process was killed. The bundle, site and release-exclusion checks passed. The focused TypeScript 5.9.3 check and type-aware repository ESLint rules passed for the new spec. Full web typechecking remains a hosted gate.
- Eight focused Vitest suites passed 227 tests on the unchanged main production sources. They covered journal durability and readback, attempt resolution, recovery UI privacy/status, unsaved hashes, and explicit clearing. Native-engine results for the separate #908 head are tracked in that PR.
- The independent bug and light security review identified a missing check for a direct RPC broadcast that could remain pending. The reviewed revision checks both send methods and the pending nonce. The consent check also verifies the absence of early transaction lookups. This review covered the new acceptance work.

## Outstanding product findings

The current recovery UI lets a user explicitly clear an unresolved durable attempt after a warning. The journal's clear API accepts that confirmation without verified chain evidence. Unsaved in-memory returned hashes have a separate guard. This leaves the mission's requirement to retain sole-copy unresolved records unmet. [Journal owner follow-up](https://github.com/djshellshoxxx/GhostPay/pull/908#issuecomment-7583202488).

The C07 admission and UI wiring, replacement/finality integration, and final production merge still require the active owners. Record the tested combined SHA and verify the resulting main before changing the feature tracker. [Checkout owner coordination](https://github.com/djshellshoxxx/GhostPay/pull/886#issuecomment-7583106449).

## Post-merge qualification mission

After the complete production feature is merged, pin its main SHA and use local chains and disposable browser profiles. Exercise state-machine fuzzing, randomized process termination around journal commit and wallet handoff, interrupted IndexedDB writes, high-concurrency tab admission, repeated nonce replacements, provider disagreement and reorgs, and long-running recovery. Measure wallet calls and canonical recipient/fee deltas against an independent model. Retain deterministic seeds, browser versions, failing traces and input data for every blocked case. Include native browser and OS crash scenarios, mobile and accessibility qualification, and a comprehensive security audit. Record these results separately from this two-case browser acceptance record.
