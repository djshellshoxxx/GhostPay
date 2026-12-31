# Dispositions, consolidation batch 10

Basis: `main` `c0877c475` (batch 9, #1340). Pull request heads were read on 2026-12-31 (UTC). Companion to the
[ledger](LEDGER.md), the [open pull request table](open-prs.md) and [release readiness](RELEASE_READINESS.md).
AI-assisted review, not an audit. It authorizes nothing, and no pull request or branch was closed or changed.

Corrected after batch 12 against `main` `31e91cf65`: the #1105 and #1156 rows, Q7, Q8, Q10, Q12, Q28, Q36, two branch
rows and [not taken](#not-taken). The other rows were not all read again.

- **superseded**: what the head would add is on `main`, ported in batch 10, or the same change in another open pull
  request. Closing it loses nothing. For a branch it can also mean that what differs is not worth taking.
- **blocked: owner decision**: something it carries waits for the owner. Do not merge the head.

"Ported in batch 10" means merged with batch 10 (`bad4b682d`). "On `main`" comes from reading code, trial merges
and line or blob comparison, not from running the old branches. Large pull requests were sampled.

## Pull requests

Question numbers point to [Owner questions](#owner-questions).

| PR | head | state | ported in batch 10 | what remains | question for the owner |
|---|---|---|---|---|---|
| #1152 | `fc7f71d75` | blocked: owner decision | the Bitcoin regtest status sentence | held content of #1127, #1134, #1135, #1137, #1138, #1139, #1148, workflow changes, the manifest signer, recovery readers, release keys, Solana and TRON. About 290 other added lines are older forms of code on `main` | **Q14:** approve the #1127 finality depths? Also Q1, Q2, Q5, Q6, Q7, Q10, Q15, Q16, Q17, Q18, Q27, Q28 |
| #1156 | `f3c8d0b8c` | blocked: owner decision | the same sentence, counted once | the checkout half of HD-6 and the `release.yml` test step, plus everything under #1152 | **Q8:** approve the `release.yml` in #1156's head (test step and release public keys), plus a longer `verify` time limit for RR-17? Also Q3 and the #1152 questions |
| #1159 | `d7fab826c` | blocked: owner decision | the same sentence, counted once | the checkout half of HD-6, plus everything under #1152. **Do not take its `release.yml` form**: it sets `REQUIRE_ANVIL=1` for every workspace, which is what RR-15 is about. The `coversAttempt` gap recorded earlier is not real: relayed locks cannot carry extra hashes, so `main` gives the same result | **Q3:** if #1135 stays held or is rejected, may the HD-6 fix go to `main` on its own? Also the #1152 questions |
| #1187 | `dfca6c80d` | blocked: owner decision | nothing | only same or older copies of #1134, #1135 and #1139. Its chain check hardening is on `main` in another form. Closing it loses nothing beyond those drafts | **Q2:** approve or reject #1135? Also Q1, Q3, Q4, Q7 |
| #1188 | `af7afdb70` | blocked: owner decision | nothing | #1187's content, an older copy of #1103's workflow changes, the #1138 verifier part, and one line found on neither `main` nor a held draft: a Tor workflow path filter | **Q9:** may `apps/web/src/views/Settings.tsx` be added to the paths filter of `tor-browser-compatibility.yml`? Also Q1 to Q4, Q6, Q7, Q10 |
| #1189 | `0a7afa8bf` | blocked: owner decision | nothing | its own ten pull requests and fixes are on `main`. The rest is carried from #1187 and #1188 | **Q6:** approve or reject what is not ported from #1138? Also Q1 to Q4, Q7, Q9, Q10 |
| #1190 | `a6276a5fb` | blocked: owner decision | nothing | its Solana memo caps and tweak wipe are on `main`. Its unmounted activity history is byte-identical to #1137. The rest is carried stack content | **Q5:** approve or reject #1137? Also the #1189 questions |
| #1233 | `0b9c94501` | blocked: owner decision | nothing | its 18 source pull requests and repairs are on `main`. Only carried held drafts and the Tor path filter remain | **Q9** (the Tor path filter, as under #1188). Also Q1 to Q7, Q10 |
| #1319 | `a9b760e9e` | blocked: owner decision | nothing | no subset is shown safe: two viem copies, a stale `ws` entry, a missing coverage plugin, and most bumps need edits in canceled, paused or frozen workspaces. 34 checks fail. It clears no open alert | **Q29:** may viem move to one new version by editing the manifests of the canceled and frozen workspaces? Also Q30, Q31 |
| #209 | `b5e2ea3e5` | blocked: owner decision | nothing | `.github/` changes: the `release.yml` Anvil policy (also in #1156), an attestation job, nightly suites and Dependabot docker entries. The rest is on `main` in the same or a stronger form, apart from test-only Chromium recovery checks ([not taken](#not-taken)) | **Q13:** should the Pages workflow get `id-token` and attestation permission to attest `SHA256SUMS`, with the deploy blocked if that fails? Also Q8, Q12 |
| #246 | `509a80043` | blocked: owner decision | nothing | seven relayer hardenings plus a circuit breaker on failed gas price reads, the fee-token freeze check (also open #217), the privacy features below and held Solana, TRON, P14 and workflow parts. TM12 and TM15 are owner-deferred (D11c) | **Q19:** is `apps/relayer` still paused, or may these low-severity hardenings be ported? Also Q2, Q12, Q20 to Q25, Q28 |
| #835 | `1b091ad86` | blocked: owner decision | nothing. Its Foundry test gate is not needed: local CI already skips those script tests without `cast`, and CI installs Foundry | the static Tor onion hosting kit and Dependabot scanning of composite actions | **Q26:** should GhostPay ship the static-only Tor onion hosting recipe (`deploy/tor-static`, `scripts/tor`, a pinned Tor 0.4.9.17 source build and a `tor-static.yml` workflow)? Also Q12 |
| #906 | `d57edadaf` | blocked: owner decision | device lab server: Host allowlist, duplicate Host refusal and request timeout, with the deferred TLS handshake they need. Its LAN mode stays out | the fee-token freeze check (#217), the Tor kit and held workflow changes. Not taken: the [BTC unfinished amount and freeze-risk test](#not-taken) | **Q20:** merge #217, so `DeployPolicy` refuses a non-zero `FLAT_FEE` unless `FEE_TOKEN_FREEZE_ACK` names the fee token? Also Q12, Q26 |
| #1082 | `35ab7c0f8` | blocked: owner decision | two doc fixes: the Pages owner checklist, and setting the release public keys before a rebuild | the offline manifest signer, recovery reader publishing and release keys in workflows | **Q16:** should the repository ship `scripts/testnet/sign-manifest.mjs`, which signs deployment manifests with your release key, as the approved signing ceremony? Also Q17, Q18 |
| #1105 | `b25aaaaf9` | superseded | the REC-P1-03 sentence in the recovery register | code is on `main`. The `codex-action` bump is the same change as open #1071 | One owner question about #1071 is still open: **Q11** |
| #1133 | `1070d76a2` | blocked: owner decision | the owner's 2026-12-24 answer on 15 parked pull requests. The REC-P1-03 sentence is counted under #1105 | its source heads are on `main`. What is left is carried from #1082, #1103, #1105, #1121, #1124 and #1127 | **Q14:** approve the #1127 finality depths? Also Q10, Q11, Q15, Q16, Q17, Q18, Q28 |

## Owner questions

Held drafts

1. #1134: cap second-RPC lag at about 3 minutes of blocks (at most 1,000, never above `finalityDepth`) in the web scan
   and the relayer source check, for example Ethereum Sepolia 64 to 15 blocks, with the relayer answering 503
   `rpc_unavailable` beyond it. Approve or reject?
2. #1135: approve or reject? It covers HD-6, the wallet review focus fix, a clamp of `fiat_quote` price age to the feed
   heartbeat (fiat pricing is otherwise stopped scope, F13; should the clamp land alone, with the rest, or not at all?),
   relayed sweep gas bounds and the invoice field path in errors.
3. If #1135 stays held or is rejected, may the HD-6 fix (callback, checkout page change and test) go to `main` on its
   own?
4. If #1135 stays held, may the standalone wallet review focus fix be ported on its own?
5. #1137: land the unmounted per-payment activity history (no analytics) as dormant code? #1165 and #1232 depend on it.
6. #1138: approve or reject what is not ported: the independent-beta finality value read from chain config, two
   `external-pools` boundary modules, and the `Vault.importBundle` cleanup hardening (`restoreBackup` already empties
   the store on failure, and Privacy Pools V1 uses this vault).
7. #1139: approve or reject? It covers the same-URL second RPC helpers (C5-NET-1; refusing a duplicate still needs
   wiring), a lazy ENS chunk (smaller entry bundle, but the request for the chunk could show the site host that an ENS
   lookup happened) and WebKit test harness changes. It also adds a helper that tags English fallback text. Nothing in
   the app calls it, and `main` already tags fallback copy another way (#1275), though not English left verbatim in a
   draft catalog.

Workflows and `.github/`

8. Approve the `release.yml` in #1156's head (test step and release public keys), plus a longer `verify` time limit for
   RR-17? #1156's own diff changes only the test step. The key line comes from its base branch and is also in #1091. The
   release run would still stop at the chain matrix gate until RR-06 is cleared.
9. May `apps/web/src/views/Settings.tsx` be added to the paths filter of `tor-browser-compatibility.yml`? The job saves
   the Settings page, but a change to that file does not start it.
10. Approve the CI workflow changes of #1103 and #1104?
11. Approve moving `openai/codex-action` to `72a8252ca7bc8723ad872daa57b92783c378dc11` in the two workflows (#1071)?
12. May the other held `.github/` additions be applied: nightly test suites, Dependabot docker and docker-compose
    entries, Dependabot scanning of composite actions (#212 and #835 carry the same change), and the draft fast lane,
    device compatibility, compiler cache and AI workflow edits carried by #209, #246, #835 and #906?
13. Should the Pages workflow get `id-token` and attestation permission to attest `SHA256SUMS`, with the deploy blocked
    if attestation fails?

Finality and testnet tooling

14. Approve the #1127 finality depths (Ethereum Sepolia 64 to 128, Base Sepolia 100 to 10,000, OP Sepolia 100 to 1,200,
    Arbitrum Sepolia 250 to 14,400, BNB testnet 40 to 240; Polygon Amoy and Fuji unchanged)? "Final" would then take
    about 26 to 60 minutes on Ethereum Sepolia and the rollups, going by #1127's block times, which were not checked.
    Base Sepolia depends on one of them: #1127 also lowers its block time from 2,000 to 200 ms, and at 2,000 ms 10,000
    blocks is about 5.5 hours.
15. Should #1127's read-only evidence collector, fork rehearsal, Base Sepolia run sheet and chain matrix evidence
    (`matrix.json`, `evidence-sources.json` and `docs/chains/evidence/`; its author reports 66 open cells before and 12
    after) go to `main`, with or without its depth changes?

Release trust

16. Should the repository ship `scripts/testnet/sign-manifest.mjs`, which signs deployment manifests with your release
    key, as the approved signing ceremony?
17. Approve publishing the two offline recovery readers on the Pages site and as release assets, covered by
    `SHA256SUMS` only (#1087)?
18. Approve passing `vars.GHOSTPAY_RELEASE_PUBKEYS` into `ci.yml`, `hosting-kit.yml`, `nightly.yml` and `release.yml`
    (#1091)? The `release.yml` part is also in Q8.

Relayer and deploy script

19. Is `apps/relayer` still paused, or may these low-severity hardenings from #246 be ported: per-client queue cap,
    socket caps, `feeTo` check at startup, high-s signature refusal, unknown receipt status, a log sink that survives a
    broken stdout, a startup manifest check through the second RPC, and tripping the breaker on repeated gas price read
    failures?
20. Merge #217, so `DeployPolicy` refuses a non-zero `FLAT_FEE` unless `FEE_TOKEN_FREEZE_ACK` names the fee token? The
    records disagree: older c1 rows say you chose #217, later ones list it as waiting. Its head has no passing CI run.

Privacy features from #246

21. May the signed v1 receipt make `stealthAddress` optional and leave it out by default?
22. Should new invoice links be encrypted by default?
23. Should relayer request padding and the ingress and zero-log settings be added?
24. Should user-selectable Tor Browser and own-node network profiles be added to the app?
25. Do you want to lift D11c and add opt-in bulk receipt evidence (TM12) and padded scan windows (TM15)? Without an
    answer they stay deferred.

Other scope

26. Should GhostPay ship the static-only Tor onion hosting recipe from #835?
27. Approve the secret-box browser lane (#1148, #1191), which adds a workflow and a dev dependency?
28. Release the scope hold on the Solana and TRON scan window (#1121, #1124, #1125), or close them? If released, should
    balance reads also move to sweep review time? #1121 also fixes two things that are wrong on `main`: a Solana token
    payment with no SOL at its address is counted as "already swept", and a TRON payment older than 1000 blocks can't be
    reached. May those two fixes land alone?

Dependencies (#1319)

29. May viem move to one new version by editing the manifests of `confidential-amounts`, `pool-circuits`,
    `pool-relayer`, `pool-sdk` and `external-pools-railgun`?
30. May version-only dev dependency edits be made in canceled, paused and frozen workspaces, so tooling moves as one?
31. Do you want the noble and scure libraries moved without a security reason, including the pins in those workspaces?

From the branch table below, not from a pull request

32. Should the default-off payment gate on a stored wallet-attempt backup, with its marker and warning panel
    (`tor/w2-journal-backup`), be added?

Open pull requests outside the 16 above

33. Approve the `ci.yml` change in #1234, which runs the seller vault and local tag two-tab IndexedDB checks in Chromium
    in the `e2e (full)` job?
34. Approve the agent configuration in #1249? It turns off 10 of the 12 Trail of Bits plugins enabled by default (each
    can be turned on again) and adds scoped rules, a negative knowledge file and a state snapshot. The
    [ledger](LEDGER.md#owner-decisions) also reports one wrong record in that file.
35. Should the two AI workflows start by manual dispatch only (#1330)? Both schedules go, so the daily run's merging of
    approved `codex/ghostpay-cloud-*` pull requests would also wait for a manual run.
36. #1294 (RAILGUN, head `d109abec1`): what are your answers to OD-09, OD-22, OD-23 and OD-25 in its
    `docs/qualification/gp-railgun-01/OWNER_DECISIONS.md`? That file also says a merge waits for you to ratify the ids in
    its Appendix C, and asks whether review by separate agents is enough. A merge would also bring in part of what Q6
    asks about. The instruction of 2026-12-30 that it cites is recorded only on that branch, not on `main`. RAILGUN stays
    held here.

## Open finding held under #1135

Wallet review focus: when the control that opened the review is gone, closing the review moves focus to the header's
`<h1>GhostPay</h1>` instead of the page heading. `focusPageHeading` in
`apps/web/src/components/WalletDisclosure.tsx` passes one selector list (`main h2, main h1, h2, h1`), which returns the
first match in document order, and `AppShell.tsx` puts the header `h1` before `<main>`. It is on `main`, found by
reading and not run. #1135 carries a fix and its test. Status: open (Q2, Q4).

## Not taken

- BTC unfinished amount (#906), which would hide the error until the field loses focus. A newer test on `main`
  (`BtcView.amount.test.tsx`) requires the error at once after typing `0`. The link and QR code are already withheld.
- Seeded `fuzz-r2` tests (#906): 21 files under `apps/relayer`, `apps/web` and `packages/`, none on `main`. They are
  also on `fix/parser-fuzz-r2-20261203`. Keep that branch if they're wanted later.
- Slow connection sentence (`SlowHint.tsx`), two Settings hints about RPC URLs and `computeReleaseHashOnce`
  (`tor/w4-network-ux`). No other remote branch has them.
- Fee-token freeze-risk test (#906). `main` mostly covers it: `test_deploy_feeOnTransferFeeToken_reverts` and the
  full-rollback cases R7 and R8 in `MythrilFactoryDispositions.t.sol`. What the old file adds is documentation of the
  stranded prefunded address and of recovery once the token behaves.
- Foundry test gate (#835). Local CI and CI already handle a missing `cast`; only a direct `node --test` run differs.
- Seller vault recovery checks R1 to R3 (#209), about 160 lines in `apps/web/scripts/test-seller-vault-idb.mjs`. Test
  only. The behaviour is partly covered by `apps/web/e2e/independent-keystore-recovery.spec.ts` and
  `apps/web/src/lib/keyVault.test.ts`, and `docs/handoffs/consolidation-2026-11-04/lanes/C3.md` already records them as
  optional salvage.

## Branches an earlier ledger marked wanted or in-queue

These are the [`branches.tsv`](branches.tsv) rows with class `leaf` and `prior_ledger` `wanted` or `in-queue`. There are
14. One of them, `fix/sweep-fee-review-1229`, did get a pull request and is merged, which leaves 13 with none. None was
deleted by this work.

| branch | head | verdict |
|---|---|---|
| `fix/antigravity-btc-strict-receive-amount` | `519b5e25e` | superseded: the fix and its tests are on `main` (`458de2435`) |
| `fix/anvil-oracle-stubs-truthful-20261203` | `3ad4cc303` | superseded: test-only, and `main`'s test helper already zeroes the L1Block slot |
| `fix/beta-rows-9-10-20261203` | `af949058e` | superseded: its tests are covered on `main`, except that a crash during a signed sweep is covered in a browser only by the hand run recovery matrix (S2); the two stale tracker limits are corrected in batch 10 |
| `fix/bughunt-r2-secretbox-solana-20261203` | `89fa82faf` | superseded: on `main` |
| `fix/bughunt-r2-ux-vault-20261203` | `57b46b77e` | superseded: on `main` |
| `fix/csp-drop-wss-20261203` | `c78f62ca6` | superseded: ported by batch 9 (`03cd70e26`). Checked on `main`: `connect-src` has no `wss:` |
| `fix/policy-flag-env-r2-20261203` | `caab038b4` | superseded: on `main`; its source-walk test is replaced by a check of the built bundle |
| `fix/predeploy-escape-r2-20261203` | `171eb2ae5` | superseded: on `main`, check script and test identical |
| `fix/settings-import-https-only-20261203` | `47948e37b` | superseded: on `main`; only a WebSocket-specific import message differs |
| `fix/sweep-fee-review-1229` | `235971a04` | superseded: an ancestor of `main` (#1298, through batch 2); the remote branch is gone |
| `tor/w1-runtime-compat` | `71a2c93c7` | superseded: on `main` apart from an unmounted capability module, Tor copy and two minor fallbacks |
| `tor/w2-journal-backup` | `e9552d3d0` | blocked: owner decision. The backup check and merge are on `main`; the payment gate and its marker were left out (Q32) |
| `tor/w4-network-ux` | `bcbed9b4d` | superseded: transport wording ported by batch 5; the missing-wallet warning by batch 9 as `pay.noWalletOtherBrowser`, at checkout only (`9b01eb1ca`). The es, ar and ja drafts are unreviewed, so the app shows English. Other hints were [not taken](#not-taken) |
| `transfer/s1-core-review-1228` | `f76e7b993` | blocked: owner decision. What is left belongs to held #1134, #1135, #1137, #1138 and #1139; the unheld items checked are on `main` |
