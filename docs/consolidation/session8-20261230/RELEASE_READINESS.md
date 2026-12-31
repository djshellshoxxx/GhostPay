# Release readiness at `31e91cf65`

Read on 2026-12-31 (UTC) on `main` `31e91cf65` (batch 12, #1350). This is an AI-assisted review of gates, records,
workflows, repository settings, pull requests and branches. It is not an audit and it authorizes nothing. Stopped,
paused and held products were not assessed. Companions: [ledger](LEDGER.md),
[dispositions and owner questions](DISPOSITIONS.md) and [open pull requests](open-prs.md).

## Verdict

| Target | Call | Short version |
|---|---|---|
| Public testnet beta | **NO-GO** | No independent review, testnet contracts, signing key, working release workflow, current host or branch protection |
| Mainnet | **NO-GO** | All of the above, no independent audit, and mainnets are switched off in code |

## State of `main`

- The tree of `31e91cf65` equals the tested batch 12 head `6fe2a301f` (41 checks passed, 3 deploy or release jobs
  skipped, 1 neutral). CI on `31e91cf65`: all 29 jobs passed (run 53013726853), and Hosting kit (53013726847) and Privacy Pools V1 qualification (53013726857) passed.
- CI passed all 29 jobs on `1ed6a24a0` (batch 11, run 52972366894) and on `bad4b682d` (batch 10, run 52933326777).
- The latest scheduled Nightly (52952571296, on `bad4b682d`) passed all six jobs, and the latest scheduled Integration
  run (52966488761) passed. No Nightly had run on a batch 11 or batch 12 commit by 19:33 UTC. Nobody has named a release
  candidate commit yet.
- `main` was red three times during the consolidation: `2dfd24fb3` on a new `ws` advisory (fixed by #1336), then
  `e751d7f61` and `b6904ba9f` on Privacy Pools test timing (#1338 lengthened the waits). One green run doesn't prove
  that race is gone.
- The payment recovery matrix, which is run by hand, passes 80 of 82 cases here. No workflow runs it (details below).
- The scheduled workflow "GhostPay API-Funded Cloud Development" failed in each of its last 10 scheduled runs (22 to
  31 December). Eight of them (24 to 31 December) failed because the API key the workflow uses has expired, and the other
  two never started. It isn't a release gate. The owner action is in item 7 under
  [What the owner must decide or do](#what-the-owner-must-decide-or-do).

## What blocks a testnet beta, in priority order

| # | ID | Blocker | Evidence | Severity | Who clears it |
|---|---|---|---|---|---|
| 1 | RR-11 | No independent security review. AI and self review don't count | `README.md:88`, `SECURITY.md:3` | Blocker | External |
| 2 | RR-05 | No testnet deployment of record, signed manifest or release public key. Payments stay disabled | `deployments/` has only the local `31337.json`; `apps/web/deployments/` has only a README; `apps/web/src/lib/releaseKeys.ts` | Blocker | Owner and external |
| 3 | RR-04 | No release signing key is pinned, so `release.yml` rejects every tag | `.github/release-signers/allowed_signers` has comments only; no tags, releases or release runs | Blocker | Owner |
| 4 | RR-15 | The `release.yml` test step fails. It sets `REQUIRE_ANVIL=1` for every workspace and gives no `solc` | `release.yml` job `verify`, replayed locally: `npm test` failed in five workspaces. `chain-adapters` and `web` lack `solc`; `payer-sponsor`, `external-pools-privacypools` and `external-pools-railgun` lack contract artifacts or circuits the job doesn't build | Blocker | Owner (workflow) |
| 5 | RR-16 | The release build never gets the release public keys. With a manifest committed, the build fails | `release.yml` step "Deterministic release build" passes no `GHOSTPAY_RELEASE_PUBKEYS` (`pages.yml` does); `apps/web/scripts/validate-deployments.mjs` refuses a manifest with no key | Blocker | Owner (workflow) |
| 6 | RR-06 | 66 release matrix cells are unverified across the seven enabled testnets. This also stops the `release.yml` build job | `node scripts/check-chain-matrix.mjs --release` exits 1; `scripts/release-build.sh` runs it when `GP_REQUIRE_RELEASE=1`. Held #1127 leaves 12 open (7 deployment, 3 registry, 2 announcer); its evidence is not reviewed (Q15) | Blocker | External evidence, or owner disables chains |
| 7 | RR-03 | `main` has no branch protection and there are no rulesets: no required checks or reviews, no enforced code owner rule, no `v*` tag rule | REST `branches/main` (`protected: false`), `rulesets` (empty). Reviewers on the `release` environment couldn't be read | Blocker | Owner |
| 8 | RR-07 | No current host. A Pages run on 2026-11-28 published a build with no manifests; Pages is off now and the URL returned 404 on 2026-12-31. The shared origin question (GP-PAGES-01) is open | [Pages run](https://github.com/djshellshoxxx/GhostPay/actions/runs/46140248213), `docs/engineering/SECURITY_FINDINGS.md:16`, `README.md:279` | Blocker | Owner |
| 9 | RR-12 | ADR-0029 is still Proposed, and a release needs the owner's separate publication authorization | `docs/adr/ADR-0029-github-pages-static-beta.md:3`, `README.md:86` | Blocker | Owner |
| 10 | RR-14 | Fee recipient not chosen; no custody, independent RPC arrangement or operator rehearsal on record. Contracts can't be changed later, and two findings bear on the choice: M-01 (a recipient that is blacklisted or can't take ETH makes router payments in the affected asset, of 400 base units or more, revert) and M-03 (a fee token failure can freeze funds sent to policy accounts not yet created) | `docs/audits/08-completion-gates.md:58`, `README.md:284`, `docs/audits/02-security-review-contracts.md` | Blocker | Owner |
| 11 | RR-17 | The `release.yml` `verify` job has a 45 minute limit. Its run steps took about 53 minutes locally on 4 CPUs (tests alone 40), and the same work in CI adds up to 63 to 68 minutes | An estimate, not a run on GitHub | High | Owner (workflow) |
| 12 | RR-09 | Real device, third party or hardware wallet, funded testnet, and Firefox and Tor Browser private window results are still required. Current passes use emulated engines and local fixtures | `docs/beta/CORE_BETA_COMPLETION_TRACKER.md:33`, `docs/operators/release-candidate-qualification.md:30` | High | External and owner |
| 13 | RR-08 | Legal review, terms and privacy notice not done | `README.md:286` | High | Owner and external |
| 14 | RR-13 | SonarCloud rating D is unresolved, with no accepted Security Rating A. The cited run is from 2026-11-07 | `README.md:85` | High | Owner |
| 15 | RR-10 | Security contact, response targets and incident roles are still placeholders. Private vulnerability reporting is enabled | `SECURITY.md:8`, `docs/operators/incident-response.md` | Medium | Owner |

Clearing RR-04, RR-15, RR-16 and RR-17 alone won't give a passing release run: the build job still stops at the matrix
gate (RR-06), and payments stay off without a signed manifest (RR-05). The workflow also has tag verification, analyzer,
build, draft release and artifact verification steps. None of these has run as part of a release run: `release.yml` has
no runs. The analyzers do run in Nightly, and the tag and artifact scripts have tests.

Cleared: RR-01 and RR-02 on 2026-12-30. RR-18 on 2026-12-31, when Nightly 52952571296 passed, including the production
audit and the signature check that had failed once on `semver@5.7.3` (cause not established). The exact release commit
still needs a green CI run and a green latest Nightly.

The completion gates file the professional audit under "mainnet or public launch", but `README.md:88` asks for an
independent security review before any release. Until the owner says otherwise, RR-11 blocks the beta.

## Extra mainnet blockers, in priority order

| ID | Blocker | Evidence | Severity | Who clears it |
|---|---|---|---|---|
| RR-M1 | No independent audit | `SECURITY.md:3`, `docs/audits/08-completion-gates.md:64` | Blocker | External |
| RR-M2 | Every mainnet is `enabled: false` | `packages/chain-adapters/src/config/chains.ts:48` | Blocker | Owner, then code |
| RR-M3 | No custody, verified deployment or operator rehearsal for real funds | `docs/audits/08-completion-gates.md:58` | Blocker | Owner and external |
| RR-M7 | The policy router can accept a payment to a predicted account never proven deployable. The fund recovery register rates this P0 and says not to enable real-value policy payments before a fix. Policy payments are off by default. Read in the source, not reproduced | `docs/audits/fund-recovery-register-20261203.md`, `packages/contracts/src/GhostPayPolicyRouter.sol:236` | Blocker for real-value policy payments | Code and owner |
| RR-M4 | No licence chosen | `README.md:291`, repository `license: null` | High | Owner |
| RR-M5 | The audit round still has open findings, S3-19, M-01 and M-03 among them | `README.md:103`, `docs/engineering/SECURITY_FINDINGS.md:71`, `docs/audits/05/contracts-core.md:20` | Medium | Code and owner |
| RR-M6 | Other completion gates are open: trusted setup for any verifier that holds value, provider privacy disclosures, current release tool runs, dated chain and feed verification, human review of accessibility, languages, devices and legal scope | `docs/audits/08-completion-gates.md:65` | High | Owner and external |

## Open, not blocking

Payments and recovery:

- Recovery matrix cases E4 and T2b fail, also when run alone. Both pass when only the expectation is updated, so they read
  as out of date tests, not product defects. E4 waits for an "Add verified payment to ledger" click after a restore scan,
  but since #1308 (batch 3) a verified scan takes over the restored record by itself (ADR-0026, "Revalidation"). T2b
  expects the alert text from before batch 2 added a sentence. Fix both before citing the 24 December
  [recovery qualification](../../audits/payment-recovery-qualification-20261224.md) for a release.
- HD-6, medium: a checkout tab left open keeps saying "included in block" after the payment is reorged out (matrix R4a,
  R4b, R5b). The fix is in held draft #1135; #1156 and #1159 also carry the checkout half.
- HD-12, low: a sweep refused by a damaged saved vault doesn't say how to get past it. HD-5, low and timing dependent,
  didn't show in this run.
- Wallet review focus: when the control that opened the review is gone, closing it moves focus to the header's
  `<h1>GhostPay</h1>`. Read, not run. The fix is in held #1135.
- C5-NET-1, low: the same URL as first and second RPC passes as a cross check. S3-19: a reopened invoice offers no Revoke
  when the allowance equals the amount due.
- Fund recovery register: REC-P1-05 (no merchant refund execution) and REC-P1-06 (policy owner key loss) are open.
  REC-P1-04 and P1-07 still read Open there, while the 24 December qualification calls their evidence complete (P1-07
  not closed).

Privacy and network:

- Some Node paths have no `.onion` guard, listed in [Tor compatibility](../../operators/tor-compatibility.md): the
  `pool-sdk` relayer client and `pool-prover` loader without an injected fetch, the viem transports of `pool-relayer`
  (frozen) and `confidential-amounts`, the Foundry shell scripts and two Privacy Pools Sepolia scripts.
- Hidden characters in receipt memos and invoices are narrowed, not closed: reading still accepts variation selectors,
  and issuing still accepts other invisible characters ([ledger](LEDGER.md#batch-12)).
- On a host that sends no CSP header, such as GitHub Pages, network-loaded workers have no CSP.

Full build only (neither view is in the lean beta build), both read in the code and held in #1121 (Q28):

- Solana: a token payment with no SOL at the one-time address is counted as "already swept" although nothing moved.
- TRON: a scan must end at the chain head and cover at most 1000 blocks, so an older payment can't be reached.

Dependencies and builds:

- 8 Dependabot alerts are open, all development scope, none high: `elliptic` (#3, low, no patch), `minimatch` (#51
  medium, #53 and #54 low) and `glob` (#52, #55 and #56 medium, #60 low). `npm audit --omit=dev` found nothing.
- The nginx 1.27 image is pinned by digest, its tag was last built on 2025-06-23, and Dependabot has no docker entry.
- Privacy Pools V1 (#1293) is opt-in and outside the lean beta. A V1 build can't be published as things stand (GPL-3.0
  code inside its SDK, repository `UNLICENSED`, see `docs/qualification/privacy-pools-v1/LICENCES.md`). That SDK also
  bundles an older `ws` that no override reaches.

Product and repository:

- es, ar and ja drafts of the new security strings are unreviewed. The app shows English for them.
- Secret scanning and push protection are disabled on the public repository.
- CodeQL default setup reports `configured` with no languages. The last CodeQL run on `main` was on 2026-12-20 and the
  last one anywhere on 2026-12-21, so no consolidation batch had a CodeQL analysis.
- The repository description says "Get paid on-chain without revealing your wallet". That is more than
  [privacy limits](../../user/privacy-limits.md) says: sweeping to a wallet you use shows the link.

The other follow ups are in the [ledger backlog](LEDGER.md#follow-up-backlog-not-lost-open-unless-marked-fixed).

## Records that are out of date

- `docs/beta/CORE_BETA_COMPLETION_TRACKER.md` still treats #1033 as unmerged and held. It merged on 2026-12-21.
- The recovery qualification says 82 of 82 and lists HD-3, HD-4, HD-7, HD-8, HD-11 and HD-13 as open. The matrix now
  checks the first five strictly and no longer sees HD-13. The fund recovery register rows P1-04 and P1-07 lag it too.
- The "Current product snapshot" in `docs/audits/08-completion-gates.md` is from 2026-11-09.
- Audit 24 L2-I4 reads as deferred, though the second RPC read back is on `main`. The report is generated.
- `docs/audits/03-security-review-client-relayer.md` finding statuses are still not reconciled.
- `docs/threat-model/THREAT_MODEL.md:143` still lists S3-12 as Open and says bidi and zero-width characters are accepted
  in text fields. Invoices now refuse the bidi controls and zero-width characters that finding names. What is still
  accepted is under [open, not blocking](#open-not-blocking).
- `README.md` and `docs/user/privacy-limits.md` don't mention the opt-in Privacy Pools V1 build.

## What the owner must decide or do

1. Arrange an independent security review, and a professional audit before any mainnet step.
2. Protect `main` (required checks, reviews, code owner review, a `v*` tag rule), set reviewers on the `release`
   environment and pin a release signing key.
3. Approve a `release.yml` fix: `solc`, `REQUIRE_ANVIL` only for the workspaces CI runs that way, release public keys and
   a longer time limit. The head of #1156 has all but the time limit (Q8). #1159's form is not a substitute.
4. Pick the chains and the fee recipient (with M-01 and M-03 in mind), verify or disable the rest, put contracts on one
   testnet and sign its manifest.
5. Decide ADR-0029 and a dedicated origin. Finish legal terms, the security contact, incident roles and the licence.
6. Decide the held pull requests: #1134, #1135, #1137, #1139, the workflow ones (#1071, #1103, #1104, #1234, #1330) and
   Solana and TRON (#1121, #1124, #1125, including whether the two fixes in #1121 may land alone). Then answer the other
   [owner questions](DISPOSITIONS.md#owner-questions).
7. Fix repository settings: turn on secret scanning and push protection, check CodeQL, reword the description. Replace
   the expired API key that the scheduled cloud development workflow uses, or stop its schedule (#1330, Q35).
8. Name the release candidate commit. On that one commit, with green CI and Nightly, do the device, wallet, funded testnet
   and private window passes, then authorize publication.

## What was checked and what was not

Checked at `31e91cf65`:

- GitHub, read only: `main`, protection and rulesets, tags, releases, release runs, Dependabot alerts, security settings,
  CodeQL setup and runs, private reporting, scheduled runs and the 48 open pull requests.
- Locally: the release matrix check (66 cells) and the same check on #1127's head; a replay of the `release.yml` `verify`
  run steps, except the tag check, on a clean clone with Foundry 1.8.5 (only the test step failed); the release build
  with `GP_REQUIRE_RELEASE=1` (stops at the matrix gate); and the recovery matrix.
- The full replay, release build and full matrix run were a separate verification pass, and their logs were read for this
  record. The two matrix failures, the two `solc` guard suites (they pass with `SOLC_BIN` set) and the #1127 count were
  run again.

Not checked:

- `release.yml` itself has never run. RR-16 comes from reading the workflow and the validator.
- The tag check step of `verify` was not replayed. `ssh-keygen` was missing for the replay, so 11 release tooling tests
  that need it were skipped, SSH tag and signature checks among them.
- The `release` environment, the Pages API, code scanning alerts and secret scanning alerts: access refused.
- SonarCloud, the nginx image date and Forge tests outside `packages/contracts` were not run or read again.
- Stopped, paused and held work: relayer, Solana and TRON beyond the two points above, RAILGUN, frozen pool packages,
  dormant products.
- Old branches: large ones were sampled. Comparing by reading can miss a behaviour that was rewritten and lost.
- C5R2-BK-1 was not re-run with its fix undone. REC-P1-06, most contract findings (audit 02), most of audit 05 and most
  of audit 24 were not re-checked. No live chain writes were made.
