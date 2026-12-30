# Privacy Pools V1: completion report

2026-12-30. Ethereum Sepolia only, experimental and unaudited. The route is off by default, exists only in an opt-in local build, and is not part of the lean beta release.

## Short version

The V1 engineering in the [owner instruction](../../ai/OWNER_SCOPE_20261230_PPV1.md) is built and tested against local chains and a Sepolia fork. It can't be published or called proven on a live network yet. The open items below need either an owner decision or a real testnet transaction.

## Pins

| What | Value |
| --- | --- |
| `main` at qualification | `43937dc76735df3cb885709c0c7af08d5081ff92` |
| Qualified code commit (later commits change docs only) | `3751b3ea5ad30718910989378c2997da89a72257` |
| Upstream contracts and circuit files | `0xbow-io/privacy-pools-core` at `6f82c0b7ca0e8cfdbcb693cc15af35a457ab978a` |
| SDK | `@0xbow/privacy-pools-core-sdk` 1.5.0 |
| Pull request | [#1293](https://github.com/djshellshoxxx/GhostPay/pull/1293) |

The merge commit and the CI run results are recorded on the pull request.

## Merged work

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
| End to end on a fork | All 24 steps passed on a Sepolia fork, with stand-ins for the approval list and relayer. That run was at `9b676e1f`, before the review fixes. [FORK_E2E.md](FORK_E2E.md) |
| Encrypted recovery | Backup must be saved and read back before a deposit. Restore is tested in package tests and in a second browser context. Notes can be rebuilt from the seed. |
| Interrupted transactions | Tests stop the page at every vault write, lose the relayer's request or answer, and restart. Nothing is resent on its own. |
| Fail-closed behaviour | Wrong chain, wrong Entrypoint implementation, artifact mismatch, approval-list root mismatch, unknown state root, fee above the cap, expired quote and swapped recipient are refused before anything is signed or sent. |
| Browsers | CI runs Chromium, Firefox and WebKit, including Pixel 7 and iPhone 14 emulation (no real devices). The result for the final commit is on the pull request. |
| Emergency exit | Return to the depositing address needs no approval list and no relayer, and still works after an Entrypoint upgrade. |

V2 is not touched and nothing substitutes V2 contracts for V1. There is no new contract, custom cryptography, backend, database or GhostPay relayer.

## Review

The change went through AI-assisted adversarial review by separate agents: 34 findings (4 high, 5 medium, 25 low, one of them uncertain), then a check of the merged fixes and a last pass over the final changes. All are fixed, apart from two: the storage names under known limits (item 8), and the shared-code coverage that sits in #1294 until that merges. This is not an independent audit.

## Open items

### Owner decisions

1. **Publishing.** The SDK bundle includes GPL-3.0 `snarkjs` and `ffjavascript`, and GhostPay is `UNLICENSED`. The build stays local until there is a licence decision. [LICENCES.md](LICENCES.md)
2. **Lean review list.** `scripts/tests/lean-core-reachability.test.mjs` lists `external-pools` and `external-pools-privacypools`, among others, as waiting for owner review.
3. **Scope record.** The broader 2026-12-29 record on `claude/s6-sup-scope-1229` is not landed by this work.

### Needs a live network

4. **No real Sepolia transaction was sent.** Deposit, relay and ragequit have only run on local chains and a fork.
5. **Relay gas.** On the fork a relay needed about 1.04M gas. The upstream relayer code at the pinned commit adds 20% and refuses above 1.2M, so it would have refused. We don't know what the public testnet relayers run. One approved testnet relay would settle it, and should happen before relayed exits are offered to anyone.
6. **Relay gas was not compared with real Sepolia receipts.**
7. **One upstream key** can upgrade the Entrypoint and set the approval root. The app discloses this and stops deposits and relayed exits if the implementation changes.

### Known limits

8. The vault at rest names records by unsalted hashes of depositing addresses and note ids, so someone who can read the browser's storage can match them to public deposits. The backup file does not have this problem. Fixing it means changing the shared `Vault` (DEVIATIONS 38).
9. A vault above roughly 4 MiB of records can't be exported (DEVIATIONS 37).
10. If the approval list has not yet listed a fresh deposit, a note search can report itself unfinished and block new deposits until it is run again. That is the safe direction.
11. Spanish, Japanese and Arabic strings are machine drafted.
12. No real-device testing and no independent audit.
13. Dropdowns elsewhere in the app may trigger the same WebKit style warning under our CSP that the relayer dropdown did here. Not checked.

## Reproducing

```bash
npm ci && npm run build:libs
npm run build:privacy-pools -w @ghostpay/web -- --from <privacy-pools-core at 6f82c0b>
```

The adapter and browser suites need anvil, the built upstream contracts and the circuit files. `.github/workflows/privacy-pools-v1-qualification.yml` shows the exact steps.
