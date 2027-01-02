# Privacy Pools V1: completion report

2026-12-30, with the merge record added 2026-12-31. Ethereum Sepolia only, experimental and unaudited. The route is off by default, exists only in an opt-in local build, and is not part of the lean beta release.

## Short version

The V1 route in the [owner instruction](../../ai/OWNER_SCOPE_20261230_PPV1.md) is built and tested against local chains and a Sepolia fork. It can't be published or called proven on a live network yet.

One limit matters before anyone tries it. The local build as shipped carries no GhostPay deployment manifest for Sepolia, so it cannot scan for received payments, so it never offers a deposit. The deposit path is tested in a copy of the build that carries a test-signed manifest for contracts on a local chain. Open item 1 covers it.

## Pins

| What | Value |
| --- | --- |
| `main` the work started from | `6deec10b0d89909f70e57fc72a2728a711217a92` |
| `main` at the first qualification | `43937dc76735df3cb885709c0c7af08d5081ff92` |
| Newest `main` merged into the branch | `330568a855b5c6b7f2a820a243530ac0e83b2e71` |
| Last commit in #1293 that changes pool code (later: docs, merges, and the test changes in #1338) | `c0beb6fc6f4392d8e2013556e971a6dcb6864428` |
| Upstream contracts and circuit files | `0xbow-io/privacy-pools-core` at `6f82c0b7ca0e8cfdbcb693cc15af35a457ab978a` |
| SDK | `@0xbow/privacy-pools-core-sdk` 1.5.0 |
| Pull request | [#1293](https://github.com/djshellshoxxx/GhostPay/pull/1293) |
| Head of the pull request at the merge | `63baacfba4d2f230445589fdca31459d7985f9fa` |
| Merge commit on `main` | `e751d7f61a019ad056b3d5e659b6c87a456a05a7` |

The fork run and the local counts on the pull request are at `987270c4`. The pool code change after it is in the web view's quote warnings and their tests, which the fork run does not use. On `63baacfb` all 10 CI workflows passed. `e2e (lean)` failed once on a colour contrast flake that comes from `main`, explained on the pull request, and passed on its one re-run. On the merge commit `e751d7f6`, which has the same files, two tests of this work failed on timing: the WebKit backup test (see Browsers below) and a web unit test that gave a backup restore 10 s, too little with coverage on a CI runner. [#1338](https://github.com/djshellshoxxx/GhostPay/pull/1338) fixes both.

## What PR #1293 carries

Merged into `main` on 2026-12-31.

- PR #1293: the finished adapter, the web view, the local build, browser tests, the deployment checker, the fork harness and CI.
- The Session 6 port of closed #926 (`1eb62c0e`): its source hardening and example tests. The seeded fuzz suite from the same old branch is ported as well (`32c909c0`).
- #923 and #1003 were already on `main` and are reused as they are.
- #996 and #1138 change nothing in the Privacy Pools package. Their shared `external-pools` hardening tests and provider boundary are carried by [#1294](https://github.com/djshellshoxxx/GhostPay/pull/1294) (the RAILGUN lane), still open when this was written, so they are not copied here.

## What is qualified

| Area | Evidence |
| --- | --- |
| Deployment provenance | 117 checks, 0 failures at block `12441184` on two RPCs. Deployed contracts equal the pinned upstream commit byte for byte. [PROVENANCE.md](PROVENANCE.md) |
| Artifact integrity | The six circuit files are pinned by SHA-256, checked when the build copies them and again by the app before any proof. None are committed. |
| Real local proofs | Adapter tests run with the real circuits and upstream contracts on anvil. Browser tests prove in the built worker and the local chain accepts the proofs. |
| End to end on a fork | All 24 steps passed on a Sepolia fork at `987270c4`, with stand-ins for the approval list and relayer. [FORK_E2E.md](FORK_E2E.md) |
| Deposit through the UI | A browser test scans a payment made through GhostPay's router, deposits ETH and a test USDC, reloads and returns both, on a local chain with the upstream pool contracts. It uses the test build described above. |
| Provider access from a browser | On 2026-12-30 the approval list and both relayers answered read requests from a `localhost` origin with CORS headers that allow it. Only that origin was tried, and not as a full run of the app. No request was posted to a relayer. |
| Encrypted recovery | Backup must be saved and read back before a deposit. Restore is tested in package tests and in a second browser context. Notes can be rebuilt from the seed, with the conditions below. |
| Interrupted transactions | Tests stop the page at every vault write, lose the relayer's request or answer, and restart. Nothing is resent on its own. |
| Fail-closed behaviour | A wrong chain is refused. A changed Entrypoint implementation stops deposits and relayed exits, not the return. A circuit file that does not match its pin stops any proof that uses it; a deposit makes no proof and does not check the files. An approval-list root mismatch, unknown state root, fee above the cap, expired quote or swapped recipient stops a relayed exit before it is sent. |
| Browsers | CI runs Chromium, Firefox and WebKit, including Pixel 7 and iPhone 14 emulation (no real devices). All of them passed on `63baacfb`. On the merge commit `e751d7f6`, which has the same files, the WebKit job failed once on iPhone emulation: the backup test reloaded the page while the view was still reading the chain, and WebKit reports the cut-off read as a page error. #1338 makes the test wait for those reads. |
| Emergency exit | Return to the depositing address needs no approval list and no relayer, and still works after an Entrypoint upgrade. It does need a working RPC, circuit files that match their pins, the key of the depositing address and ETH there for gas. |

V2 is not touched and nothing substitutes V2 contracts for V1. There is no new contract, custom cryptography, backend, database or GhostPay relayer.

### What recovery depends on

- A backup file restores notes as they were saved.
- Rebuilding notes from the seed reads the approval list's public data and the chain. If that fails or misses a deposit, the fallback searches the chain's logs, which needs an RPC that serves them back to the pool's deployment, and the received one-time addresses.
- A note rebuilt from the seed does not hold what is needed to sign for its depositing address. Returning it also needs the seller keys and a Sepolia scan in the same session.

## Review

The change went through AI-assisted adversarial review by separate agents. The first round reported 34 findings (4 high, 5 medium, 25 low, one of them uncertain). Later rounds, after `main` was merged in and before this report, led to further fixes: sends after a vault lock, saves from another tab, a download with no time limit, missing exit warnings, no test of the UI deposit, a quote that a silent node could hold back, warning tests that could not fail in three ways and mistakes in this report. A last pass over those fixes found one missing test, for a node that answers within the time limit; it was added after the merge. From the first round, two points remain: the storage names under known limits (item 9), and the shared-code coverage that sits in #1294 until that merges. This is not an independent audit.

## Open items

### Owner decisions

1. **A Sepolia deployment of GhostPay's own contracts.** Without a signed manifest for chain 11155111 the app cannot scan there, so no one can deposit. That needs the router and sweep relayer deployed and verified, and a release key to sign the manifest. This work did neither: it sends no public transaction.
2. **Publishing.** The SDK bundle includes GPL-3.0 `snarkjs` and `ffjavascript`, and GhostPay is `UNLICENSED`. The build stays local until there is a licence decision. [LICENCES.md](LICENCES.md)
3. **Lean review list.** `scripts/tests/lean-core-reachability.test.mjs` lists `external-pools` and `external-pools-privacypools`, among others, as waiting for owner review.
4. **Scope record.** The broader 2026-12-29 record on `claude/s6-sup-scope-1229` is not landed by this work.

### Needs a live network

5. **No real Sepolia transaction was sent.** Deposit, relay and ragequit have only run on local chains and a fork.
6. **Relay gas.** On the fork a relay needed about 1.04M gas. The upstream relayer code at the pinned commit adds 20% and refuses above 1.2M, so it would have refused. We don't know what the public testnet relayers run. One approved testnet relay would settle it, and should happen before relayed exits are offered to anyone. The fork figures were not compared with real Sepolia receipts.
7. **One upstream key** can upgrade the Entrypoint and set the approval root. The app discloses this and stops deposits and relayed exits if the implementation changes.

### Known limits

8. **This does not hide who you are.** Your RPC sees the reads for both the deposit and the withdrawal. A withdrawal takes the whole note, so amount and timing can connect it to its deposit; the app warns before sending and does not block. It does not keep past destinations, so it cannot warn that one is being reused. The pool's requests go to the providers directly, not through the private scan path; where Settings require that path, the app asks before connecting.
9. The vault at rest names records by unsalted hashes of depositing addresses and note ids, so someone who can read the browser's storage can match them to public deposits. The backup file does not have this problem. Fixing it means changing the shared `Vault` (DEVIATIONS 38).
10. A vault above roughly 4 MiB of records can't be exported (DEVIATIONS 37).
11. If the approval list has not yet listed a fresh deposit, a note search can report itself unfinished and block new deposits until it is run again. That is the safe direction.
12. A deposit or return that was interrupted stays open until the chain shows what happened, or until you abandon it after the app's warning. A relayed withdrawal that a lock stopped before it was sent needs a new quote. If the lock hit just as it was about to be sent, the open attempt has to be abandoned first.
13. **A proof can stall in WebKit.** CI runs in Playwright's WebKit stalled twice on a proof step; the second time the log showed that the prover worker had started and never answered. The likely cause is [WebKit bug 325822](https://bugs.webkit.org/show_bug.cgi?id=325822), fixed upstream after the builds in use. The app now keeps a timer running while a proof is pending. That this cures it is not proven.
14. Spanish, Japanese and Arabic strings are machine drafted.
15. No real-device testing and no independent audit.
16. Dropdowns elsewhere in the app may trigger the same WebKit style warning under our CSP that the relayer dropdown did here. Not checked.
17. The SDK's Node build bundles `ws` 8.17.1, which has several high-rated advisories and is out of reach of the override and `npm audit`. The web app does not contain it and GhostPay opens no WebSocket through the SDK. It goes only when an upstream build bundles `ws` 8.23.4 or later; no `ethers` release pinned that on 2026-12-31 (package DEVIATIONS 40).
18. Empty-vault backup restore now derives the vault key three times (fixed by PR #1356, `0287d555`). Replacing an existing non-empty vault still derives it six times so the file is verified before anything is overwritten. How long this takes at the shipped scrypt cost was not measured.

## Reproducing

```bash
npm ci && npm run build:libs
npm run build:privacy-pools -w @ghostpay/web -- --from <privacy-pools-core at 6f82c0b>
```

The adapter and browser suites need anvil, the built upstream contracts and the circuit files. `.github/workflows/privacy-pools-v1-qualification.yml` shows the exact steps.
