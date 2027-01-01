# RAILGUN: completion report

2026-12-31. Local test chain 31337 only, experimental and unaudited. The route is off by default, exists only in an opt-in local build, and is not part of the lean beta release. The default web build holds the texts of the view, but no code and no menu entry of it.

## Short version

The engineering in the [owner instruction](../../ai/OWNER_SCOPE_20261230_RAILGUN.md) is built and tested: the real RAILGUN SDK runs in its own browser worker, and the app can deposit, pay a signed request and withdraw with real proofs against the upstream contracts on a local chain.

It is **not merged**. It sits in draft pull request [#1294](https://github.com/djshellshoxxx/GhostPay/pull/1294), and four owner answers stand before a merge. More stand before anyone could use it on a public network. Both lists are below; the second one names the main points only.

No transaction was sent on a public network, and nothing was deployed.

## Pins

| What | Value |
| --- | --- |
| Commit that was qualified (all product code and tools) | `ba52f807b7a3214f0cebc1ee4ed2b6458b3d56ad` |
| Newest `main` merged into the branch | `1ed6a24a0c984fd9a3daf8910c8a7b903aa5f72e` (the qualified commit had `bad4b682d`) |
| Pull request | [#1294](https://github.com/djshellshoxxx/GhostPay/pull/1294), draft |
| RAILGUN SDK | `@railgun-community/engine` 9.9.1, `@railgun-community/wallet` 11.3.5, `@railgun-community/shared-models` 8.2.3 |
| Prover | `snarkjs` 0.7.6 |
| Runtime build that was tested, SHA-256 of `manifest.json` | `62eec9d9ac665f41135d0f87cb8a1e4c0af8329347b223901c77328776c39999` |
| Upstream contracts of the local tests | `Railgun-Privacy/contract` at `36bcf5ed` |
| Code that is deployed on Sepolia, read only | matches `4beb117f` |

The own commits after the qualified one change documents, recorded evidence and three test files only (`53fce4b67`). The last merge of `main` (`8e2bf6533`) changes no file of the RAILGUN parts. The runs are in [EVIDENCE.md](EVIDENCE.md) section 10.4, and the GitHub runs on the newest commit are on the pull request.

## Where the earlier work went

| Source | State | What this branch has |
| --- | --- | --- |
| [#875](https://github.com/djshellshoxxx/GhostPay/pull/875) `860cabd2` | **merged** to `main` as `f8286ccf` | reused as it is |
| [#1003](https://github.com/djshellshoxxx/GhostPay/pull/1003) `6f82e97d` | **merged** to `main` as `fff150d5` | reused as it is |
| [#1013](https://github.com/djshellshoxxx/GhostPay/pull/1013) `57f4ac19` | closed, not merged | whole history, through `ae86c69c`, then the review fixes of this lane |
| Branch of #1013, seven later commits up to `ca59fcba` | not merged | left out. They repair the same findings a second time. This branch has its own repairs |
| [#996](https://github.com/djshellshoxxx/GhostPay/pull/996) `4c5d373c` | closed, not merged | the external pool and RAILGUN adapter parts, as `452a32e1`. The frozen custom pool parts stay out |
| [#1138](https://github.com/djshellshoxxx/GhostPay/pull/1138) `0ebf45e1` | open | its external pool commit, as `2912fd27`. Its deploy script commit has no RAILGUN code |
| [#1007](https://github.com/djshellshoxxx/GhostPay/pull/1007) `d0a74122` | closed, not merged | its clean-up after a failed import came in with the commit of #1138, which has the same change. Its module `vaultRestore.ts`, its tests and its documents were left out, because `snapshot-restore.ts` from #1138 has the same purpose. The two modules were not compared line by line |
| `claude/s6-sup-railgun-1229` | claim commit `6a5cc4d6` only | nothing to take. This lane yields if that session pushes code |

So the RAILGUN work of these sources that is on `main` today is #875 and #1003, next to the older package `packages/external-pools-railgun`, which was there before them. `main` also has the deploy script part of #1138, which has no RAILGUN code. What else was taken is in #1294, and the table names what was left out. Details: [AUDIT.md](AUDIT.md) section 10.1.

## What is built

- **One provider architecture.** `packages/settlement-provider` holds the rules that do not depend on RAILGUN, `packages/settlement-railgun` the RAILGUN adapter, recovery and message protocol. The older `packages/external-pools` and `packages/external-pools-railgun` stay a separate layer and were hardened (32 files, tests and documents included). `external-pools` is shared: the Privacy Pools V1 view on `main` uses it too, so a merge changes code under that view.
- **SDK runtime.** `tools/railgun-runtime` runs the published SDK packages, without edits to their files, in its own worker with its own network policy and an encrypted store. The build replaces the indexer modules with a stub, and the runtime brings its own source for circuit files (`tools/railgun-runtime/DEVIATIONS.md`). It checks every circuit file against a pinned hash before each use.
- **App view.** Wallet with recovery words, deposit, private transfer from a signed request, withdrawal, a review with every fee and consent, proof of innocence status, recovery, reconciliation and a backup file. English, Spanish, Arabic and Japanese. In the last three the safety texts stay in English until a native speaker has reviewed them, and texts of the settlement packages are English only.
- **Encrypted app storage** that notices an older copy of itself, with the limits in [PRIVACY.md](PRIVACY.md).
- **Gates.** Off without the build flag, no runtime without its pinned hash, payments on chain 31337 only, an approval that is bound to the exact deployment (on 31337 a synthetic one from the local config file; for any other chain none exists and no verifier for one is built), and lean, Pages and release checks that refuse RAILGUN files. One optional button reads the public Sepolia contract through the RPC of the user and sends no transaction.
- **CI.** `.github/workflows/railgun-qualification.yml` repeats the qualification on pull requests that touch these paths and, once it is on `main`, every night and by hand.

A merge brings 372 commits and 500 files. In the normal app it changes the focus handling of the browser storage panel, on the seller keys and backup screens, and adds the texts of the view. It also changes the bundle, Pages and release checks.

There is no new contract, custom cryptography, backend or broadcaster. The RAILGUN and the Privacy Pools code do not use each other. Both use the shared package `external-pools`.

## What is verified

The local RAILGUN runs are on `ba52f807`, on the local chain 31337 with synthetic tokens. The Firefox, WebKit and CI results are from GitHub on `ccff4b35`, and the script and web suites ran on that commit too. It has the same product code, three repaired test files and the new evidence.

| Area | Result |
| --- | --- |
| Real SDK on a local chain | 55 of 55 checks: deposit, private transfer and withdrawal with real proofs and exact amounts |
| GhostPay adapter through the real SDK | 80 of 80 checks, one recorded residual (OD-07: the status of the proof of innocence comes from the SDK) |
| Recovery drills with lost storage | 60 of 60 checks |
| App view in the built app | 43 of 43 browser results, 11 of them controls of the checks themselves: payments, refusals of a scripted wallet, killed pages, two tabs, full storage, lost and old databases, an unreadable payment record, accessibility and layout |
| SDK runtime | 134 Node tests, 27 browser tests, 6 end-to-end tests. Two builds are equal |
| Browsers | View: Chromium, with phone and tablet settings. Runtime also in Firefox 157.0 and WebKit 27.2, 11 of 11 each |
| Unit tests | adapter 1303, provider rules 178, app view 840, all passed. Whole web suite: 9149 passed, 0 failed, 64 skipped, none of them in the RAILGUN folder. Script tests: 868 passed, 0 failed, 11 skipped |
| CI | all ten workflows passed: 53 jobs succeeded, none failed. RAILGUN run [52943716347](https://github.com/djshellshoxxx/GhostPay/actions/runs/52943716347) |

Read only on Sepolia (2026-12-30): 54 of 54 verification keys and 6 of 6 sampled circuit files equal the pins, and the deployed code matches upstream `4beb117f` apart from links and metadata. It does not match `36bcf5ed`, the version of all local tests, so no payment test covers the code that runs on Sepolia (OD-06).

## Review

Six review passes were made by separate AI agents of this project. In passes 1, 2, 5 and 6 another agent checked the findings before they were fixed. For passes 3 and 4, and for the review of the repairs of pass 2, no such check is recorded. The confirmed code findings are fixed or are named residuals for the owner. Almost all fixes have a test of their own (V4E2E-4 has none). The repairs of pass 3 had no review of their own. After pass 6 the merge `043a00f38` of `main` and then each new repair were read again, until a last reader found nothing that the repairs had made worse. Two of these checks had found small mistakes that a repair had made itself, and those are fixed. Two small older points stay open (AUDIT.md section 10.3). Also without a second full reading: the whole difference of the shared package `external-pools` (its vault, recovery and snapshot restore were reviewed), the integration commit `0d8d5d3ba` by itself (it wires the lanes together and replaces the old gate test), the last two merges of `main` (`9097287bf` and `8e2bf6533`), the repair of three test files `53fce4b67`, the Spanish, Arabic and Japanese wording, and the last document changes ([AUDIT.md](AUDIT.md) sections 6.5 and 10.3). This is not an independent audit. The skills from Trail of Bits and "Mats" named in the request were not installed in this session, so they were not used.

## Blockers

### Before a merge: four owner answers

1. **OD-09**: accept [ADR-0032](../../adr/ADR-0032-railgun-provider-and-isolated-runtime.md) with two small libraries (`poseidon-lite`, `@scure/base`) as an exception from ADR-0004.
2. **OD-22**: how npm advisories of the two isolated tool folders are handled. On 2026-12-30 npm audit counted 89 vulnerable packages in the runtime tree, 3 of them critical. The three critical ones are not in the licence list of the build, and some packages are counted only because of a dependency. 42 more are high. 18 of the 89 names are in the licence list of the build, among them axios 1.7.2 and underscore 1.13.6, both high; no file of underscore is in the bundle. Reading the code showed no call of axios, underscore or elliptic. bn.js was not traced, and no run proves any of this. The harness tree had 95 on 2026-12-16, 3 of them critical and 42 high.
3. **OD-25**: four packages are listed as pending for the dependency closure of the web app. One of them, `external-pools`, is there already because of the Privacy Pools V1 view on `main`.
4. **OD-23**: merge now or wait, and ratify the lane decisions in Appendix C. Your instruction allows a merge after independent review and green CI. So far only AI agents of this project have reviewed the work. Please say whether that is enough for a merge.

These are question 36 in the [owner list of `main`](../../consolidation/session8-20261230/DISPOSITIONS.md#owner-questions). It also names OD-26, which needs no answer any more. The instruction of 2026-12-30 is recorded on this branch only, so `main` keeps RAILGUN held until you answer.

A merge would also settle most of question 6 of the same list. The two `external-pools` modules (`provider-boundary.ts`, `snapshot-restore.ts`) and the clean-up in `Vault.importBundle`, which `main` holds for your answer to #1138, are part of this branch.

OD-21 blocks nothing, but please look at it before a merge: the old test that kept the settlement packages out of the app was replaced by a test that says which part of the app may use them.

### Before any use outside of a local test: the main points

- **BN254** (OD-02): estimated at about 100 bits of security. The owner gate on this stays closed.
- **Licences** (OD-03): the runtime holds GPL-3.0 and LGPL-3.0 code, the upstream contracts are `UNLICENSED`, and the circuit repository says "No License is provided for any party under any circumstances". One upstream verification key, for which no licence was found, is committed in three files, one of them production code. This repository is public, so the key is already public on the branch, and a merge would put it on `main`. CI already builds this runtime and downloads the circuit files in its jobs, and keeps neither. After a merge that happens every night. The owner still has to confirm that this counts as a build for tests and not as a distribution. The runtime must not be published.
- **Independent audit and setup transcript** (OD-04): of ten older upstream reports only the scope, the commit and the status of the findings were read. None covers the deployed or the pinned version. Only two say that every finding was resolved, and one major finding (ABDK CVF-41) is only marked "Info". Upstream links a setup transcript, but nobody has verified it here.
- **Sepolia transactions** (OD-06): not allowed yet. Deposit, transfer and withdrawal have never run on a public network.
- **Proof of innocence node** (OD-07): none is chosen, so spends stay closed off the local chain.
- **Separate origin** (OD-10): the SDK needs a page policy that the app does not allow. Today that works on a loopback address only.
- **Owner activation** (OD-13): no signing key for approvals is chosen.
- **Native review** of the Spanish, Arabic and Japanese safety texts.
- **New code**: the runtime accepts chain 31337 only. A public test network needs changes in the runtime and a new qualification, not only an approval. The store of the runtime is full at about 12,000 to 16,000 notes.
- **More open decisions that block an activation**: OD-05, OD-08, OD-11, OD-12, OD-14 to OD-20 and OD-27. OD-24 blocks the use of a build with the RAILGUN flag outside of tests, and it also asks whether the default build may hold the texts of the view.

All 25 open decisions with a recommendation each: [OWNER_DECISIONS.md](OWNER_DECISIONS.md).

## Known limits

1. **This does not hide who you are.** Your own public wallet signs and pays for every deposit, private transfer and withdrawal, so anyone who reads the chain can link all of them to that address. Deposits and withdrawals also show the token and the amount, and a withdrawal shows its recipient. A private transfer does not show the amount, the token or the RAILGUN addresses in clear, but its time and the sending public address are public, and the payee can likely find that address. The RPC provider sees the IP address behind the requests. See [PRIVACY.md](PRIVACY.md).
2. A restored wallet can only be viewed. Spending again after lost records needs OD-18. A wallet restored with a backup file asks for the 12 words at every unlock.
3. A deposit that stops after its token approval leaves that approval in place, and the app cannot take it back. If the user raises the approval in the wallet, the rest of it stays after a successful deposit too, and the app does not say so (OD-27).
4. Invoices are wired in one direction. A RAILGUN payment reads a signed invoice and request, but it does not change the invoice status in GhostPay, and the Pay screen does not know the payment. Today it refuses every invoice for chain 31337. On a public test network it would not warn before the same invoice is paid there too. The user has to accept this in the review. The check that an invoice is paid only once knows the RAILGUN payments of one browser vault. The invoice form does not offer chain 31337, so an invoice for this route is made with the CLI (`apps/web/DEVIATIONS.md`, "RAILGUN view").
5. A chain change deeper than the required confirmations is not handled.
6. The guards around the SDK worker run in the same realm as the SDK. Only a separate origin would be a hard border.
7. The app view was tested in Chromium only. The runtime also passes eleven tests in Firefox and WebKit. Phones and tablets are emulated. Safari, Tor Browser and real devices were not tested. The wallet in all these tests is a script. No real wallet or wallet extension was tried.
8. A test of worker isolation failed in Firefox in the first CI runs and passes since it was rewritten. Why the first form failed is not known.
9. The 12 words were not tried in another RAILGUN wallet.
10. The proof of innocence path was never run end to end. Chain 31337 does not require it, the runtime has no setting for a node, and the adapter cannot notice an SDK that reports a wrong status (OD-07).

## Reproducing

`bash scripts/railgun/prepare.sh` gets the pinned files, and `.github/workflows/railgun-qualification.yml` has the exact steps after it.
