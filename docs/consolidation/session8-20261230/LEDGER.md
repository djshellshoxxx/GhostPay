# Consolidation ledger, session 8 (2026-12-30 and 2026-12-31)

Claim: `GP-1230-S8-CONSOLIDATION` on `automation/ghostpay-work-claims`. Takes over Session 1's merge queue and yields it
back if Session 1 returns. Merges go through `automation/ghostpay-integration-lock`.

Companion files: [dispositions and owner questions](DISPOSITIONS.md), [open pull requests](open-prs.md),
[branch classification](branches.tsv) and [release readiness](RELEASE_READINESS.md). `branches.tsv` is explained under
[Branch census](#branch-census).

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
  The CI run on `2dfd24fb3` (batch 6) failed that audit step (52854493069).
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

Merged 2026-12-31 03:00 UTC as `b6904ba9f` (#1337, head `5466987d5`), under lock generation 113. The head had 43 checks
passed, 3 deploy or release jobs skipped and 1 neutral, and its tree equals the merged tree. CI on `b6904ba9f` then
failed (run 52890523347). Two Privacy Pools restore tests in `ts-test-web (1)` gave up waiting after about 21 s, in
`PrivacyPoolsView.test.tsx` and `PoolReplace.test.tsx` (2 failed, 4159 passed, 1 skipped in that shard). The
`typescript` aggregate failed with it. The same tree had passed on the pull request, so this was a timing failure.

## #1338 (test fix after batch 8)

From the Privacy Pools session. No product code: longer waits after a restore, a browser spec that waits for the pool
view's reads, one more limit test and its report. The coordinator merged it under the lock (generation 114) as
`3cfe06f9b` on 2026-12-31 at 04:14 UTC. All 29 jobs of the CI run on that `main` commit (52899716579) passed. So did
the hosting kit and Privacy Pools qualification runs.

## Batch 9 (#1340)

Small ports of improvements that existed only on unmerged branches, on top of `main` `3cfe06f9b`.

Merged 2026-12-31 05:44 UTC as `c0877c475` (#1340, head `ed716b510`), under lock generation 115. The `main` tree equals
the tested head. CI on the head passed all 29 jobs (run 52906905492; across all its workflows 47 checks passed, 3
deploy or release jobs skipped, 1 neutral). CI on `c0877c475` passed all 29 jobs (run 52910609752).

- Content Security Policy: `wss:` is gone from `connect-src` in every header source. `GHOSTPAY_CONNECT_ORIGINS` is now
  applied at build (`apps/web/scripts/apply-csp.mjs`, run after the bundle scan). The default policy still allows any
  `https:` host.
- Four wording and focus fixes: the L2 sequencer warning on the policy withdrawal delay; a warning that a shared
  receipt links the payment to the invoice-signing key; what another browser can expose, shown when checkout finds no
  wallet; and focus on the keystore import when Home asks to restore keys.
- The independent-beta seller verifier now fails if a tab comparison did not see both unlocked ledgers. Device lab case
  S2 lists all five checks. The self-host nginx and Debian base images are pinned by digest, with a note on where to set
  HSTS.
- Separate rejections for an unsigned invoice, a newer invoice version and local cryptography that could not run, with
  matching CLI messages.

Each of the four ports was reviewed by an agent that did not write it. Two reviews asked for changes: a wrong claim
about workers under a narrowed policy, and a stale "images are unpinned" line in the hosting guide. Those and the low
findings were fixed on the batch branch. Two further agents then reviewed the merged diff at `69806b859`, reading
only, and approved it; their low findings are fixed in this change.

### How the batch 9 items were found

Seven AI reviewers read leaf branches with no open pull request, mostly ones that earlier ledgers had called superseded
or queued and that nobody had read again. The input was the product lines of 136 such branches that were absent from
`main` plus batch 8. One more agent tried to refute each claim. There were 43 claims, 32 after merging duplicates, and
25 were upheld, all low priority. Batch 9 ports 10 of them. The other 15 are in the backlog below. This was reading
only. Large branches were sampled, and most test files, translations, workflows and held or paused work were not
compared.

Also run locally on `69806b859`: the ledger page cap test (5 passed), the LATE-L1 cases (3 passed) and the policy
withdrawal journal tests (12 passed). These were targeted runs only.

## Batch 10

Branch `s8/b10`, base `c0877c475`. Merged as `bad4b682d` (#1341) under lock generation 116, which closed #1339. CI on
`bad4b682d` passed all 29 jobs. Its head `da6b27ab8`, which has the same tree, had 45 checks passed, 3 deploy or release
jobs skipped and 1 neutral.

- #1339 (its own session, head `845a2075d`): the `.onion` guard in the SDK merchant client and `make-manifest.mjs`.
  Two fixes on top: `make-manifest.mjs` refuses an RPC redirect and does not follow a CCIP-Read revert. Each has a test
  that failed before its fix.
- Device lab server, from #906: a loopback Host allowlist, duplicate Host refusal, a 10 s request timeout and a deferred
  TLS handshake. The LAN mode stays out. A different `adb reverse` device port, the emulator alias `10.0.2.2` and a
  custom TLS hostname now get 421. Not tried with a real phone.
- Fixes from the batch review: the device lab server writes a file in 64 KiB pieces, so the 10 s timeout applies to each
  piece and no longer to the whole file. This does not protect a very slow reader: one that cannot free enough of the
  kernel send buffer within 10 s is still cut off. `make-manifest.mjs` says when a redirect stopped it, and
  `deploy.sh broadcast` now checks that the manifest script can read the RPC before it sends anything. Each has a test
  that failed first.
- A second review found that scripts which compared `process.argv[1]` with their own path as text ran nothing in a
  checkout reached through a symlinked directory and exited 0, so `deploy.sh broadcast` skipped that check and the
  manifest step. They now resolve both paths, `--check-rpc` prints the chain id, and `deploy.sh` requires that id before
  it sends anything. The same fix covers the other checks, gates, verifiers and build steps under `scripts/`,
  `apps/web/scripts` and `tools/`, plus `scripts/agent/search.mjs` and the web size budget. The code-owned Mythril gate
  keeps the comparison in its own file so that it gains no unowned dependency. `scripts/pages/serve-pages.mjs` still has
  the old comparison (the test server does not start), and so do some harnesses outside those folders, among them
  `packages/confidential-amounts/qualification/tfhe-verify.mjs` (run by CI) and
  `verification/independent-beta/harness/build.mjs`. They were not changed.
- Documentation ports: the Bitcoin regtest status (`4ee371170`), the Pages owner checklist and the release public keys
  note (#1082), recovery register row REC-P1-03 (#1105), tracker rows 9 and 10 (`fix/beta-rows-9-10-20261203`), and the
  owner's 2026-12-24 answer on 15 parked pull requests (`78371eb94`, copied, not confirmed again with the owner).
- [Dispositions](DISPOSITIONS.md) records the state of 16 open pull requests and of the branches an earlier ledger
  marked wanted or in-queue. 15 of the pull requests wait for an owner decision; #1105 is superseded.
- Local checks on the merged branch, without Foundry: `node --test` on `scripts/tests`, `scripts/agent` and
  `scripts/testnet` ran 708 tests, 695 passed, 12 skipped and 1 failed (`verify-sources.test.mjs` needs `cast`; the test
  and its script are unchanged). The 21 device lab Python tests and the secret scan passed. The link and anchor check
  passed on the changed documents; across the repository it reports nine broken links in files this batch leaves alone.
  SDK tests, typecheck and lint ran on `s8/b10-1339`, whose SDK files are identical here, and were not run again.
  After the symlink fix, with Foundry 1.8.5: 739 run, 727 passed, 12 skipped, none failed.

Follow-ups seen while porting, not done:

- REC-P1-03 records no real browser run for the failed-write case.
- `docs/ai/HANDOFF.md` still says the sweep journal has no Web Locks.
- `docs/developer/api/btc-silent-payments.md` and the package README say spending was never checked against Bitcoin
  Core. `scripts/regtest/README.md` records a successful regtest run.
- `docs/chains/bitcoin.md` still points to unmerged #74 and #113.

## Batch 11

Branch `s8/b11`, base `e9c8f7034`. It takes in three pull requests opened by another session, with their commits:

- #1342 (head `7a1667cdd`): a revoke keeps the unknown payment warning, and the preview mismatch warning stays when a
  later approval check fails.
- #1343 (head `e1717b550`): the web app, SDK and CLI name an invoice link from a newer version.
- #1344 (head `38f098c0c`): the private scan transport says why a request failed.

Fixes from an independent review, each code fix with a test that failed first:

- The warning that a revoke shows after a payment request names the payment: this is not about the revoke, the payment
  may already have been submitted, do not send again. It is a new security string (en, es, ar, ja).
- A preview mismatch found by Approve-and-send itself stays when a later approval check fails.
- An invalid status from an injected fetch reads as an unusable answer, not a lost connection. Message and retry are
  unchanged.
- Pasting a rejected link that is already open reads it again instead of staying on "Reading invoice…".
- Documentation: security findings row C5-NET-3 names more cases that do not stop a retry, and `RpcFailureError` says
  which failures are retried.

This closes two items of the backlog below, the wording on the private scan transport and the `#gpi=v2.` link, and the
warning half of the approval recheck item (#1326).

Merged 2026-12-31 13:22 UTC as `1ed6a24a0` (#1345, head `43bfa4cdb`), under lock generation 117. The merged tree equals
the tested head tree. The head had 41 checks passed, 3 deploy or release jobs skipped and 1 neutral. CI on `1ed6a24a0`
passed all 29 jobs (run 52972366894).

Follow-up from the review, done in batch 12 (#1349): the QR and file importer and the receipt input did not name a newer
invoice link.

## Batch 12

Branch `s8/b12`, base `1ed6a24a0` (batch 11, #1345). Merged 2026-12-31 18:05 UTC as `31e91cf65` (#1350, head
`6fe2a301f`), under lock generation 118. The merged tree equals the tested head tree (`3d1d0cecc`). The head had 41 checks
passed, 3 deploy or release jobs skipped and 1 neutral. CI on `31e91cf65`: all 29 jobs passed (run 53013726853), and Hosting kit (53013726847) and Privacy Pools V1 qualification (53013726857) passed.

It takes in four pull requests, with their commits:

- #1346 (head `e430d9728`, another agent from the owner account): `.onion` guards that a null `fetch` skipped, display
  sanitising, the entry point check in two scripts and a devnet helper, and stale records.
- #1347 (head `c92f23ba3`, the same agent): invisible characters in invoice and profile text, and variation selectors in
  receipt memos.
- #1348 (head `f000fa2b8`, the same agent): announced wallet metadata and the QR classifier.
- #1349 (head `20dc5e179`, another session): every import names a newer invoice link.

The only merge conflicts were in `docs/ai/ACTIVE_WORK.md`, and every entry is kept.

Fixes from an independent review, each code fix with a test that failed first:

- The audit 24 report is back to its earlier bytes. It is generated, and the hand edit broke the tests that regenerate it.
- Reading, parsing, signature checks and digests of invoices, private parts and merchant profiles accept what they did
  before. The new refusals apply where something is issued (`createInvoice`, `signInvoice`, `signMerchantProfile`), which
  covers the web, CLI and SDK create paths. The visible prepended marks of Arabic, Syriac and Kaithi text stay allowed.
  Tests of #1347 that expected a refusal on reading now expect it on issuing.
- Receipts: `parseReceipt` and `createReceipt` accept the memos they accepted before. Display marks a variation selector
  that does not follow a pictograph, `createReceipt` leaves it out, and the check for key-like text also runs on the
  result. Tests of #1347 that expected such a memo to be refused now expect it to be read. The #1347 entry in
  `ACTIVE_WORK.md` describes that pull request's rules, not these.
- Display sanitiser: splitting words on ASCII whitespace only broke an existing case. Invisible characters and narrow
  spaces are now removed before the earlier split. One side effect: words of different scripts joined only by such a
  space, an em space for example, are now flagged.
- The mixed script notice says "another writing system", which is true for every script now flagged.
- A null `fetchImpl` in `net-transport` no longer skips the `.onion` guard.
- A wallet whose announced name had hidden or blank characters removed now carries a warning (a new security string),
  and cutting a long name no longer leaves half a surrogate pair.
- `docs/chains/bitcoin.md` now says what the web app checks about block headers.
- `SafeText`, which shows merchant profile and file names, now marks U+2800 and noncharacters. A profile signed earlier
  can still hold them, and `main` did not mark them.
- From the review of #1349: its new approval recheck test failed at random, because the manifest mock made a new object
  on every load. One object is now handed out, and the test still fails without the reset it guards. The request file
  fuzz oracle, the `invoice-schema` README and deviation 16 now know `NEWER_VERSION`.

This closes these items: the `null` fetch note in the backlog, the shorter script list in `sanitize.ts`, the missing
markers for U+FFF9 to U+FFFB, and the newer invoice link in the QR, file and receipt inputs (#1349). From the batch 10
follow-ups: the Web Locks note in `HANDOFF.md`, the regtest wording for silent payments, the #74 and #113 pointers in
`bitcoin.md` and the old entry point check in `serve-pages.mjs` and the independent-beta `build.mjs`.

Local checks on the branch, without Foundry: the web tests in both configurations (8314 passed and 72 skipped with
coverage, 399 passed without), a web build, the tests, typecheck and lint of the changed workspaces and their
dependents, the script and tool tests, the locale check, the secret and action pin scans and the package map check all
passed, apart from two tests that need programs this machine lacks (`cast`, and a Playwright browser). The link check
reports nine broken links. The tests that need a local chain were skipped or not run.

Follow-ups, not done:

- A refused character has no message of its own: the web app says only that the invoice was rejected. A merchant profile
  signed earlier with such a character in its name still verifies, but its templates cannot issue an invoice until the
  profile is signed again.
- The receipt memo channel is narrower, not closed: reading still accepts the selectors, and after a pictograph the choice
  of selector still carries data. Invoices signed earlier or by another tool can still hold the characters now refused at
  issue.
- The invoice channel is narrowed, not closed. Issuing still accepts, in descriptions, memos and profile names, the
  default-ignorable characters that are not format controls: U+034F, U+115F, U+1160, U+17B4, U+17B5, U+180B to U+180D,
  U+180F, U+2065, U+3164, U+FE00 to U+FE0F, U+FFA0, U+FFF0 to U+FFF8 and U+E0080 to U+E0FFF (with the variation
  selectors U+E0100 to U+E01EF), 4005 code points under Node 22.24. So a memo that shows only `Thanks` can be signed
  with hidden bytes in variation selectors. The web review screen flags and marks them. Widening `HIDDEN_AT_ISSUE_RE`
  (never `FORBIDDEN_RE`) needs an allowance for the selectors that emoji, ideographic and Mongolian text use.
- The review screen and the printed bill now show a code point marker in place of the visible prepended marks (U+0600 to
  U+0605, U+06DD, U+070F, U+0890, U+0891, U+08E2, U+110BD, U+110CD), where `main` showed the glyph on a flagged line.
  This comes from #1346, whose tests expect it for U+0600 and U+06DD, and is not changed here. The marks can still be
  issued, so Arabic, Syriac and Kaithi text that uses them reads differently on review.
- The audit 24 row L2-I4 does not carry the note from #1346 about the second RPC read-back, because the report is
  generated. The read-back is on `main` (`5054ecdd`). `apps/web/src/lib/deployment.ts` is still imported only by tests,
  and `apps/web/deployments/README.md` still names `verifyDeployment`.
- One row of `docs/threat-model/THREAT_MODEL.md` still lists S3-12 as open and says bidi and zero-width characters are
  accepted.

## Ownership of work outside the batches

| Work | Owner | State |
|---|---|---|
| #1292 reconciliation and vault fixes | reconciliation session | closed as superseded, proof table on the pull request |
| #1294 RAILGUN | its own session | draft, waits for OD-09, OD-22, OD-23 and OD-25 (Q36); held here, not merged |
| #1293 Privacy Pools V1 | its own session | merged 2026-12-31 as `e751d7f61`; the integration lock was free and was not taken |
| Pay resume | Session 6, then Session 2 | taken over by Session 2 and merged (#1316, batch 4); `claude/s6-pay-resume-1229` is superseded |
| #1338 Privacy Pools test fix | Privacy Pools session | merged by the coordinator as `3cfe06f9b` |
| #1339 `.onion` guard | its own session, `claude/bold-darwin-eddkb4` | draft at `845a2075d`, taken into batch 10 with two fixes |
| #1330 AI workflows by manual dispatch | `nodata/gallant-feynman-qiwag9-ai-schedules` | held workflow change |

## Owner decisions

The current, exact questions for the pull requests are in [Dispositions](DISPOSITIONS.md#owner-questions). This list
is the earlier summary.

1. #1134, #1135, #1137, #1139: approve or reject. They block #1165, #1187 to #1190, #1229, #1232
   and #1233. #1135 now also holds the checkout half of the HD-6 fix.
2. Solana scan-window feature (#1121, #1124, #1125): release the scope hold or close.
3. Duplicate second RPC is accepted as a cross-check (C5-NET-1 in `docs/engineering/SECURITY_FINDINGS.md`). The fix
   depends on a helper that exists only in held #1139.
4. Workflow changes: #1103, #1104, #1234 (and the 60 minute web shard commit `24dd26e4c`), #1330, #1071,
   `release.yml` from #1156, the release public keys in #1091, publishing recovery readers in #1087, manifest signing in
   #1082. `release.yml` needs fixes before any tag can pass (see [release readiness](RELEASE_READINESS.md)).
5. #1249 agent configuration: it disables security plugins and carries a wrong negative-knowledge record.
6. #1127 finality depths.
7. #217 fee-token freeze acknowledgement, #212 dependabot scope, #1148 and #1191 secret-box browser lane, #835 Tor
   static kit.
8. The 2026-12-29 supplemental directive (RAILGUN, gas sponsorship and more) appears only in a document on an unmerged
   branch. It is treated as not approved. The 2026-12-30 RAILGUN instruction that #1294 cites is also recorded only on
   its branch, and RAILGUN stays held here.
9. Indexer scan source: resuming re-requests the windows of saved payments, and since #1329 the resume window is asked
   twice when it holds one, so the indexer operator can tell. Removing it means re-reading saved blocks through the scan
   RPC, which shows that provider more. The Indexer operator disclosure should say this either way.
10. #1138: approve or reject what is not ported (the independent-beta finality read from chain config and two
    external-pools boundary modules).
11. Expected-seller choice for invoices (#243): answered. It was closed on 2026-12-24 as not for the beta
    (`docs/consolidation/c1-20261224/ledger.jsonl`, copied in batch 10). The batch 9 branch review notes that the
    recommendation given then assumed `main` rejects unpinned signers. It does not: pins only label, and only an invalid
    signature blocks.
12. Padded scan ranges and bulk router evidence: deferred by D11c (2026-12-03) as a post-beta privacy candidate. Open
    only if the owner wants to lift that.
13. Repository settings: secret scanning and push protection are disabled. CodeQL default setup reports `configured`
    with no languages, and has not run on `main` since 2026-12-20. The description "Get paid on-chain without revealing
    your wallet" says more than [privacy limits](../../user/privacy-limits.md) does.

## Follow-up backlog (not lost; open unless marked fixed)

- Relayed sweep ignores the relayer's quote lifetime and deadline window (relayer paused).
- Vault import allows 10,000,000 PBKDF2 iterations before authentication; an older branch capped it at 1,000,000.
  Fixed by #1305 in batch 3.
- Relayer per-client and per-peer limits, high-S signature refusal (relayer paused).
- Follow-ups noted in batch 2 and 3 reviews, none blocking: reorg invalidation can run before the first network check
  (#1297; **fixed by #1325 / `43c1b037` + `7b7dceaf`, `assertSameNetwork` runs before `onReorg`**); no test for the saved second RPC list on a saved route (#1302; **changed second RPC in Sweep covered by `bd9d39d0`**); one outdated step in
  `tools/payment-journal-reader/README.md` (#1301; **fixed in batch 13A, #1355 + reader wording clarification**); a second accepted late decision can depend on record order (#1308; **already-saved records fixed by #1328; unlinked backup imports & legacy scan promotion fixed in batch 13A, #1353**);
  wording nits in the relayer and threat model docs (#1310); an unused parameter (#1312; **fixed in batch 13A, #1358**).
- Approval recheck (#1326): a failed check replaced the "differs from the preview" warning until the next press. Fixed
  by #1342 in batch 11, also for a warning that Approve-and-send raised. Reset test **covered by batch 12 (`bb2c9eee`, `Pay.approvalRecheck.test.tsx:209-227`)** (Approve-and-send-seeded reset remains optional).
- #1329: `guardScanClient` cache-clear test is present at `apps/web/src/lib/scanClient.replayCache.test.ts:108-113`; the
  window comparison test still only compares the `eth_getLogs` windows.
- #1328: restoring a two-decision backup into an empty vault and then scanning still accepts both (as before); an import
  can leave both unlinked without saying so (**fixed in batch 13A, #1353**).
- One unanswered block read in the saved-record check marks a record that only a Deep scan covers as unverified and
  holds the checkpoint there until a Deep scan (since #1253; intentional fail-closed contract pinned in
  `reconciliationVault.deepScan.test.ts:66-70`).
- A timeout or lost connection on the private scan transport (net-transport) still reads "Blocked by a safety check".
  Fixed by #1344 in batch 11.
- After an expired buffer quote, a failed Continue hides the amounts and the Revoke button until a check succeeds (open in PR #1352, held pending `ts-test-web (2)` log inspection).
- From code only: the idle lock resets checkout with no keys loaded, including a shown payment hash and proof (open in PR #1352, held pending `ts-test-web (2)` log inspection).
- `pool-relayer` (frozen) follows redirects and `OffchainLookup`.
- From the batch 8 reviews, none blocking:
  - With a second RPC that fails at random in 20% or more of requests, the comparison withholds more pages than before
    #1314 and narrows more blocks to the router lane. A contrived limit pattern can still spend the CLI request budget
    where the earlier code succeeded.
  - A receipt memo can carry hidden data in variation selectors after ordinary letters. The invoice schema accepts
    several invisible characters in memos; the web review screen flags those lines and marks most of them (no marker
    for U+FFF9 to U+FFFB, among others). The check for merchant and file names
    (`apps/web/src/lib/sanitize.ts`) flags fewer mixed scripts than the one in `payment-uri`. Narrowed in
    [batch 12](#batch-12): the markers and the script list are fixed. Issuing now refuses format controls (except the
    visible prepended marks), private-use characters, noncharacters and U+2800. **Batch 13A (#1357)** newly refuses 3,743
    more non-variation `Default_Ignorable_Code_Point`s (including Hangul fillers and U+034F) at issue — 3,912 of 3,914
    total refused (169 were already refused); Khmer inherent vowels `U+17B4`–`U+17B5` and variation selectors remain
    issuable and accepted on read.
  - From the audit of #1292: after a reorg drops re-checked payments, `replayedInAll` in `scanClient.ts` stays too
    high, so one scan can list up to twice `maxMatchesPerScan`. No payment is lost (**fixed in batch 13A, #1353**).
  - `runCli` in `chain-evm-extra` refuses `.onion` even with a caller's fetch (**fixed in batch 13A, #1354, with explicit `allowOnion` opt-in**); `fetch: null` from untyped code skips the
    guard in three libraries; `scripts/testnet/make-manifest.mjs --rpc` has no `.onion` check (**already fixed on `main` at `make-manifest.mjs:70-75`, `5bca857a`**). The
    `null` case is fixed by #1346 in batch 12, with `net-transport` too.
  - Mirror notice: the Japanese shared-origin line drops its emphasis of never, and a reviewed locale would hide the
    "(English)" label on the verification link (**fixed in batch 13A, #1358**).
  - Some line references in `PRIVACY_THREAT_MODEL.md` are stale (**updated in batch 13A, #1355 + `packages/cli` & `apps/relayer/src/` notes**).
  - `@0xbow/privacy-pools-core-sdk` 1.5.0 bundles its own older `ws`, out of reach of overrides and `npm audit`.
- Privacy Pools V1 (testnet-only, default-off): empty-vault restore redundant scratch scrypt derivation (**reduced 6x → 3x in batch 13A, #1356**) and `restoreBackup` TOCTOU vault-wipe (**narrowed in batch 13A, #1359**; `vaultStorage.ts` `replaceFromBackup` follow-up remains open).
- Fiat price age is not bounded by the feed heartbeat (F13, stopped by the owner).
- Found after batch 12, on `31e91cf65`: the payment recovery matrix passes 80 of 82 cases, and no workflow runs it. E4
  and T2b fail, also when run alone, and pass when only the expectation is updated. E4 still waits for the "Add verified
  payment to ledger" click that a verified scan has made unnecessary since #1308 (batch 3, ADR-0026). T2b expects the
  alert text from before `30c3708be` (batch 2). (**Updated in batch 13A, #1355.**)
- Not on `main`: the seeded `fuzz-r2` tests (#906 and `fix/parser-fuzz-r2-20261203`), and the slow connection sentence,
  two RPC URL hints and `computeReleaseHashOnce` (`tor/w4-network-ux`).
- Unsaved settings leave guard (#780, fixed by #1307 in batch 3) and bidi source guard (#835, added by #1305 in batch 3).
- Dependencies: viem from #1244 needs its own change; tooling updates wait on the frozen and canceled workspaces; #1065
  is not mergeable as is. A moderate `minimatch` advisory remains through the `mocha` override.
  A second one (Dependabot alert 51, GHSA-p9q2-3w37-w9wr, moderate, dev only through lint tooling) was published on
  2026-12-30; 11.0.25 or later fixes it and the lockfile has 11.0.10.
  Six more `glob` and `minimatch` alerts (52 to 56 and 60) followed, all dev only. Clearing all of them needs `glob`
  15.0.14 and `minimatch` 11.0.25 or later.

### From the batch 9 branch review, upheld and not ported (all low; source branch in brackets)

- Relayer (paused): per-address connection cap; per-client cap on lane slots; trip the breaker on repeated quote-time
  gas price failures; refuse at startup a `feeTo` that differs from the manifest fee recipient; handle a broken stdout
  pipe; refuse high-S or non-27/28 signatures before RPC work [`claude/exciting-brown-7v69cr`, most also on
  `evidence/ghostpay-remediation-20261120`].
- Relayer (paused): optional zero-log, declared ingress and body padding settings
  [`evidence/ghostpay-remediation-20261120`].
- Relayed sweep ignores the relayer's quote lifetime and deadline window (also listed above)
  [`integration/ux-recovery-stack-20261203-r2`].
- Solana and TRON scans read the balance (and TRON memo) of every match during the scan. A branch waits until sweep
  review [`integration/ghostpay-master-consolidation-20261118`]. Expect conflicts with held #1121, #1124 and #1125.
- New invoices do not encrypt line items and memo by default [`evidence/ghostpay-remediation-20261120`].
- A payer cannot choose the expected seller from saved pins (owner decision 11, answered: not for the beta)
  [`evidence/ghostpay-remediation-20261120`, `codex/ghostpay-feature-consolidation-20261119`].
- Padded scan ranges and bulk router evidence (owner decision 12) [`evidence/ghostpay-remediation-20261120`].
- Testnet finality depths are not raised; with #1127 [`feature/complete-portable-recovery`].
- CI never runs the ERC-20 approve and permit Pages journey, and its boundary spec is not on `main`. Needs a workflow
  change [`integration/ux-recovery-stack-20261203-r2`, `audit/nov27-hosted-erc20-verification`].
- No workflow runs the native WebKit suite (owner decisions D9a and D9b) [`ci/native-webkit-lane-20261203`].

### Left over from porting batch 9

- `GHOSTPAY_CONNECT_ORIGINS` is not applied by the Pages build (which refuses it) or passed into the Docker images.
- A network-loaded worker takes its policy from its own response headers. On a host that sends no CSP header, such as
  GitHub Pages, those workers have none.
- A `#gpi=v2.` link does not reach the newer-version message: the web app and SDK link helpers only take v1, and the CLI
  reports it as `bad-link`. Fixed by #1343 in batch 11; the QR and file importer and the receipt input follow in #1349,
  batch 12.
- The es, ar and ja drafts of the new security strings are unreviewed. The app shows English for them.
- The pinned `nginx-unprivileged:1.27-alpine` tag was last built on 2025-06-23, and Dependabot has no docker entry.
- The Solana devnet scan counts a token-only payment as already swept. Confirmed by reading `31e91cf65` (not run). The
  fix is in held #1121 (held scope, Q28).
- The open Low item on L2 sequencer delay (`docs/audits/mythril-14290880802-expiry-dispositions.md`) also asks for
  owner documentation. Only the field hint is done.

## Branch census

[`branches.tsv`](branches.tsv) was taken on 2026-12-30 at about 07:16 UTC against `main`
`6deec10b0d89909f70e57fc72a2728a711217a92`. It holds the 754 remote branches not merged into that commit. It is a point
in time record and is not edited afterwards.

| Class | Rows | Meaning |
|---|---|---|
| `leaf` | 383 | No longer branch holds all of its commits, and no other class fits |
| `subsumed` | 299 | All of its commits outside `main` are also on the branch in `subsumed_by`. That branch need not be in `main`, so this does not mean merged |
| `in-batch-1` | 40 | Contained in the batch 1 head as it was then (`bf38029d4`) |
| `content-in-main` | 22 | A trial merge into the base changed nothing, with `docs/ai/ACTIVE_WORK.md` merged as union (with git's default merge, 9 of them conflict in that file) |
| `patch-equivalent-in-main` | 7 | Every commit had a patch-equivalent commit on the base |
| `unrelated-history` | 3 | No common ancestor with `main` |

Other columns: `open_pr` is the pull request then open on the branch, `prior_ledger` the class an earlier ledger gave
it, and `held_ancestry` the held pull requests whose commits it carries.

One class reads wrong. `fix/remediation-f95457fd-22ecf9` is `patch-equivalent-in-main`, but the matching commit
`0fe67bcd3` was reverted on `main` by `051c1c12a` as a rejected change (`92a05a235`). It is not in `main`, on purpose.

### Since the census (checked 2026-12-31 04:32 UTC, `main` `3cfe06f9b`)

Seven rows classed `subsumed` have moved and are no longer contained in the branch named. Do not delete them by class.

| Branch | Census | Now | Pull request |
|---|---|---|---|
| `claude/bold-darwin-eddkb4` | `c46c013ba` | `845a2075d` | #1339 (the row says #1077) |
| `feat/antigravity-scan-chain-and-lag-integrity` | `ff8813c24` | `c58b7c34a` | #1134 |
| `feat/antigravity-payment-ux-and-reorg-integrity` | `1393cfb0c` | `84d38f710` | #1135 |
| `feat/antigravity-activity-history-wiring` | `597a1cf35` | `8fecaec3e` | #1137 |
| `feat/antigravity-webkit-ens-a11y-and-rpc-dedup` | `bafb608b1` | `04a3b3432` | #1139 |
| `fix/ci-concurrency-checks-1227` | `fbce86e9e` | `75124f05e` | #1234 |
| `nodata/gallant-feynman-qiwag9` | `f851cfcf5` | `f418cf749` | #1103 |

Seven other rows moved too: `automation/ghostpay-integration-lock`, `automation/ghostpay-work-claims`,
`chore/agent-long-term-context-stack` (#1249), `dependabot/npm_and_yarn/npm-major-022585d209` (#1065, force pushed),
`ledger/session2-20261229`, `nodata/admiring-newton-o2ftw0` (#1294) and `nodata/project-thread-wdzfxp` (#1192).

Checked again at 19:33 UTC on 2026-12-31 (`main` `31e91cf65`): 36 rows are gone from the remote, 28 `in-batch-1`, 5
`leaf` and 3 `subsumed`. All are in `main` except the old dependency group `9d4f88acb`, replaced by #1319.
`claude/bold-darwin-eddkb4`, in the first table above, is one of them: `845a2075d` is in `main`.

Two unmerged branches have no row: `dependabot/npm_and_yarn/npm-minor-patch-ef9b12c38e` (`a9b760e9e`, #1319) and
`nodata/gallant-feynman-qiwag9-ai-schedules` (`3df47468d`, #1330).

## Method and limits

Pull requests and branches were compared by ancestry, patch equivalence, merge-tree result and, for leaf branches, by
added product lines absent from the candidate, then read by review agents. The line comparison can miss a behaviour that
was rewritten and lost. The batch 9 review read many branches again, sampling the large ones. It did not read every line.
No live chain network was used apart from read-only public RPC reads to check fee minimums. All reviews here are
AI-assisted. Release status stays NO-GO.
