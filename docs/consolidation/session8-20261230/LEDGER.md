# Consolidation ledger, session 8 (2026-12-30)

Claim: `GP-1230-S8-CONSOLIDATION` on `automation/ghostpay-work-claims`. Takes over Session 1's merge queue and yields it
back if Session 1 returns. Merges go through `automation/ghostpay-integration-lock`.

Companion files: [open pull requests](open-prs.md), [branch classification](branches.tsv) and
[release readiness](RELEASE_READINESS.md).

## Batch 1

Merged on 2026-12-30 as `43937dc76735df3cb885709c0c7af08d5081ff92` through #1296, under lock generation 106. The merged
tree matches the tested head `a2aab777d`: 43 checks passed, 3 deploy or release jobs skipped, 1 neutral.
`ts-test (web)` finished in 19 minutes (the previous `main` run was cancelled at the 30 minute limit). The `main` run after the merge passed all 29 checks,
with `ts-test (web)` at 24 minutes.
27 source pull requests closed as merged. #1284 stays open: its only unmerged work is the held Solana and TRON scan work
(#1121, #1124, #1125), and its tweak wipe fix is already on `main` with tests.

Base `6deec10b0d89909f70e57fc72a2728a711217a92`. Source heads are merged with merge commits, so their history is kept.

Contents:

- Web test time fix for the 30 minute `ts-test (web)` limit (`fix/test-time-key-derivation-1229`), plus the focus
  assertion fix from #1292 in `Sweep.recoveryUx.test.tsx`.
- Pull requests #1258, #1265 to #1283, #1285 to #1291.
- Lanes `integration/s1-{agbatch,old,dec24,stack1225,1252rest}-1229`.
- Session 6 branches: relayer fee floor, small fixes, wallet add chain, seller keys UX, print QR CSS, mobile shell,
  portable bundle and sweep records backup.
- Ported during consolidation: Solana tweak wipe and memo caps (from #1214 and #1212), sweep priority fee floor for
  Polygon and BNB Smart Chain (from `integration/ux-recovery-stack-20261203-r2`).

Not included, on purpose: the Solana scan-window feature (#1121, #1124, #1125) and everything listed under owner
decisions.

## Batch 2

Merged on 2026-12-30 as `6a70ba65e80fc1f983c938c258b34faf0658bd8d` through #1306, under lock generation 107. The merged
tree matches the tested head `9c80c59a5`: 40 checks passed, 3 deploy or release jobs skipped, 1 neutral, none failed.
One job did not run on that head: `P13 Google Chrome (macos-latest)`. GitHub could not assign a macOS runner, on the
first try and on the one re-run. The same job passed on the earlier head `cb625885b`, and every file it reads is the
same on both. #1295, #1297, #1298, #1299, #1300 and #1302 closed as merged.

- #1297 (scan confirms the network before payments are shown or saved) and #1300 (CLI key-derivation tests run without
  coverage).
- #1295 insufficient-funds preflight (Session 7), after three review rounds.
- #1298, #1299 and #1302 (Session 2): the direct sweep review shows the fee cap and is used once, and the second RPC
  cross-check is kept after direct consent in checkout and Sweep. #1298 and #1299 were first sent back and fixed.
- The first head of this batch failed two browser tests (`core-journey.spec.ts`, accepted late payment after a reorg),
  caused by #1297. Session 2 fixed it in `641ce7efa`; reproduced and confirmed locally (2 failed before, 9 of 9 after).
- parse5 8.0.1 to 8.1.1 (from #1070), which clears the one high `npm audit` finding, plus `@testing-library/user-event`,
  `@types/react` and `axe-core` patch updates (from #1105 and #1244). All dev only.
- Left out of #1244: viem (needs its own change), tooling and noble or scure updates (frozen and canceled workspaces pin
  the old versions), and updates with no need behind them.

## Batch 3

Merged on 2026-12-30 as `8b0e0c462a45bf439c41a6ef45c6ed11230b8bf7` through #1318, under lock generation 108. The merged
tree matches the tested head `b61dbb34c`: 41 checks passed, 3 deploy or release jobs skipped, 1 neutral.
`Tor Browser 16.0.4 / pages-https` failed once, on a harness control that came back `BLOCKED` at the Safest level, and
passed on the one re-run. Its cause is not known: the job uploads only the summary, not the report with the error.
All 11 source pull requests closed as merged.

Base `6a70ba65e`. Each head got an independent AI review before it was taken. It is not an audit.

- #1301 checks a wallet-attempt backup before it is merged. #1303 starts a first scan at the router deployment block.
  #1304 keeps keyboard focus on Start scan. #1305 caps the key derivation cost of an imported vault and adds the hidden
  direction character check. #1307 asks before unsaved Settings edits are lost. #1309 keeps scanning when a saved
  block's network check gets no answer. (Session 2)
- #1308 keeps invoice links restored from a backup reserved until verified (reconciliation session). It took several
  review rounds. Session 8 added one test commit so the fuzz invariant stays strict about late payments that were
  already decided.
- #1310 (RPC URLs are HTTPS only, in the docs and the input QA script), #1311 (slow and random web test failures),
  #1312 (browser experience suite in Chromium), #1313 (Tor Browser idle case restores the idle lock).

Sent back, not in any batch: #1314 (does not build, failing tests, and a request cap that can stop a legitimate scan
with a second RPC) and #1315 (failing tests, refuses receipts and memos that were valid, and can make a stored
reconciliation document unreadable). Details are in the #380 comment of 2026-12-30.

## Batch 4

Base `8b0e0c462`. Merged as `50d67fb93` (#1323) under the lock: 38 checks passed, 3 deploy or release jobs skipped,
1 neutral; the `main` tree equals the tested head.

- #1316 lets the payer check a slow token approval again, without sending anything. Session 8 added one test: a success
  receipt for an approval the RPC will not return is never confirmed.
- #1317 adds tests for a changed second RPC in the sweep route check.
- #1320 makes the Tor check print why a control was blocked.
- #1321 runs the CLI key generation tests without coverage.

Left out: #1319 (dependency group with 17 updates). It bumps packages in canceled and paused workspaces and moves the
noble and scure cryptography libraries with no security reason on record. Left open.

## Batch 5

- Transport failures of the RPC now say what happened instead of "Blocked by a safety check" (ported from
  `tor/w4-network-ux`). A timeout on the private scan transport still reads as before; es, ja and ar need native review.
- A check started by Continue no longer lands under an open revoke request (it hid the Revoke panel and lost the
  wallet's answer).
- #1325 checks the chain before a reorg can invalidate saved records (HD-1, reconciliation session). Its first head
  made one unanswered chain id request mark an unchanged record unverified; the author found that and sent a new head.
- #1324 adds a test for a typed scan start block and says where an empty one begins. Session 8 completed that sentence
  (clear Resume from checkpoint to scan earlier blocks).
- Session 8 corrected the recovery qualification record on HD-1 and put one misplaced work log line back.
- Separate agents reviewed #1324, the wording port and the revoke fix.
- Merged 20:08 UTC as `7f6b73e02` (#1327, head `9ef8e3037`): 36 checks passed, 3 deploy or release jobs skipped, 1
  neutral; the Codex review reported no findings. One macOS job was re-run after it never got a runner. The CI run for
  the push to `main` is 52830353100; it was still waiting for runners when batch 6 was composed.

## Final check of today's work (`8b0e0c462`)

Separate agents, read-only. It is AI review, not an audit, and it did not read every line of every branch.

- Merges: all 47 pull requests merged on 2026-12-30 have their head in `main`. The five manual conflict resolutions drop
  nothing. No later commit undoes an earlier one.
- Unmerged branches: lines missing from `main` were grouped by file and read. One behaviour stands: outside Settings, an
  RPC timeout or rate limit showed as "Blocked by a safety check" (low, wording; ported in batch 5). The other claims were
  refuted as present, rejected, excluded or harmless. Dormant features (key roles, the selective disclosure store, HPKE,
  the secret-box browser lane) stay owner decisions.

## Batch 6

- #1322 (its own session): relayer SSRF through `OffchainLookup`, Tor and `.onion` leaks, hidden scan conflicts and
  other leftovers. Three separate agents reviewed it by area; no blocking finding.
- Session 8 added one fix found in that review: the relayer's RPC transports refuse redirects (test first, reviewed by
  a second agent). It also completed the list of paths without an `.onion` guard.
- #1326 (Session 2): approval recheck notes. The first head made the Start scan label unreadable during a scan and was
  sent back; `46c8fe7be` was approved.
- #1329 (reconciliation session, `07d77d97a`): new scan pages are no longer read from logs cached by replay pages, so a
  payment can't be passed over that way. Approved by two agents (payment safety; privacy and cost).
- #1328 (Antigravity, `cb5c1b4af`): reconciliation cutoff times are checked against the date range the document accepts,
  late decisions on import are order independent, and one README step is back. Approved; its last commit was checked
  separately.
- Sent back, not in the batch: #1315 `d4df4f462` (two failing tests, one test that no longer pins the depth limit) and
  #1314 `64be32a06` (one web scan test fails with it).
- Merged 22:37 UTC as `2dfd24fb3` (#1333, head `238fd2e64`): 37 checks passed, 3 deploy or release jobs skipped, 1
  neutral; the Codex review reported no findings. #1070 and #1075 were closed as merged with it. #1073's commits are in
  `main` too, but it stays open because its base is another branch.

## Batch 7 (dependency advisory)

- GHSA-rx28-c24h-x234 (`ws` below 8.23.2, high) was published on 2026-12-30 and fails the gating production audit on
  `main` and every branch. The root override moves from 8.23.0 to 8.23.4. Found by the Privacy Pools V1 session.
- `js-yaml` 4.3.2 to 4.3.3 (dev only, through hardhat) clears GHSA-2xrw-5p2q-h55j.
- Still reported by the dev audit, none high: `elliptic`, `glob`, `minimatch`.
- The 2026-12-30 nightly on `43937dc76` also failed `npm audit signatures` (`semver@5.7.3`, missing public key). The
  same lockfile entry passed the nightly before, and the check passes locally; the job was re-run once. The re-run stopped
  at the production audit on the new advisory, so the signature step was not re-checked in CI.
- The same bump fixes GHSA-w7p6-25gg-jppr (same range, remote crash), published the same day.
- #1334 (reconciliation session, `df707816b`): one test that the route guard keeps the scan cache clearer.
- Merged 2026-12-31 00:12 UTC as `330568a85` (#1336, head `75c3a4fe3`): 41 checks passed, 3 deploy or release jobs
  skipped, 1 neutral; the Codex review reported no findings. #1334 was closed as merged with it.
- #1314, #1315, #1331 and #1332 follow in the next batch with fixes.

## Batch 8

Each source was reviewed by an agent that did not write it. Where a review found a blocker, the fix was made on the
batch branch (the source branches are untouched) and reviewed again by another agent. The batch was then brought up to
`e751d7f61` (#1293); the one conflict, in the security key list, keeps both sides.

- #1331 (Antigravity, `3e8272ce4`): stale security records. Fixed first: the Mythril row and the five C5 rows now carry
  what the workflow does and the closure evidence. Run 52506828377 reported 11 of the 13 recorded findings.
- #1332 (Antigravity, `9bb91caa6`): localized mirror notice. Fixed first: the Arabic layout scrambled the English
  warning; bold lead-ins restored; a test now ties the built text to the English catalog.
- #1335 (#1322's session, `1f4686c06`): `.onion` guards on six more paths, and the unsaved settings question after
  Escape. Two wordings corrected here.
- #1315 (Antigravity, `4304103cc`): validation caps. Fixed first: two failing tests, a depth test that no longer pinned
  the limit, script lists in the payment URI docs, and the flag rule, now limited to England, Scotland and Wales. Memos
  with other tag sequences are refused.
- #1314 (Antigravity, `e2855d1eb`): transport deadlines, cancels and caps. Fixed first: the second-RPC comparison has no
  default request cap (its body still names one), and a narrowed window is tried larger again after 4 to 32 windows, so
  the tested dense stretches no longer spend a command-line scan's request budget. A contrived limit pattern still can
  (backlog below).
- Flaky `e2e (lean)` contrast check on `main`, reported by the #1293 session: the primary button faded its fill while
  its text colour flipped (1.10:1 mid-fade, 5.13:1 settled, reproduced in Chromium). The fill no longer fades.

## Ownership of work outside the batches

| Work | Owner | State |
|---|---|---|
| #1292 reconciliation and vault fixes | reconciliation session | closed as superseded, proof table on the pull request |
| #1294 RAILGUN | its own session | deferred scope, not merged |
| #1293 Privacy Pools V1 | its own session | merged 2026-12-31 as `e751d7f61`; the integration lock was free and was not taken |
| Pay resume | Session 6 | claimed |

## Owner decisions

1. #1134, #1135, #1137, #1139: approve or reject. They block #1155's proof bridge, #1165, #1187 to #1190, #1229, #1232
   and #1233.
2. Solana scan-window feature (#1121, #1124, #1125): release the scope hold or close.
3. Duplicate second RPC is accepted as a cross-check (C5-NET-1 in `docs/engineering/SECURITY_FINDINGS.md`). The fix
   depends on a helper that exists only in held #1139.
4. Workflow changes: #1103, #1104, #1234 (and the 60 minute web shard commit `24dd26e4c`), #1071, `release.yml` from
   #1156, the release public keys in #1091, publishing recovery readers in #1087, manifest signing in #1082.
5. #1249 agent configuration: it disables security plugins and carries a wrong negative-knowledge record.
6. #1127 finality depths.
7. #217 fee-token freeze acknowledgement, #212 dependabot scope, #1148 and #1191 secret-box browser lane, #835 Tor
   static kit.
8. The 2026-12-29 supplemental directive (RAILGUN, gas sponsorship and more) appears only in a document on an unmerged
   branch. It is treated as not approved.
9. Indexer scan source: resuming re-requests the windows of saved payments, and since #1329 the resume window is asked
   twice when it holds one, so the indexer operator can tell. Removing it means re-reading saved blocks through the scan
   RPC, which shows that provider more. The Indexer operator disclosure should say this either way.

## Follow-up backlog (not lost, not yet ported)

- Relayed sweep ignores the relayer's quote lifetime and deadline window (relayer paused).
- Vault import allows 10,000,000 PBKDF2 iterations before authentication; an older branch capped it at 1,000,000.
  Fixed by #1305 in batch 3.
- Relayer per-client and per-peer limits, high-S signature refusal (relayer paused).
- Follow-ups noted in batch 2 and 3 reviews, none blocking: reorg invalidation can run before the first network check
  (#1297); no test for the saved second RPC list on a saved route (#1302); one outdated step in
  `tools/payment-journal-reader/README.md` (#1301); a second accepted late decision can depend on record order (#1308);
  wording nits in the relayer and threat model docs (#1310); an unused parameter (#1312).
- Approval recheck (#1326): a failed check replaces the "differs from the preview" warning until the next press ("do
  not send again" stays), and no test covers the reset of that warning.
- #1329: no test clears the log cache through `guardScanClient` (the reconciliation session has a follow-up ready), and
  its test only compares the `eth_getLogs` windows.
- #1328: restoring a two-decision backup into an empty vault and then scanning still accepts both (as before); an import
  can leave both unlinked without saying so.
- One unanswered block read in the saved-record check marks a record that only a Deep scan covers as unverified and
  holds the checkpoint there until a Deep scan (since #1253).
- A timeout or lost connection on the private scan transport (net-transport) still reads "Blocked by a safety check".
- After an expired buffer quote, a failed Continue hides the amounts and the Revoke button until a check succeeds.
- From code only: the idle lock resets checkout with no keys loaded, including a shown payment hash and proof.
- `pool-relayer` (frozen) follows redirects and `OffchainLookup`.
- From the batch 8 reviews, none blocking:
  - With a second RPC that fails at random in 20% or more of requests, the comparison withholds more pages than before
    #1314 and narrows more blocks to the router lane. A contrived limit pattern can still spend the CLI request budget
    where the earlier code succeeded.
  - A receipt memo can carry hidden data in variation selectors after ordinary letters. The invoice schema accepts
    several invisible characters in memos; the web review screen flags those lines and marks most of them (no marker
    for U+FFF9 to U+FFFB, among others). The check for merchant and file names
    (`apps/web/src/lib/sanitize.ts`) flags fewer mixed scripts than the one in `payment-uri`.
  - From the audit of #1292: after a reorg drops re-checked payments, `replayedInAll` in `scanClient.ts` stays too
    high, so one scan can list up to twice `maxMatchesPerScan`. No payment is lost.
  - `runCli` in `chain-evm-extra` refuses `.onion` even with a caller's fetch; `fetch: null` from untyped code skips the
    guard in three libraries; `scripts/testnet/make-manifest.mjs --rpc` has no `.onion` check.
  - Mirror notice: the Japanese shared-origin line drops its emphasis of never, and a reviewed locale would hide the
    "(English)" label on the verification link.
  - Some line references in `PRIVACY_THREAT_MODEL.md` are stale.
  - `@0xbow/privacy-pools-core-sdk` 1.5.0 bundles its own older `ws`, out of reach of overrides and `npm audit`.
- Fiat price age is not bounded by the feed heartbeat (F13, stopped by the owner).
- Unsaved settings leave guard (#780, fixed by #1307 in batch 3) and bidi source guard (#835, added by #1305 in batch 3).
- Dependencies: viem from #1244 needs its own change; tooling updates wait on the frozen and canceled workspaces; #1065
  is not mergeable as is. A moderate `minimatch` advisory remains through the `mocha` override.
  A second one (Dependabot alert 51, GHSA-p9q2-3w37-w9wr, moderate, dev only through lint tooling) was published on
  2026-12-30; 11.0.25 or later fixes it and the lockfile has 11.0.10.

## Method and limits

Pull requests and branches were compared by ancestry, patch equivalence, merge-tree result and, for leaf branches, by
added product lines absent from the candidate, then read by review agents. The line comparison can miss a behaviour that
was rewritten and lost. Branches marked superseded by earlier ledgers were not all re-read line by line. No live network
was used apart from read-only public RPC reads to check fee minimums. Release status stays NO-GO.
