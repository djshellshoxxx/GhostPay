# Release readiness, as of consolidation batch 10

Assessed 2026-12-31 (UTC) and re-read after batch 10 merged. Basis: `main` `bad4b682d` (batch 10, #1341). This is an
AI-assisted review of gates, records, workflows, pull requests and branches. It
authorizes nothing. Stopped, paused and held products were not assessed. The [ledger](LEDGER.md) has the history of
batches 1 to 10, and [dispositions](DISPOSITIONS.md) has the open pull requests and owner questions. Batch 11, the change
that carries this edit, came after this reading: it takes in #1342, #1343 and #1344 with review fixes, which closes the
open item below about the CLI and `#gpi=v2.` links, and C5R2-PAY-1 ([ledger](LEDGER.md#batch-11)). It also records
C5-NET-3, listed below as open, as fixed on 2026-12-27 with limits
([security findings](../../engineering/SECURITY_FINDINGS.md)). Batch 12 also came after this reading: it takes in
#1346, #1347, #1348 and #1349 with review fixes, which narrows but does not close the open item below about hidden
characters in receipt memos and invoices ([ledger](LEDGER.md#batch-12)).

## Verdict

| Target | Call | Short version |
|---|---|---|
| Public testnet beta | **NO-GO** | No independent review, testnet contracts, signing key, working release workflow, current host or branch protection |
| Mainnet | **NO-GO** | All of the above, no independent audit, and mainnets are switched off in code |

## State of `main`

- `main` was `bad4b682d` (batch 10, #1341) at this reading. CI on it passed all 29 jobs (run 52933326777), and Hosting
  kit and Privacy Pools qualification passed. Its tree equals batch 10's head `da6b27ab8`, which passed every check on
  its pull request (45 passed, 3 skipped, 1 neutral), Mythril included.
- `main` was red three times on the way. `2dfd24fb3` (batch 6) failed the audit gate on a new `ws` advisory, fixed by
  #1336. `e751d7f61` (#1293) and `b6904ba9f` (batch 8, run 52890523347) failed on Privacy Pools test timing, and #1338
  changed the waits. One green run does not prove the timing race is gone.
- The latest scheduled Nightly is still red, and none has run since (RR-18).

## Testnet beta blockers, in priority order

| # | ID | Blocker | Evidence | Severity | Who clears it |
|---|---|---|---|---|---|
| 1 | RR-11 | No independent security review. AI and self review do not count | `README.md:88`, `SECURITY.md:3` | Blocker | External |
| 2 | RR-05 | No testnet deployment of record, signed manifest or release public key. Payments stay disabled | `deployments/` has only the local `31337.json`; `apps/web/deployments/` has only a README; `apps/web/src/lib/releaseKeys.ts` | Blocker | Owner and external |
| 3 | RR-04 | No release signing key is pinned, so `release.yml` rejects every tag | `.github/release-signers/allowed_signers` (comments only); no tags, releases or release runs | Blocker | Owner |
| 4 | RR-15 | The `release.yml` test step should fail. It sets `REQUIRE_ANVIL=1` for every workspace, gives no `solc` and builds only `packages/contracts`, so the `solc` guard tests and the payer-sponsor, Privacy Pools and RAILGUN anvil suites fail | `.github/workflows/release.yml` job `verify`; `packages/chain-adapters/src/quote.anvil.test.ts:11,32`; `apps/web/src/features/registry/registry.anvil.test.ts:16,62`; `packages/payer-sponsor/src/e2e.anvil.test.ts:40`; `anvil.integration.test.ts` in `packages/external-pools-privacypools` (line 67) and `packages/external-pools-railgun` (line 47); `ci.yml` sets `SOLC_BIN`. Read from code, never run. Held #1156 has a patch. Do not take the later form in #1159: it sets `REQUIRE_ANVIL=1` for every workspace again, which is this failure | Blocker | Owner (workflow) |
| 5 | RR-16 | The release build never gets the release public keys, so it cannot check a signed manifest. With a manifest committed, the build fails | `release.yml` step "Deterministic release build"; `pages.yml:102` passes the variable; `apps/web/scripts/validate-deployments.mjs:25`. Held #1156 and #1091 add it | Blocker | Owner (workflow) |
| 6 | RR-03 | `main` has no branch protection and there are no rulesets, so no required checks, reviews or `v*` tag rule | REST `branches/main` (`protected: false`), `rulesets` (`[]`) | Blocker | Owner |
| 7 | RR-06 | 66 release matrix cells are unverified across the seven enabled testnets | `node scripts/check-chain-matrix.mjs --release` exits 1 with 66 cells. Held #1127 has evidence for most of these cells (its author reports 12 left open), not reviewed or rechecked here (Q15) | Blocker | External evidence, or owner disables chains |
| 8 | RR-07 | No current host. A Pages run on 2026-11-28 published a build with no manifests; the URL returns 404 and Pages is off. The shared origin question (GP-PAGES-01) is open | [Pages run](https://github.com/djshellshoxxx/GhostPay/actions/runs/46140248213), `docs/engineering/SECURITY_FINDINGS.md:16`, `README.md:279` | Blocker | Owner |
| 9 | RR-12 | ADR-0029 is still Proposed, and a release needs the owner's separate publication authorization | `docs/adr/ADR-0029-github-pages-static-beta.md:3`, `docs/pages/README.md:166`, `README.md:86` | Blocker | Owner |
| 10 | RR-14 | Fee recipient not chosen. No custody, independent RPC arrangement or operator rehearsal on record | `docs/audits/08-completion-gates.md:58`, `README.md:284` | Blocker | Owner |
| 11 | RR-18 | The release procedure needs a green latest Nightly. Run 52734205698 (`43937dc76`) is red: attempt 1 failed the signature check, attempt 2 the `ws` audit that batch 7 fixed. No Nightly has run since | `docs/operators/release-candidate-qualification.md:69-70` | Blocker until a green run | Next run, then check |
| 12 | RR-17 | The `release.yml` `verify` job has a 45 minute limit. The same steps in CI take about 65 minutes added up | Step times of run 52890523347. An estimate, not a run of `release.yml` | High | Owner (workflow) |
| 13 | RR-09 | Real device, third party or hardware wallet, funded testnet, and Firefox and Tor Browser private window results are still required. Current passes use emulated engines and local fixtures | `docs/beta/CORE_BETA_COMPLETION_TRACKER.md:33`, `docs/operators/release-candidate-qualification.md:30`, `docs/audits/08-completion-gates.md:60` | High | External and owner |
| 14 | RR-08 | Legal review, terms and privacy notice not done | `README.md:286` | High | Owner and external |
| 15 | RR-13 | SonarCloud rating D is unresolved, with no accepted Security Rating A. The cited run is from 2026-11-07 | `README.md:85` | High | Owner |
| 16 | RR-10 | Security contact and response targets are still placeholders. Private vulnerability reporting is enabled | `SECURITY.md:8` | Medium | Owner |

RR-01 (batch 1 not merged) and the first red `main` (RR-02) were cleared on 2026-12-30.

The completion gates file the professional audit under "mainnet or public launch", but `README.md:88` asks for an
independent security review before any release. Until the owner says otherwise, RR-11 blocks the beta.

## Extra mainnet blockers, in priority order

| ID | Blocker | Evidence | Severity | Who clears it |
|---|---|---|---|---|
| RR-M1 | No independent audit | `SECURITY.md:3`, `docs/audits/08-completion-gates.md:64` | Blocker | External |
| RR-M2 | Every mainnet is `enabled: false` | `packages/chain-adapters/src/config/chains.ts:48` | Blocker | Owner, then code |
| RR-M3 | No custody, verified deployment or operator rehearsal for real funds | `docs/audits/08-completion-gates.md:58` | Blocker | Owner and external |
| RR-M4 | No licence chosen | `README.md:291`, repository `license: null` | High | Owner |
| RR-M5 | The audit round still has open findings. S3-19 is one | `README.md:103`, `docs/engineering/SECURITY_FINDINGS.md:71` | Medium | Code and owner |
| RR-M6 | Other completion gates are open: trusted setup for any verifier that holds value, provider privacy disclosures, current release tool runs, dated chain and feed verification, human review of accessibility, languages, devices and legal scope | `docs/audits/08-completion-gates.md:65` | High | Owner and external |

## Open, not blocking

Payments and privacy:

- HD-6, medium: a checkout tab left open keeps saying "included in block" after the payment is reorged out
  (`apps/web/src/views/Pay.tsx`). The fix is in held draft #1135.
- Wallet review focus: when the control that opened the review is gone, closing it moves focus to the header's
  `<h1>GhostPay</h1>`, not the page heading (`apps/web/src/components/WalletDisclosure.tsx`). Read, not run. The fix is
  in held draft #1135.
- Low, read again in the code and still open: C5-NET-1 (the same URL as first and second RPC passes as a cross check),
  C5R2-PAY-1 (a failed Revoke can replace the "outcome unknown" warning) and C5-NET-3 (consent ending mid request).
- A few Node paths still have no `.onion` guard, listed in
  [Tor compatibility](../../operators/tor-compatibility.md). Batch 10 adds it to the SDK merchant client and
  `make-manifest.mjs`, and stops `make-manifest.mjs` following a redirect or a CCIP-Read URL. The frozen `pool-relayer`
  follows redirects and `OffchainLookup`.
- Receipt memos can carry hidden data in variation selectors, and the invoice schema accepts several invisible
  characters, which the web app flags.
- On a host that sends no CSP header, such as GitHub Pages, network-loaded workers have no CSP.

Dependencies and builds:

- 8 Dependabot alerts are open, all development scope, none high: `elliptic` (#3, low, no patch), `minimatch` (#51
  medium, #53 and #54 low) and `glob` (#52, #55 and #56 medium, #60 low). The production audit gate passed on
  `c0877c475`.
- The pinned nginx 1.27 image was last built on 2025-06-23, and Dependabot has no docker entry.
- Privacy Pools V1 (#1293) is opt-in and outside the lean beta. A V1 build cannot be published as things stand (GPL-3.0
  code inside its SDK, repository `UNLICENSED`, see `docs/qualification/privacy-pools-v1/LICENCES.md`). The lean release
  does not include it. That SDK also bundles an older `ws` that no override reaches.
- The scheduled Nightly's signature check failed once on `semver@5.7.3` (`EMISSINGSIGNATUREKEY`). The cause is not
  established. Check the next run.

Product and repository:

- es, ar and ja drafts of the new security strings are unreviewed. The app shows English for them.
- The CLI reports a `#gpi=v2.` link as `bad-link` instead of saying it is a newer version.
- Secret scanning and push protection are disabled on the public repository.
- CodeQL default setup reports `configured` with no languages. No CodeQL run exists on `main` since 2026-12-20
  (`26af59111`).
- The repository description says "Get paid on-chain without revealing your wallet". That is more than
  [privacy limits](../../user/privacy-limits.md) says: sweeping to a wallet you use shows the link.

The other follow ups are in the [ledger backlog](LEDGER.md#follow-up-backlog-not-lost-open-unless-marked-fixed).

## Records that are out of date

- Updated in batch 9: four rows of `docs/engineering/SECURITY_FINDINGS.md` (C5R2-BK-1, JRNL-L1, LATE-L1, KEYS-B1)
  and a note on the old `README.md` status entries.
- `docs/developer/api/btc-silent-payments.md:8` and the package README say spending was never checked against Bitcoin
  Core. `scripts/regtest/README.md:7` records a successful regtest run.
- `docs/ai/HANDOFF.md:108` still says the sweep journal has no Web Locks.
- `docs/engineering/RELEASE_READINESS_20261126.md:88` still says the Nightly Mythril gate fails.
- `docs/audits/03-security-review-client-relayer.md` still marks its findings Open, including at least one with a fix
  and a test (S3-05).
- The "Current product snapshot" in `docs/audits/08-completion-gates.md` is from 2026-11-09.
- Audit 17 PRIVACY-E2E-03 and audit 24 L2-I4 read as pending or deferred. The code on `main` has both fixes.
- `README.md` and `docs/user/privacy-limits.md` do not mention the opt-in Privacy Pools V1 build.

## What did pass

- Batch heads before merge, each with 3 deploy or release jobs skipped and 1 neutral: #1296 43 passed, #1306 40,
  #1318 41, #1323 38, #1327 36, #1333 37, #1336 41, #1337 43, #1340 47, #1341 45. One macOS Chrome job on #1306 never got a runner.
- CI on `main`: `43937dc76`, `6a70ba65e`, `8b0e0c462` and `330568a85` 27 of 27; `50d67fb93`, `7f6b73e02`,
  `3cfe06f9b`, `c0877c475` and `bad4b682d` passed.
- Run locally for this record on `69806b859`: the ledger page cap test (5 passed), the LATE-L1 cases (3 passed) and the
  policy withdrawal journal tests (12 passed). These are targeted runs only.
- Batch 9's combined head `ed716b510` passed the full CI run 52906905492.
- Batch 10, locally, with Foundry 1.8.5: 727 of 739 script tests passed, 12 were skipped (no `ssh-keygen`, no built web
  app) and none failed; the 21 device lab tests passed; the matrix check still exits 1 with 66 cells.

## What the owner must decide or do

1. Arrange an independent security review, and a professional audit before any mainnet step.
2. Protect `main` (required checks, reviews, a `v*` tag rule) and pin a release signing key.
3. Approve a `release.yml` fix: `solc`, `REQUIRE_ANVIL` only for the workspaces CI runs that way, release public keys,
   time limit. #1156 covers all but the time limit. #1159's form is not a substitute.
4. Pick chains and the fee recipient, deploy to one testnet and sign its manifest. Disable the rest.
5. Decide ADR-0029 and a dedicated origin. Finish legal terms, the security contact and the licence.
6. Decide the held pull requests: #1134, #1135 (has the HD-6 and focus fixes), #1137, #1139, the workflow ones (#1071,
   #1103, #1104, #1234, #1330) and Solana and TRON (#1121, #1124, #1125). Then answer the other
   [owner questions](DISPOSITIONS.md#owner-questions).
7. Fix repository settings: turn on secret scanning and push protection, check CodeQL, reword the description.

Then do the device, wallet, funded testnet and private window passes on one exact commit with green CI and Nightly, and
authorize publication.

## What was not checked

- No full local build or test run for this assessment. Batch 10 changed no file under `.github`. Under `apps/web` it
  changed the run-as-program check of three build scripts and the size budget, added a helper and changed one test. Its
  web, browser, Foundry and most workspace suites ran in pull request CI, not locally. The device lab change was not
  tried on a phone.
- Secret scanning, push protection, CodeQL setup, the repository description and the Pages run were not read again after
  batch 9. Branch protection, rulesets, tags, releases, release runs, Nightly runs and Dependabot alerts were.
- `release.yml` has never run. RR-15, RR-16 and RR-17 come from reading code and CI timings.
- The `release` environment reviewers, the Pages API, code scanning alerts and secret scanning alerts: access refused.
- SonarCloud was not run again.
- Stopped, paused and held work: relayer, Solana and TRON, RAILGUN, frozen pool packages, dormant products.
- Old branches: large ones were sampled. Comparing by reading can miss a behaviour that was rewritten and lost.
- Forge tests were not run locally. No live chain writes were made.
- C5R2-BK-1 was not re-run with its fix undone. Most contract findings (audit 02), most of audit 05 and most of audit 24
  were not re-checked.
- A reviewer noted, without verifying it, that the Solana devnet scan may count a token-only payment as already swept.
