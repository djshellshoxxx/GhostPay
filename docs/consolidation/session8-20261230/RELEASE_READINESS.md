# Release readiness, after consolidation batch 8

Checked 2026-12-30 (UTC) on `43937dc76` (batch 1), then updated for `6a70ba65e` (batch 2) and `8b0e0c462` (batch 3). A separate read-only check re-ran the blocker evidence on `8b0e0c462`: RR-03 to RR-14 and RR-M1 to RR-M6 still hold. RR-13 rests on an old SonarCloud run (2026-11-07). Batches 4 to 8 changed findings and records below; the blocker evidence was not re-run after `8b0e0c462`. This is a read of the gates and records, checked against code and GitHub. It's not an audit and it authorizes nothing. The excluded products and the paused or frozen work weren't assessed.

## Verdict

| Target | Call | Short version |
|---|---|---|
| Public testnet beta | **NO-GO** | No signing key, testnet contracts, current host, branch protection or independent review |
| Mainnet | **NO-GO** | All of the above, plus no independent audit and mainnets are switched off in code |

## Testnet beta blockers

RR-01 (batch 1 not merged) and RR-02 (red `main`) were cleared on 2026-12-30.

| ID | Blocker | Evidence | Severity | Who clears it |
|---|---|---|---|---|
| RR-03 | `main` has no branch protection and the repo has no rulesets, so no required checks, reviews or `v*` tag rule. The Mythril approval packet assumed protection | REST `branches/main` (`protected:false`), `rulesets` (`[]`); `docs/operators/release-candidate-qualification.md:23`; `docs/audits/MYTHRIL_OWNER_DECISION_PACKET.md:6` | Blocker | Owner |
| RR-04 | No release signing key is pinned, so `release.yml` rejects every tag | `.github/release-signers/allowed_signers` (comments only) | Blocker | Owner |
| RR-05 | No testnet deployment of record, signed manifest or release public key. Payments stay disabled | `deployments/README.md:4`, `apps/web/src/lib/releaseKeys.ts` | Blocker | Owner and external |
| RR-06 | 66 release matrix cells are unverified across the enabled testnets | `node scripts/check-chain-matrix.mjs --release` exits 1 | Blocker | External evidence, or owner disables chains |
| RR-07 | No current host. A build with no manifests was deployed to `github.io` on 2026-11-28; the URL now returns 404. The shared origin question (GP-PAGES-01) is undecided | [Pages run](https://github.com/djshellshoxxx/GhostPay/actions/runs/46140248213), `docs/engineering/SECURITY_FINDINGS.md:16`, `README.md:277` | Blocker | Owner |
| RR-08 | Legal review, terms and privacy notice not done | `README.md:284` | High | Owner and external |
| RR-09 | Real device, third-party or hardware wallet, funded testnet, and Firefox and Tor Browser private window results are still required. The mobile and Tor workflows pass, but on emulated engines and local fixtures | `docs/beta/CORE_BETA_COMPLETION_TRACKER.md:33`, `docs/operators/release-candidate-qualification.md:30`, `docs/audits/08-completion-gates.md:60` | High | External and owner |
| RR-10 | Security contact and response targets are still placeholders | `SECURITY.md:8` | Medium | Owner |
| RR-11 | A release needs an independent security review. None exists; AI and self review don't count | `README.md:86`, `SECURITY.md:3` | Blocker | External |
| RR-12 | ADR-0029 (static Pages beta) is still Proposed, and a release needs the owner's separate publication authorization | `docs/adr/ADR-0029-github-pages-static-beta.md:3`, `docs/pages/README.md:166`, `README.md:84` | Blocker | Owner |
| RR-13 | README records SonarCloud rating D as unresolved, with no accepted Security Rating A. Not re-checked here | `README.md:83` | High | Owner |
| RR-14 | Fee recipient not chosen. No deployer or fee-recipient custody, independent RPC arrangement or operator rehearsal on record | `docs/audits/08-completion-gates.md:58`, `README.md:282` | Blocker | Owner |

## Extra mainnet blockers

| ID | Blocker | Evidence | Severity | Who clears it |
|---|---|---|---|---|
| RR-M1 | No independent audit | `SECURITY.md:3`, `docs/audits/08-completion-gates.md:62` | Blocker | External |
| RR-M2 | Every mainnet is `enabled: false` | `packages/chain-adapters/src/config/chains.ts:48` | Blocker | Owner, then code |
| RR-M3 | No custody, verified deployment or operator rehearsal for real funds | `docs/audits/08-completion-gates.md:56` | Blocker | Owner and external |
| RR-M4 | No licence chosen | `README.md:287`, repo API `license:null` | High | Owner |
| RR-M5 | README says the audit round still has open findings. S3-19 is one still recorded open | `README.md:101`, `docs/engineering/SECURITY_FINDINGS.md:71` | Medium | Code and owner |
| RR-M6 | Other completion gates are open: trusted setup for any verifier that holds value, provider privacy disclosures fixed or accepted, current release tool runs, dated chain and feed verification, and human review of accessibility, languages, devices and legal scope | `docs/audits/08-completion-gates.md:65` | High | Owner and external |

The completion gate files the professional audit under "mainnet or public launch", but `README.md:86` requires an independent security review for release. Until the owner says otherwise, RR-11 blocks the beta.

## Not blocking, worth tracking

- C5-NET-1 is still open in code: saving the same URL as first and second RPC isn't refused (`apps/web/src/views/Settings.tsx:197`, `apps/web/src/AppShell.tsx:547`). Low. The fix waits on the owner's call on #1139.
- `npm audit` reports a low `elliptic` advisory with no patched version. It's dev only, through `hardhat` in `confidential-contracts`. The owner can accept it.
- Full `npm audit` showed a high `parse5` advisory, dev only through `jsdom`. Batch 2 bumped it. A moderate `minimatch` advisory, also dev only, remains. `npm audit --omit=dev` finds 0.
- Batch 2 merged fixes for the scan network check (#1297), the direct sweep review (#1298) and the second RPC after
  direct consent (#1299, #1302).
- `ts-test (web)` was close to its 30 minute limit and slow runners cut it off. #1311 (batch 3) moved more key
  derivation tests out of the coverage pass.
- HD-1 (a saved payment marked invalidated when the RPC changes chain during a reorg check) was still open on
  `8b0e0c462`, although the recovery qualification record said it was fixed. #1325 (batch 5) closes it. What is left:
  one RPC behind a mixed or flapping pool can still answer a block read from another chain and the chain id from the
  right one, and records already invalidated stay invalidated. A second RPC guards against the first.
- From batch 3, closed by #1329 (batch 6): with one RPC whose route moved to another chain and back, a replayed page
  could leave empty results cached, so later resumes passed over a payment. With the optional indexer source, its
  operator can now tell that the resume window holds a saved payment.
- HD-6, medium, open: a checkout tab left open keeps saying "included in block" after the payment is reorged out
  (`apps/web/src/views/Pay.tsx`). Known to the reorg test matrix. A fix is proposed in draft #1135, which waits on the
  owner's decision.
- Fixed in batch 6 (#1322 and a follow-up): the relayer no longer follows ERC-3668 `OffchainLookup` reverts or HTTP
  redirects from an RPC; a misspelt `GHOSTPAY_TOR_*` variable is refused; `NODE_TLS_REJECT_UNAUTHORIZED=0` no longer
  disables certificate checks over Tor; more Node fetch paths refuse `.onion`; two unused scan sources report
  contradicting records; a full rate limit table no longer leaves one shared bucket.
- Fixed in batch 8: the SDK merchant client refuses redirects (#1314); six more paths keep `.onion` names out of local
  DNS, among them the Bitcoin payjoin v1 sender, whose URL comes from the payee (#1335); hidden tag characters in
  receipt memos are limited to the three recommended flags, and calldata, nesting and response sizes are capped
  (#1315, #1314).
- Still open, low to medium: the frozen `pool-relayer` follows both redirects and `OffchainLookup`; a few paths have
  no `.onion` guard (listed in `docs/operators/tor-compatibility.md`); receipt memos can still carry hidden data in
  variation selectors, and the invoice schema accepts several invisible characters, which the web flags;
  `@0xbow/privacy-pools-core-sdk` bundles an older `ws` that no override reaches (Privacy Pools module, disabled by
  default).
- #1293 (Privacy Pools V1: opt-in, disabled by default, outside the lean beta) merged on 2026-12-31. This record did
  not assess it.
- Cleared 2026-12-31: a high `ws` advisory published on 2026-12-30 failed the audit gate on every branch. #1336 moved to
  8.23.4, and the next `main` run passed all 27 jobs.
- The scheduled Nightly on `43937dc76` (run 52734205698) failed its dependency signature check
  (`EMISSINGSIGNATUREKEY`, `semver@5.7.3`, a dev dependency). The same lockfile entry passed the day before. Cause not
  established. `npm audit signatures` passed locally later the same day (653 packages), so a failed key fetch is
  likely but unproven; check the next Nightly.
- Secret scanning and push protection are disabled on the public repository (low). Owner setting.

## Records that are out of date

- Brought up to date in batch 8 (#1331): the Mythril gate row, the five C5 rows, the `gh-pages` publication statement in
  `README.md` and the vulnerability reporting row in `SECURITY.md`.
- Still stale: `RELEASE_READINESS_20261126.md:88` on the Mythril gate. C5R2-BK-1, C5R2-PAY-1 and C5-NET-3 weren't
  re-verified.

## What did pass

- On the batch 3 head `b61dbb34c` (same tree as `8b0e0c462`): 41 checks passed, 3 deploy or release jobs skipped, 1
  neutral, none failing. One Tor Browser job needed its one re-run. The `main` run after this merge (52796879826) later passed
  all 27 jobs.
- On the batch 2 head `9c80c59a5` (same tree as `6a70ba65e`): 40 checks passed, 3 deploy or release jobs skipped, 1
  neutral, none failed. The macOS P13 Chrome job did not run (no runner). The `main` run after this merge had not
  finished when this was written.
- On `main` `43937dc76`: all 29 push checks passed (the scheduled Nightly on the same commit did not), the first green `main` run since the web test timeouts.
- On pull request head `a2aab777d` (same tree as `43937dc76`): 43 checks passed, 3 deploy or release jobs skipped, 1
  neutral. That includes CI with all web tests, both e2e profiles, contracts, Mythril, Pages, beta acceptance, hosting
  kit, integration, CLI operator, mobile engines and Tor compatibility.
- Run locally during batch 1, before the last test-only commit: build, typecheck, lint, the affected unit suites, node
  script tests, secret scan, action pin check, package map check, offline recovery and privacy retention checks. One
  node test needed Foundry on `PATH`. See #1296 for the exact counts.

## Not verified

- `release` environment reviewers and the Pages API: access was refused.
- Other repository security settings aren't covered here.
- Forge tests weren't run locally. No live chain writes were made.

## Shortest path to a beta GO

Accept ADR-0029, arrange the independent review, turn on branch protection and a tag rule, pin the signing key, choose
the fee recipient and a dedicated origin, finish legal terms and the security contact, deploy and sign one testnet
(disable the rest), then do the manual passes on that exact commit and authorize publication.
