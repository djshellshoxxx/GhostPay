# GP-RAILGUN-01 owner decisions

Status: decision register for the owner. Nothing in this file approves, activates or merges anything. RAILGUN stays
disabled by default and limited to the local chain 31337 until the owner decides the items below.
Date: 2026-12-31. First version: 2026-12-16.

## Open decisions at a glance

The column "Recommended" is the advice of the lane that built this. It is not a decision, and nothing below is accepted.
"Closed until then" says what stays impossible or must not be done while the question is open. The section of each id
has the facts and what each choice changes, and it repeats the recommended choice at its end. OD-01 and OD-26 are
resolved and are not in this table.

| ID | What the owner has to choose | Recommended | Closed until then |
|---|---|---|---|
| OD-09 | Accept ADR-0032 with the exception from ADR-0004 for `poseidon-lite` and `@scure/base`? | A: accept it for this one package | merge |
| OD-22 | How are npm advisories of the harness and the runtime handled? | A: no Dependabot, a written triage at each qualification | merge |
| OD-25 | May four packages enter the dependency closure of the web app? | A: accept all four, because only views that are off by default use them | merge |
| OD-23 | May the work be merged, and when? | A: keep the draft until the points above, and the ratification of the ids in Appendix C are done | merge |
| OD-24 | May the bundle scan accept two words in the one RAILGUN chunk, and may the default bundle hold the texts of the view? | A: accept both as built | use of a build with the RAILGUN flag outside of tests |
| OD-21 | Confirm that a new test replaces the old gate that forbade the settlement packages in the app | confirm | nothing |
| OD-03 | May GPL and unlicensed parts be given to anyone? May CI build the runtime? May the 01x02 key stay committed? | A: builds for tests only, on a developer machine and inside a CI job. Keep the three copies of the key until counsel has answered, and add no fourth | publication of the runtime, activation |
| OD-18 | May a user spend again after the payment records were lost? Does the RAILGUN backup stay a file of its own? How deep is final? | Lost records: A, keep spends closed for now. Backup: A, keep the file. Finality: B, the finalized block, before any use of Sepolia | spending from a restored wallet, activation |
| OD-27 | What happens to a token approval that a stopped deposit leaves behind? | A for local tests; B, a way to take it back, before any public network | activation |
| OD-14 | Which answers of the user are enough to give up a payment or to pay again? | A: keep the rules as built, and let somebody outside of the project read the texts | activation |
| OD-02 | Accept BN254, wait for upstream, or reject RAILGUN? | B: wait | activation |
| OD-04 | Which audit and setup evidence is needed? | A: a professional report for the deployed code and a verified setup transcript | activation |
| OD-05 | Does GhostPay take a fee here? | A: none during tests | activation |
| OD-06 | Approve the Sepolia pins? Allow a transaction on Sepolia? | C: local chain only. Before a change, run the tests against the code that is deployed there (B) | every transaction on Sepolia, activation |
| OD-07 | Which POI node, and is "the wallet engine says so" enough? | A: no default node, and say who asserts the status | spends on Sepolia, activation |
| OD-08 | Which test asset? | C: none until OD-06 is decided | every use of Sepolia, activation |
| OD-10 | Where may the page policy that the SDK needs apply? | C: on a loopback address only. For a hosted use a separate origin | hosted use, activation |
| OD-11 | May recovery words and proof data go to the runtime worker? | C: accept this one worker, and name it in the security invariant | activation |
| OD-12 | Is the encryption on the device good enough? | A: accept it for tests with synthetic assets | activation |
| OD-13 | Who signs an approval, and with which key? | B: a signed record with an offline release key | every chain other than 31337, activation |
| OD-15 | Is "included on the chain" enough, or must the payee confirm? | A: included, and never the word "paid" | activation |
| OD-16 | Is it acceptable that the RAILGUN owner can change fees and code? | A with B: tell the user, and read the fee again before the signature | activation |
| OD-17 | Which third parties may the app contact? | A: own wallet submits, no relayer, no indexer | use of Sepolia, activation |
| OD-19 | On what basis is the SDK trusted? | A: exact tarballs, with the checks of the app. The three SDK packages match their source tags; their dependencies were not compared | activation |
| OD-20 | Which browsers must be tested? | A for tests. B, Firefox, Safari and real phones, before activation | activation |

---

## Baseline and how to read this

- Code described here is commit `c86102383` on `nodata/admiring-newton-o2ftw0` (lane GP-1230-S8-RAILGUN in
  `docs/ai/ACTIVE_WORK.md`). Read a cited line with `git show c86102383:<path>`. The app view and its payment flow are
  in that commit. `apps/web/src/App.tsx` loads the view only behind the literal build flag.
- History: the work started in draft PR #1013 (head `57f4ac19`). That PR was closed on 2026-12-24 without a merge. Its
  commits came into this branch through the merge `ae86c69c0`, so all R1 commits named below are ancestors of
  `c86102383`. R1 was merged there as `48938cc4`. The current pull request is draft #1294, not merged (both states read
  with `gh api repos/{owner}/{repo}/pulls/<n>` on 2026-12-30 and again on 2026-12-31).
- After R1 there were five more review and fix rounds (pass 2 to pass 6), the new runtime, storage and app gates, the
  app view, its browser specs and a workflow. Their findings, commits and tests are in `AUDIT.md` sections 5, 6, 8, 9
  and 10.
- Status words for findings:
  - **FIXED**: changed in code; the commit and the test file that names the finding are given (Appendix A).
  - **ACCEPTED-RESIDUAL**: a remaining gap that a worker recorded under an id. It needs owner confirmation.
  - **OWNER DECISION**: a conservative default was chosen and recorded as an open owner question.
  - **OPEN**: waits for an owner decision. Nobody has accepted it.
- Each status comes from the worker reports and was then checked against the code. Where a report and the code differ,
  this file follows the code and says so.
- Test counts are those of a named run on a named commit (`EVIDENCE.md` section 10). Results that need a run on the
  final code or CI are in section 10.4 there.
- Each decision lists: the question, the facts, the default that is implemented now (marked **current**), the options
  and their consequences, the ids it must ratify, and what it blocks (activation, Sepolia testing, merge, or nothing).
  Appendix C maps the `R1-*`, `R2-*`, `R3` and lane decision ids to a decision here.

Source shorthand:

| Key | Source |
|---|---|
| repo `path:line` | file at `c86102383` |
| `sp:` / `rg:` | `packages/settlement-provider/src/` / `packages/settlement-railgun/src/` |
| `rt:` | `tools/railgun-runtime/` |
| `sp-dev:n` / `rg-dev:n` / `h-dev:n` | line n of `packages/settlement-provider/DEVIATIONS.md` / `packages/settlement-railgun/DEVIATIONS.md` / `tools/railgun-qualification/DEVIATIONS.md` |
| `rg-readme:n` / `rec-readme:n` | line n of `packages/settlement-railgun/README.md` / `packages/settlement-railgun/src/recovery/README.md` |
| `NOTICE.md:n` / `SKILL.md:n` | line n of `tools/railgun-qualification/NOTICE.md` / `.claude/skills/ghostpay-security-invariants/SKILL.md` |
| `ev:` / `sev` / `bev` | `tools/railgun-qualification/evidence/` / `tools/railgun-qualification/sepolia/evidence/sepolia-verification.json` / `tools/railgun-qualification/browser/evidence/browser-perf.json`, with the JSON key. `local-e2e.json`, `port-e2e.json` and `recovery-e2e.json` were made again on `ba52f807b` (2026-12-31) and name that commit in `base`. The two files with `2026-12-30` in their name are from that day, the others from 2026-12-16. |
| `REV3 Dn` | GP-CS-001 rev3, `git show 0799da94:docs/ai/GP-CS-001-OWNER-DECISIONS-REV3.md` (D1 line 7, D2 8, D4 10, D5 11, D6 12, D7 13, D8 14, closing line 19) |
| `SCOPE-1215:n` | owner scope note 2026-12-15, `docs/ai/OWNER_SCOPE_20261215_PPV2_HOLD.md` line n (merged with PR #1008 on 2026-12-21) |
| `SCOPE-1230` | owner instruction of 2026-12-30 (RAILGUN), `docs/ai/OWNER_SCOPE_20261230_RAILGUN.md` |
| `MISSION §n` | owner mission 2026-12-16 (not committed; quoted where used) |
| `W6 <id>` | first review finding (pass 1, separate agents of the same project) and verifier verdict, `docs/qualification/gp-railgun-01/sources/w6/w6-result.json`. Verifier severity is used. |
| `W1`, `W1a`, `W1b`, `W1c`, `W2`, `W3`, `W4`, `W5`, `CF` | worker reports in `docs/qualification/gp-railgun-01/sources/reports/`: phase1-1 (W1 research), phase1-3 (W1a SDK), phase1-4 (W1b Sepolia/BN254), phase2b-1 (W1c port E2E), phase1-2 (W2), phase2a-2 (W3), phase2a-1 (W4), phase2a-3 (W5), coordinator-facts (CF) |
| `R1` | remediation brief `docs/qualification/gp-railgun-01/sources/REMEDIATION.md` (the plan) |
| `rep:<file>` | R1 worker reports in `docs/qualification/gp-railgun-01/sources/reports/`: `r1-a.md`, `r1-b.md`, `r1-c.md`, `r1b-integ.md`, `r1b-f.md`, `r1b-d.md` (what was implemented) |

The reports of passes 2 to 6 are session files and are not committed. `AUDIT.md` sections 5, 6 and 8 to 10 hold their
finding ids, and the tests carry the ids in their names.

## Summary of the current state

| ID | Decision | Blocks | Current default |
|---|---|---|---|
| OD-01 | Which owner instruction governs RAILGUN work | nothing | **Resolved** by the owner's instruction of 2026-12-30: development approved, testnet only, off by default |
| OD-02 | GP-CS-001 D1 BN254: accept, wait or reject; D1 wording | activation | wait (activation blocked) |
| OD-03 | D7 licences (GPL-3.0 prover and engine circomlibjs, LGPL web3, UNLICENSED contracts, unlicensed circuits); distribution of the runtime bundle | activation, any publication of the runtime | SDK only in the harness and the isolated runtime. The runtime is built on a developer machine or inside a job of the RAILGUN workflow, and never published or kept |
| OD-04 | Audit and trusted-setup evidence required | activation | no audit claim; ten upstream reports read for scope, none covers the deployed or the pinned version |
| OD-05 | D5 GhostPay service fee in RAILGUN flows | activation | disclosed as exact 0, not applied |
| OD-06 | Sepolia deployment approval, contract provenance, permission to send testnet transactions | Sepolia testing, activation | candidate pinned as `testnet-candidate` (cannot activate), read-only |
| OD-07 | POI node choice and POI trust residual | Sepolia testing, activation | no node; engine-asserted status checked against pinned list keys and a 600 s refresh |
| OD-08 | Approved test asset (Sepolia USDC candidate; synthetic 18-decimal token locally) | Sepolia testing, activation | none approved |
| OD-09 | ADR-0004 exception for poseidon-lite 0.3.0 and @scure/base 1.2.6 | merge | **OPEN**: ADR-0032 asks for the exception and is Proposed, not accepted |
| OD-10 | Page policy for WebAssembly and `blob:` workers | activation, hosted use | app policy unchanged; the runtime page has its own policy, on a loopback address only |
| OD-11 | ADR: witness and circuit inputs in Web Workers | activation | prover runs single-threaded inside the one runtime worker; ADR-0032 Proposed |
| OD-12 | Engine plaintext-at-rest storage and local data protection | activation | worker store and app storage encrypted with WebCrypto; residuals listed |
| OD-13 | Approval-record authentication key and scheme | Sepolia testing, activation | bound record plus injected verifier required off 31337; no scheme, no record issued |
| OD-14 | Abandon path, retry rules; unbroadcast signed tx has no deadline | activation | evidence-gated abandon, separate acknowledgements, intent stays watched, an invoice is paid once per browser vault |
| OD-15 | Delivery semantics: `confirmed` means included, not delivered | activation | included at depth; memo empty |
| OD-16 | Upstream fee governance window | activation | pre-sign fee pin, re-quote at authorize, fee as of a block read before the fees, reconcile flags discrepancies |
| OD-17 | External services and submission modes | Sepolia testing, activation | self-submission only; the runtime contacts only its own origin |
| OD-18 | Recovery policy, lost journal and finality depth | activation | spend blocked after a journal loss, also after the user accepted it, so every restored wallet can only be viewed; backup confirmation at most 90 days old; 12 confirmations off 31337 |
| OD-19 | Upstream SDK provenance and supply-chain posture for a shipped client | activation | exact pins in two private lockfiles; the `.js` and `.json` files of the three SDK packages match their source tags; no signed provenance |
| OD-20 | Browser support matrix and Tor Browser posture | activation | the view was tested in Chromium only; eleven tests of the runtime alone passed in the Firefox and WebKit builds of Playwright, the last time on `ccff4b350` |
| OD-21 | Lean-build guards | nothing now | guards name the packages, the feature folder and the runtime; done in this lane |
| OD-22 | Harness and runtime npm audit and Dependabot policy | merge | `npm ci` documented; the workflow installs both trees; no audit policy |
| OD-23 | Merge authorization | merge | draft PR #1294, not merged |
| OD-24 | Scan-bundle allowance for the opt-in RAILGUN chunk, and the texts in the default bundle | a build with the RAILGUN flag outside of tests | two words allowed in one named chunk, only with the flag and never in a lean or recorded build |
| OD-25 | Four packages that enter the web closure | merge | listed as pending in `scripts/tests/lean-core-reachability.test.mjs` |
| OD-26 | Exception in the guard for the wallet disclosure | nothing, **resolved** | the guard is the one of `main` again |
| OD-27 | Token approval that a stopped deposit leaves | activation | the view says so and offers no way to take it back |

---

## OD-01 Which owner instruction governs RAILGUN work

**Resolved on 2026-12-30.** The owner's request of that date is about RAILGUN and approves the work on this branch. It is
recorded in `docs/ai/OWNER_SCOPE_20261230_RAILGUN.md`, and `AGENTS.md` points to it.

What the instruction keeps in force:
- No new contracts, custom cryptography, backend, broadcaster operation, real funds or mainnet.
- Only reads of public test networks, until the owner explicitly allows transactions there.
- RAILGUN stays off by default, and the BN254, licensing, independent audit and owner activation gates stay.

A broader record of 2026-12-29 on the branch `claude/s6-sup-scope-1229` was written by a session and names more features.
An earlier version of this branch carried it. It was taken out (W6-SHARED-1), because landing it is a separate owner
decision.

What it does not say: it does not accept BN254 (OD-02), a licence (OD-03), a dependency exception (OD-09), a testnet
transaction (OD-06) or an activation. Those stay open below. It lets eligible work be integrated after independent review
and green CI. This lane does not count the branch as eligible yet, because the merge would also decide OD-09, OD-22 and
OD-25, and the instruction answers none of them (OD-23).

History: the 2026-12-15 scope note said "RAILGUN is deferred" (SCOPE-1215:5), and the mission of 2026-12-16 asked for the
work anyway. PR #1008, which records the scope note, was merged on 2026-12-21. The first version of this file asked the
owner which one governs. The options it listed (ratify, stop, or merge only `settlement-provider`) are moot.

Current: RAILGUN is disabled by default in three places. No approval record exists (`sp:activation.ts:45`). The view needs
the build flag `VITE_GHOSTPAY_EXPERIMENTAL_RAILGUN=1` (`railgunView` in `apps/web/src/App.tsx` compares the variable itself).
Lean builds refuse the flag (OD-21).

Blocks: nothing.

## OD-02 GP-CS-001 D1 BN254

Question: Accept the BN254 security level, wait for upstream, or reject RAILGUN? If accept, how is D1 reworded?

Facts:
- The whole stack is Groth16 over BN254: on-chain verifier precompiles, all 54 transaction verification keys and both
  PPOI keys (`BN254.md` section 2; `sev` `verifierParity.summary.curvesInVkeys` = `["bn128"]`,
  `verifierParity.summary.matched` = 54, pinned block 12349130).
- The CFRG draft at commit `8187083d` estimates BN254 at "approximately 100 bits" (`BN254.md` section 3, draft lines 70
  and 943).
- How the 100-bit target-group estimate maps to forgery or privacy-break cost is [UNVERIFIED] (`BN254.md` section 3).
- No upstream curve migration was found on 2026-12-16 or on 2026-12-30. V3 changes the contract layout, not the curve
  (`BN254.md` section 4).
- GhostPay cannot close the gate locally without new contracts, circuits or custom cryptography (`BN254.md` section 5).
- The review rounds and the new runtime did not touch the curve question. ADR-0032 lists it under "Not decided here".

Current: option B in effect. Activation is blocked. The Sepolia candidate pins the official BN254 artifacts
(`rg:deployment.ts:151`).

| Option | Consequence |
|---|---|
| A. Accept BN254 risk, testnet and synthetic first | Does not meet the literal D1 text ("independently verified BN254 security resolution"); D1 must be amended (`BN254.md` section 7). OD-03, OD-04, OD-07 stay open |
| B. Wait for upstream migration (**current**) | No activation; timing outside GhostPay control. Re-check triggers are in `BN254.md` section 7 |
| C. Reject RAILGUN | Archive the work; most other decisions become moot |

Wording amendment (only with option A). Draft for the owner to edit, not approved: "D1 (amended): Evaluate RAILGUN.
Testnet activation may use BN254 (alt_bn128) Groth16, accepting the CFRG draft estimate of about 100-bit security
(draft-irtf-cfrg-pairing-friendly-curves @8187083d) as an explicit owner risk. Mainnet activation stays blocked
pending [an upstream migration to a curve of at least 128-bit security | an independent security argument for the
value at stake]." The rest of D1 ("Audit GhostPay's own proof systems for exposure", REV3 D1) is unchanged.

Recommended by this lane, not decided: B.

Blocks: activation. Does not block default-off code or local tests.

## OD-03 D7 licences

Question: May any GhostPay-shipped client contain or load the GPL-3.0 and LGPL-3.0 code the RAILGUN SDK needs? May the
new runtime bundle be given to anyone? How are the UNLICENSED contracts and unlicensed circuits treated?

Facts:
- Proof generation needs a GPL-3.0 stack: snarkjs 0.7.6, ffjavascript 0.2.63/0.3.0/0.3.1, wasmcurves 0.2.2,
  wasmbuilder, fastfile, r1csfile, @iden3/* (`tools/railgun-qualification/NOTICE.md:26-31`;
  `ev:licences.json` `byLicence["GPL-3.0"]` = 15).
- Engine 9.9.1 requires `@railgun-community/circomlibjs` 0.0.8 (GPL-3.0, no licence file) for key derivation and
  hashing, so any client that runs the engine conveys GPL code (W6 W6S-09; NOTICE.md:26-28).
- web3 1.10.4 and 20 sub-packages are LGPL-3.0, pulled in through that circomlibjs (NOTICE.md:32-33;
  `ev:licences.json` `byLicence["LGPL-3.0"]` = 21).
- **The isolated runtime is a file with this code in it.** `tools/railgun-runtime` builds one worker file that holds
  GPL-3.0 code (`snarkjs`, both `ffjavascript` packages, the circomlibjs fork), LGPL-3.0 code (`web3-utils`) and
  GhostPay `UNLICENSED` code, next to circuit files for which no licence was found
  (`rt:LICENSE-NOTICE.md:3-15`). `dist/` and `.cache/` are ignored by git and must not be uploaded
  (`rt:LICENSE-NOTICE.md:17-22`). Release and Pages checks refuse runtime and circuit files in the site
  (`scripts/release/verify-paused-exclusions.mjs:310-311`, `:358`; tests RT-G01 and WP6-V1 in
  `scripts/tests/release-paused-exclusions.test.mjs`).
- The harness also depends directly on `circomlibjs` 0.1.7 (GPL-3.0) for local Poseidon bytecode
  (`ev:licences.json` `direct`).
- Upstream contracts: `UNLICENSED`, no LICENSE file (NOTICE.md:41-45). Circuits: "No License is provided for any party
  under any circumstances" (`RESEARCH.md` section 2; the README text was read again on 2026-12-30). Artifact licence not
  found [UNVERIFIED] (NOTICE.md:46-48).
- The official 01x02 verification key is committed in `packages/settlement-railgun/src/verifier-kat.ts` (production
  code), `src/fixtures/anvil-capture.json` and `src/runtime/protocol.vectors.json`, and is in the `RailgunView` chunk of
  a build with the RAILGUN flag. Default and lean builds do not hold it. It equals the key that anyone can read from the
  contract. No licence was found for it (W4-GATES-1). `rg:remediation-w4.test.ts` fails when another file of the package
  holds it.
- **CI builds the runtime since `f795348b4`.** Each job of `.github/workflows/railgun-qualification.yml` fetches the
  circuit files for itself, and each job that needs the runtime builds it for itself. The harness job does not need it.
  No artifact, cache or job output holds the build or a circuit file. The lane reads this as a build for tests and not
  as a distribution. That reading is for the owner to confirm.
- GhostPay packages are `private` and `UNLICENSED` (`packages/settlement-railgun/package.json:4-5`).
- No GPL module is a dependency of the packages (W6 W6S-09). The settlement-railgun real-snarkjs test imports snarkjs
  0.7.6 (GPL) from the root lockfile or the harness at test time and runs by default; snarkjs is not a dependency of the
  package (`rg-dev:43`, R1-W6S-05; `84e02a62`).
- W6S-09 status: ACCEPTED-RESIDUAL, kept as a BLOCKER for an owner decision (`rep:r1b-d.md`; NOTICE.md:31).
- REV3 D7: "Prefer commercially permissive dependencies; verify exact licences and audit scope."
  `docs/qualification/gp-cs-01/PROTOCOL.md:25` asks for counsel and owner review before adoption.

Current: the SDK runs only in `tools/railgun-qualification/` and `tools/railgun-runtime/`. Both have their own lockfile,
are not workspaces and are never published. The packages declare no GPL dependency. ADR-0032 (Proposed) says that nothing
in it approves a licence.

| Option | Consequence |
|---|---|
| A. Builds for tests only, on a developer machine or inside a CI job that keeps nothing (**current**; `rt:LICENSE-NOTICE.md:4`) | A hosted GhostPay build cannot run RAILGUN (ADR-0032, "Consequences") |
| A2. As A, but without CI | The workflow has to go, and the real SDK, the runtime and the view are tested by hand only |
| B. Publish the runtime as a separate download under its own licence after counsel review | Legal review needed; GPL obligations apply to that component (not legal advice); the GhostPay glue code in the file is `UNLICENSED` and would need a compatible licence; separate loading and integrity path; interacts with OD-10 and OD-19 |
| C. Release GhostPay, or the relevant part, under a GPL-compatible licence | Licensing change beyond RAILGUN |
| D. Reject (with OD-02 C) | No licence exposure |

Sub-decisions: (i) local anvil deployment of unmodified UNLICENSED contracts for tests is "outside any grant"
(`RESEARCH.md` section 12): accept for tests, or stop; (ii) circuit artifacts: no right to host or redistribute them is
known, so today everyone who builds the runtime fetches them from the upstream IPFS gateway and checks the SHA-256
(`rt:README.md:36`). The same holds for each CI job. A cache of these files in CI would be a copy on a third-party
server and needs a yes here. The 01x02 verification key is the exception, because it is committed: accept the three
copies, or replace the self-test data with a key, proof and signals of an own small Groth16 test circuit (this changes
the pinned check W6-CRYPTO-03) and remove the key from the fixtures; (iii) R1-W6S-05: confirm that the package's
test-time snarkjs import is inside the D7 gate, or move that test to the harness lane (`rg-dev:43`).

Ids to ratify: R1-W6S-05 (`rg-dev:43`); W4-GATES-1 (`rg-dev:131`). W6S-09 stays a blocker (`rep:r1b-d.md`).

Recommended by this lane, not decided: A. Keep the three copies of the key until counsel has answered, and add no
fourth.

Blocks: activation, and any publication of the runtime.

## OD-04 Audit and trusted-setup evidence

Question: What audit and setup evidence must exist before activation?

Facts:
- Upstream audit reports: on 2026-12-16 none could be retrieved. On 2026-12-30 ten PDF reports (2021-04 to 2023-02) were
  downloaded from `https://assets.railgun.org/docs/audits/`. File names, scope, commits and SHA-256 are in `RESEARCH.md`
  section 11. Only the scope, commit and finding-status parts were read.
- Only two of the ten reports (`2021-11-23_Zokyo` and `2022-08-29_Hashcloak`) say that every finding was resolved. The
  others keep findings that are unresolved, acknowledged or marked "Info", or give no fix status. One of them is major:
  ABDK CVF-41, marked "Info" (`RESEARCH.md` section 11.1).
- The newest report on the pool contracts names commit `4385ec73` (2022-11-13). The code on Sepolia matches `4beb117f`,
  which is 90 commits later, with five files in `contracts/logic` changed. The harness pin `36bcf5ed` is 131 commits
  later. The newest report on the circuits names `67cd4ce7` (2022-03-18); the current head is 51 commits later
  (`RESEARCH.md` section 11 has the commands).
- No report was found that names the deployed Sepolia commit, the SDK (wallet, engine), the PPOI circuits, the 7702 relay
  adapter or the trusted setup.
- The trusted-setup transcript link exists; participants and independent verification are [UNVERIFIED] (`RESEARCH.md`
  section 5). Setup is a separate gate from BN254 (`BN254.md` section 3).
- GhostPay side: six review rounds (W6 and pass 2 to pass 6) and a review of each lane were done by AI agents of this
  project. They are internal reviews, not an independent audit (`AUDIT.md`). MISSION §6 says not to approve the
  integration only because upstream is audited.
- REV3 D8: "Preserve all security, testing, professional audit and activation gates."

Current: no "audited" claim; every provider guarantee says "no independent audit is implied" (`rg:disclosures.ts:65`).

| Option | Consequence |
|---|---|
| A. Require a professional audit report matched to the deployed commit plus a verified setup transcript (**current posture**) | Activation waits for documents that were not found |
| B. Accept the older upstream reports for the code they name | The differences up to the deployed commit stay unreviewed; conflicts with REV3 D8 |
| C. Commission an independent external review of the GhostPay adapter, runtime and storage as well | Cost; covers GhostPay code, not upstream |

Recommended by this lane, not decided: A.

Blocks: activation.

## OD-05 D5 GhostPay service fee

Question: Does GhostPay charge its service fee on RAILGUN settlements, and by what mechanism?

Facts:
- REV3 D5 keeps 100-20000 ppm, locked authorization and an atomic confidential fee; basis, rounding and dust are open.
  SCOPE-1215:9 preserves "existing approved fee policy". SCOPE-1230 asks for
  fee disclosure; it names no GhostPay fee for RAILGUN.
- The adapter discloses the `ghostpay-service` component as an exact 0 (`rg:provider.ts:627`) with
  `ghostpayServiceFee: 'not applied (D5 open)'` in the quote data (`rg:provider.ts:648`; `rg-readme:395`;
  `rg:disclosures.ts:22`). Every disclosure must carry that component (`sp:fees.ts:12`).
- A fee recipient may enter only through the deployment manifest (`docs/adr/ADR-LOG.md:25-26`, ADR-0007).
- RAILGUN's own fees: 25 bps shield and unshield on Sepolia (`sev` `deployment.proxy.viaProxy.shieldFee`,
  `.unshieldFee`, pinned block 12349130; read again on 2026-12-30, still 25 and 25), none on private transfers
  (`rg-dev:14`, W3-D8).

Current: option A.

| Option | Consequence |
|---|---|
| A. No GhostPay fee during testnet evaluation (**current**) | Disclosure stays accurate; the RAILGUN fee mechanism stays undecided |
| B. Extra private output note to a GhostPay 0zk address in the same transaction, like the broadcaster fee note (`RESEARCH.md` section 9) | Not designed or tested [UNVERIFIED]; GhostPay, as note recipient, could decrypt each fee note and learn its amount and timing (inference from trial decryption, `RESEARCH.md` section 10); recipient address must come from the manifest; client-side only, so a modified client can omit it (inference) |
| C. Public fee transfer at shield or unshield | Visible on chain and links GhostPay to deposits or withdrawals; not designed [UNVERIFIED] |
| D. No GhostPay fee for RAILGUN | No revenue from this provider |

Recommended by this lane, not decided: A.

Blocks: activation.

## OD-06 Sepolia deployment, contract provenance and testnet transactions

Question: Approve the pinned Sepolia RAILGUN deployment? Re-qualify against the code that actually runs there? Allow
any Sepolia transaction?

Facts:
- Candidate pins: proxy, implementation, both code hashes, fee caps 25 bps, official artifacts, POI required from
  block 5944700, POI list key `efc6dd…9e88`, `minConfirmations` 12, status `testnet-candidate`
  (`rg:deployment.ts:142-164`, key lines `:151-156`).
- Since R1 the candidate cannot activate even with an approval record: off 31337 only a deployment with status
  `owner-approved` activates (`sp:activation.ts:174`). The status is part of the deployment digest an approval must
  name (`rg:deployment.ts:126-130`), so approving the deployment means a new status and a new digest (OD-13).
- The Sepolia implementation matches upstream `4beb117f` (2024-04-15) and `665a08e` (2025-06-05) "MATCH MODULO
  LINKS+METADATA"; it does not match the harness pin `36bcf5ed` (`ev:provenance-sepolia.json` `verdict`,
  `matchingCommit`, `builds`; provenance read at block 12348244). W6 W6S-01 confirms and adds: every selector and
  event the adapter uses is the same in both builds; only the `Action` event differs, and the adapter does not use it.
- W6S-01 is FIXED: `sepolia/verify.mjs` now requires the same address, runtime sha256 and solc as the provenance
  evidence, else `PROVENANCE_MISMATCH` (`tools/railgun-qualification/sepolia/verify.mjs:74-94`; `rep:r1b-d.md` W6S-01
  row, `0d2ce3a2`), and the stale text was corrected in `6867d3e1` (`rg:deployment.ts:134-141`, `rg-readme:546-549`,
  `BN254.md` section 4). The last text gap is closed too (DOC-1, `01d6a70c`): the provider descriptor now says that
  `@36bcf5ed` is the source of the adapter's ABI and checks and that the deployment entries name the deployed
  implementation (`rg:provider.ts:517-519`; `rg:deployment.ts:159`).
- The pins were read again on Sepolia on 2026-12-30 (read-only calls at head 12441075, finalized 12441013): proxy code
  hash, implementation address and code hash, fees and the paused slot still equal the pins. That output is not
  committed. The harness read them once more at blocks 12443161 and 12443162 with the same result; those files are
  committed (`provenance-sepolia-2026-12-30.json`, `sepolia-verification-2026-12-30.json`). The run at block 12349130
  stays the one that this document cites as `sev`.
- All local E2E evidence used `36bcf5ed` (`bev` `upstream.commit`; W1a). The harness runs, the runtime tests and the
  browser specs of the app use the same fixture contracts (`rep:r1b-d.md`; `PRIVACY.md` "How to read this document",
  `fx`; `rt:README.md:24`).
- The runtime and the app support chain 31337 only. The runtime protocol accepts no other chain
  (`rt:src/protocol.mjs:137`, test RT-W04). A Sepolia flow would need new code in the runtime, not only an approval. The
  view has one optional button for Sepolia. It reads the contract facts through the RPC address that is set in the app
  and sends no transaction.
- Governance: proxy admin is a contract `0x3d1171cc…f1ae`; `owner()` is `0x90E1A007…C62d`
  (`sev` `deployment.proxy.admin`, `deployment.proxy.viaProxy.owner`, pinned block 12349130). See OD-16.
- 54/54 on-chain verification keys equal the official artifacts (`sev` `verifierParity.summary.matched`). Activity in
  blocks 12299131 to 12349130: 25 Nullified, 29 Shield, 22 Transact, 18 Unshield events (`sev` `liveness.counts`,
  `liveness.fromBlock`, `liveness.toBlock`).
- No Sepolia transaction was ever sent (`rg-readme:546-549`). The read-only Sepolia runs are listed in
  `INFRASTRUCTURE.md` section 6: W1b (block 12347890), the provenance read (block 12348244), R1 worker D run 1
  (block 12349112, incomplete liveness) and run 2 (block 12349130, the committed `sev`), and one accidental read-only
  run of the old `verify.mjs` (block 12348980; its POI probe was refused by the session egress proxy; evidence set
  aside and now gone) (`rep:r1b-d.md` EVIDENCE and FINDINGS). REV3 closing line and SCOPE-1215:5 authorize no
  live testnet deployment or activation. SCOPE-1230 approves development and allows only reads of
  public test networks until the owner explicitly allows transactions there. This lane sends none.
- Base Sepolia (84532) is on the settlement-provider allowlist (`sp:network.ts:8`) but has no RAILGUN entry in
  shared-models 8.2.3 (`RESEARCH.md` section 3; `rec-readme:426-428`).

Current: candidate pinned as `testnet-candidate`, not approved, cannot activate, read-only access only.

| Option | Consequence |
|---|---|
| A. Approve the candidate as pinned and accept the W6S-01 equivalence argument | Fastest; needs status `owner-approved` and an approval naming the new digest (OD-13); code paths that differ (token blocklist, Shield emit) are not exercised by E2E. Since `909776dda` each deposit quote reads `tokenBlocklist`. The Sepolia proxy answered this view in the committed read (`sev` `tokens`), but the Sepolia source may check the list in another place |
| B. Re-run harness E2E and fixture capture against `4beb117f`/`665a08e` first (W6 W6S-01 remediation) | More work; evidence then matches deployed code |
| C. No Sepolia; local 31337 only (**current**) | No real POI or network data; OD-07 and OD-08 wait |

Also decide: permission to send Sepolia transactions with synthetic keys and testnet funds (funding source not
evaluated [UNVERIFIED]); keep Base Sepolia excluded; whether the upstream 7702 relay adapter, which the pins do not name,
stays excluded.

Recommended by this lane, not decided: C. Before a change of this, do B first: run the tests against the code that is
deployed there.

Blocks: Sepolia testing, activation.

## OD-07 POI node choice and POI trust residual

Question: Which Private POI node is used, and is "POI status as asserted by the local wallet engine" acceptable?

Facts:
- The SDK has no default POI node (`sev` `poi.poiNodeUrlDefaultsInSdk`). Docs name `https://ppoi.fdi.network` as a
  community aggregator example (answered HTTP 200 on 2026-12-16, `RESEARCH.md` section 8) and
  `https://ppoi-agg.horsewithsixlegs.xyz` as a test aggregator "not for production"
  (`sev` `poi.documentedPublicAggregator`).
- On 2026-12-30 `https://ppoi.fdi.network` answered `ppoi_node_status` for Ethereum Sepolia with the pinned list key
  (read once, output not committed). So a live node for Sepolia exists. Who runs it, its terms and its availability are
  [UNVERIFIED].
- The aggregator probe is opt-in since R1 (`--poi-probe`, `tools/railgun-qualification/sepolia/verify.mjs:9-11`, `:38`,
  `:135`) and was not run for the committed file (`sev` `poi.documentedPublicAggregator.probe.run` = false). Earlier
  probes were refused by the session egress proxy ("CONNECT tunnel failed, response 502"; `git show
  96f099b3:tools/railgun-qualification/sepolia/evidence/sepolia-verification.json`
  `poi.documentedPublicAggregator.probe`; `rep:r1b-d.md` FINDINGS for the accidental run), and so was one on 2026-12-30.
  The test aggregator was never reached. Its liveness is [UNVERIFIED].
- POI is required on Sepolia from block 5944700 (`rg:deployment.ts:153`; `RESEARCH.md` section 8). The required list is
  "Chainalysis OFAC Sanctions API" (`RESEARCH.md` section 8); its list key is pinned (`rg:deployment.ts:154`, `:162`).
- The node sees IP, timing and the wallet's blinded commitments; an operator correlating by IP and timing can link
  sender to recipient and deposit to withdrawal (W6 RG-PRIV-01, medium). FIXED in `55d08397` and `10ae1934`: the
  structured disclosure now lists IP address, timing, sender public address, deposit-withdrawal link and
  sender-recipient link for the eligibility service (`rg:disclosures.ts:59`), with matching text (`rg:disclosures.ts:12`).
- Residual R1-W1c-D1 (ACCEPTED-RESIDUAL, `rg-dev:29`): POI status still comes from the engine's balance buckets ("as
  asserted by the RAILGUN engine", `rg:provider.ts:679-687`). R1 adds checks before that: the engine must report exactly
  the pinned list keys, refreshed within 600 s, else eligibility is `unavailable` (`rg:provider.ts:668-678`). A lying
  port is still not detectable (`ev:port-e2e.json` `residuals[0]`, severity medium; run on `ba52f807b`). The
  POI-required path cannot run on 31337, so it is not exercised end to end [UNVERIFIED] (`h-dev:43`, P5;
  `rg-readme:541-545`). The contract does not enforce POI (W1c). An honest engine filters to Spendable when POI is
  required (W6 W6-05 verdict).
- W6-05 / W1c D1b FIXED in `55d08397`: the factory re-runs `validateDeployment` (`rg:provider.ts:484`), which
  requires `poiRequired: true` and pinned list keys on public testnets (`rg:deployment.ts:83`, `:95`).
- REV3 D4 permits external providers "with independent verification". R1 decided not to verify POI proofs in the
  adapter, because that would mean reimplementing the POI protocol (`rg-dev:29`).
- Freshness windows: eligibility 300 s (`rg:provider.ts:491`), POI list refresh 600 s (`rg:provider.ts:134-135`,
  `:492`).

Current: no node configured; on Sepolia eligibility is `unavailable` unless the port reports a reachable node and the
pinned, fresh POI lists (`rg:provider.ts:668-678`). The new runtime has no POI node setting at all, because the engine
requires no POI on chain 31337.

| Option (node) | Consequence |
|---|---|
| A. No default; user supplies a node (**current**) | Sepolia spends unusable until the user knows a node |
| B. GhostPay pins a disclosed default list | GhostPay steers every user's blinded commitments and IP to a named third party; availability depends on it |
| C. User runs an own node | Impractical for most users (inference) |

| Option (residual) | Consequence |
|---|---|
| A. Accept and disclose "asserted by the local wallet engine" with pinned list keys and a refresh limit (**current**, R1-W1c-D1) | Conflicts with the "independent verification" wording of REV3 D4 unless D4 is read to allow it |
| B. Require independent POI evidence | No method found within mission limits; blocks activation indefinitely |

Also decide: the freshness windows (300 s eligibility, 600 s POI refresh); whether the harness `--poi-probe` may ever
contact `ppoi-agg.horsewithsixlegs.xyz` (off by default and not on the allowlist, `rep:r1b-d.md` OWNER DECISIONS 3).

Ids to ratify: R1-W1c-D1 (`rg-dev:29`); harness P5 (`h-dev:43`).

Recommended by this lane, not decided: A for the node and A for the trust question.

Blocks: Sepolia testing (spends), activation.

## OD-08 Approved test asset

Question: Which asset may RAILGUN use on Sepolia, and is the local synthetic token acceptable?

Facts:
- REV3 D2: one approved stablecoin on Ethereum testnet; exact token unapproved.
- No RAILGUN-documented Sepolia stablecoin (`RESEARCH.md` section 4; `sev` `tokens.docsStablecoinForSepolia`).
- Read on Sepolia, both marked "NOT APPROVED": Circle USDC `0x1c7D…7238` (6 decimals, a proxy, RAILGUN blocklist
  false) and WETH `0xfFf9…6B14` (18 decimals) (`sev` `tokens.candidates[*]`).
- Off 31337 an asset needs status `owner-approved` (`sp:network.ts:152`). Since R1 the adapter also refuses an asset
  whose on-chain decimals differ from the policy (`TOKEN_DECIMALS_MISMATCH`, `rg:deployment.ts:213`; `rep:r1-b.md`
  W1c-INFO decimals row).
- Local tests use a synthetic 18-decimal token; a 6-decimal token would need a new contract
  (`ev:port-e2e.json` `token.note`).

Current: no asset approved; local synthetic token only.

| Option | Consequence |
|---|---|
| A. Approve Sepolia USDC | Matches D2; issuer admin powers on Sepolia and test-fund source [UNVERIFIED] |
| B. Approve WETH | RAILGUN-configured wrapped base token, but not a stablecoin: D2 deviation |
| C. None (**current**) | Sepolia unusable |
| Local: accept the 18-decimal synthetic token | Blocks nothing; 6-decimal paths stay untested on chain (W1c UNVERIFIED) |
| Local: authorize a 6-decimal test token on 31337 | A new contract, local only; needs approval under MISSION §5 |

Recommended by this lane, not decided: C.

Blocks: Sepolia testing, activation (local sub-decision: nothing).

## OD-09 ADR-0004 exception for the two hash and encoding libraries

Question: Approve `poseidon-lite` 0.3.0 and `@scure/base` 1.2.6 as runtime dependencies of `settlement-railgun`?

**Status: OPEN.** The request is ADR-0032, `docs/adr/ADR-0032-railgun-provider-and-isolated-runtime.md`. Its status is
"Proposed (2026-12-30). Needs the owner's acceptance." It says: "It is not granted until the owner accepts this record.
Findings W6-CRYPTO-05 and W6S-03 stay open until then." No worker and no reviewer has accepted the exception. Earlier
versions of this file and `rg-dev:45` used the words ACCEPTED-RESIDUAL for these two findings; that was wrong.

Facts:
- `packages/settlement-railgun/package.json:27-28` adds both. ADR-0004 says "No other crypto library" beyond noble
  and viem (`docs/adr/ADR-LOG.md:14-15`).
- Both are MIT, pinned exactly and were already locked at main `d428dffc`, so no new package was downloaded.
  `poseidon-lite` ships no LICENSE file. pool-sdk and pool-circuits already use `poseidon-lite` without an exception
  (W6 W6S-03, W6-CRYPTO-05; both low).
- What they do: `poseidon-lite` recomputes note commitments and nullifiers, `@scure/base` decodes `0zk` addresses, so that
  a wrong answer of the SDK is refused (ADR-0032).
- Known-answer vectors and a field guard refuse r, r+1 and -1 (W6 W6-CRYPTO-05 verdict); `assertPoseidonVectors()`
  runs before any provider exists (`rg-readme:497-500`; `rg:poseidon.ts:28`).
- THIRD_PARTY.md drift is closed: both rows now name `settlement-railgun` (`THIRD_PARTY.md:147`, `:252`), and
  `node docs/tools/third-party-table.mjs --check` prints "THIRD_PARTY.md is up to date" on this head. PR #1011, which
  earlier versions named as the owner of that work, was closed on 2026-12-21 without a merge. The gate is on main now
  (`scripts/tests/third-party-register.test.mjs`).

Current: dependencies present and disclosed as an owner decision (`rg-dev:10`, W3-D4; `rg-readme:492-507`); ADR-0032
proposed.

| Option | Consequence |
|---|---|
| A. Accept ADR-0032 (exact pins, vectors, only this package) | ADR-0004 gets the exception; W6-CRYPTO-05, W6S-03 and FV-03 can be closed |
| B. Move commitment recomputation behind the injected port | Adapter would no longer recompute commitments; its refusal of recipient swaps and commitment edits (`ev:port-e2e.json` `f.cases["i.recipientSwap"]`, `["iii.commitment"]`, both `RECIPIENT_MISMATCH`) would rest on the port (inference) |
| C. Reuse the pool-sdk Poseidon wrapper | Couples RAILGUN to a frozen Privacy Pools package (MISSION §7 independence) |
| D. Refuse | `settlement-railgun` cannot be merged as it is |

Ids to decide: W6-CRYPTO-05, W6S-03 (`rg-dev:45`), FV-03.

Recommended by this lane, not decided: A.

Blocks: merge.

## OD-10 Page policy for WebAssembly and blob workers

Question: Where may the policy that the RAILGUN SDK needs apply: nowhere, on a loopback address only, or on the hosted
site for one path?

Facts:
- The app page policy has `script-src 'self'` and `worker-src 'self'` (`apps/web/index.html:13`;
  `apps/web/public/_headers:5`; `_headers` does not apply on GitHub Pages, `_headers:1`). It is unchanged, and ADR-0032
  says that it must not change.
- Under that policy the engine cannot start (`bev` `summary.ghostpayCsp.failures[0]`). With `'wasm-unsafe-eval'` alone,
  multi-threaded proofs hang to the 90 s timeout (`bev` `summary.ghostpayCspWasm.failures`). With
  `worker-src 'self' blob:` as well they succeed, main 1264 ms, worker 1461 ms (`bev`
  `summary.ghostpayCspWasmBlob.proofMain`, `.proofWorker`).
- **What is built now (option C):** the SDK runs in a hidden same-origin page with its own policy: `default-src 'none';
  script-src 'self' 'wasm-unsafe-eval'; worker-src blob:; connect-src 'self'; base-uri 'none'; form-action 'none'`
  (`rt:src/csp.mjs:3`). Before anything else the runtime compares the policy that the browser enforces with this text
  and stops with `csp-not-enforced` when it differs (`rt:DEVIATIONS.md:42`, tests RT-W02). The app page itself starts no
  RAILGUN worker and compiles no WebAssembly.
- A worker made from a Blob inherits the policy of its page, also on a host that sends no headers. Both header modes are
  tested in Chromium (RT-W01, RT-W03 in `rt:test/runtime.browser.test.mjs:77`, `:104` and
  `rt:test/runtime.e2e.test.mjs:28`).
- App page and runtime share one origin. The policy limits what the SDK can send. It does not protect against someone
  who can change the files of the host (`rt:README.md:115-116`).
- The worker also shares the stored data of that origin. Guards since `16b151ee3` refuse every database and every lock
  that is not the one of the engine, and remove the other storage functions (W4-RUNTIME-01; `rt:DEVIATIONS.md:49-52`).
  They run in the same realm as the SDK. They are a second layer against faulty SDK code, not a hard boundary, and code
  in the worker can still destroy the engine database. Only a separate origin for the runtime would be a hard boundary.
- W5 hang: FIXED in `55d08397`. Every port call has a watchdog (call 30 s, sync 15 min, prove 10 min, verify 2 min;
  `rg:provider.ts:88`); on timeout the signal is aborted, the journal goes to `failed` and the error is `PORT_TIMEOUT`
  (`rg-dev:42`, R1-W5). In the runtime an abort ends the whole worker, because a worker cannot stop an SDK call
  (`rt:DEVIATIONS.md:54`; test RT-W07/RT-W08). In the harness the SDK call keeps running in the background
  (ACCEPTED-RESIDUAL, `h-dev:41`, P3).
- W5 CSP false positive: FIXED as a new API in `83af3d8a`. `detectRuntimeAsync` compiles and instantiates an empty
  WebAssembly module and can start a blob worker (`sp:runtime.ts:197-206`); a `strict-csp-like` profile pins the case
  (`sp:runtime.ts:244-250`). The synchronous `detectRuntime` still reports WebAssembly as available under such a CSP
  and is documented as a hint (ACCEPTED-RESIDUAL, `sp-dev:42`, R1-W5). The UI counts WebAssembly and workers as
  supported only after the active probe (`rg:ui-model.ts:20-21`, R1-F-RUNTIME).

Current: app policy unchanged. The runtime page runs only from the loopback server `127.0.0.1:4310` or a local copy
(`rt:README.md`, "Use it with the web app on your computer"). Nothing is hosted.

| Option | Consequence |
|---|---|
| A. No RAILGUN in any hosted build | The runtime stays a local tool |
| B. Add both directives to the app page | Any same-origin script may compile WebAssembly and start blob: workers (inference); weakens the whole app's policy. Refused by ADR-0032 |
| C. Own page with its own policy, loopback only (**current**, ADR-0032 Proposed) | Works without a change of the app policy |
| D. C on the hosted site: a header rule for the runtime path and `'wasm-unsafe-eval'` in that one document | Needs OD-03 (the files contain GPL-3.0 code) and a host that can send headers per path, or reliance on the policy inside the page. The SDK then shares the origin with all stored data of the app |
| E. The runtime on an origin of its own | Needs OD-03, a second host name and a new message boundary between two origins. Not built. The only choice here that the browser enforces against code in the worker |

Also decide: the watchdog defaults (configurable 1 ms to 1 h, `rg-dev:42`).

Ids to ratify: R1-W5 (both: `rg-dev:42`, `sp-dev:42`); R1-F-RUNTIME (`rg:ui-model.ts:20-21`); W4-RUNTIME-01
(`rt:DEVIATIONS.md:49-52`); harness P3 (`h-dev:41`); the WP2 rows of the runtime (named in OD-19).

Recommended by this lane, not decided: C. For a hosted use E, a separate origin for the runtime.

Blocks: activation, hosted use.

## OD-11 ADR: witness data and recovery words in a Web Worker

Question: May secret-derived proving data (witness, circuit inputs) and the recovery words be handed to a Web Worker?

Facts:
- GhostPay invariant: secrets are never posted "to a worker beyond the documented scan hand-off"
  (`.claude/skills/ghostpay-security-invariants/SKILL.md:22-23`).
- **Witness data stays in one worker.** The runtime calls the prover with `singleThread: true` (`rt:src/prover.mjs:4`),
  so it posts no witness to other workers. The page policy and the guards refuse nested workers (`rt:DEVIATIONS.md:57`;
  test RT-W09). Without that option snarkjs 0.7.6 posts the full witness to its own workers
  (`src/groth16_prove.js:85-97`; `snarkjs/node_modules/ffjavascript/src/threadman.js:186`; W5 finding 3; W6-CRYPTO-08).
- **Recovery words and a store key cross into the worker.** The app page sends the 32-byte store key at `boot`, and the
  words for `wallet.import` and `wallet.derive`; the worker returns the words once from `wallet.create`
  (`rt:src/protocol.mjs:137-142`). A script in the app page can read them at these moments (`rt:README.md:3-6`). The
  words exist as text in the worker while a wallet is made, imported or derived (`rt:DEVIATIONS.md:53`). No key and no
  words cross `RailgunEnginePort`.
- This is a second hand-off next to the scan worker. ADR-0032 describes the boundary but does not name the invariant. The
  invariant text is not changed.
- Time: a proof takes about 3 to 10 seconds on a 4-core machine (`rt:README.md:112`). It does not block the app page,
  because it runs in the worker. The harness measured the same circuit at 1169 ms (main thread, many workers), 1236 ms
  (own worker) and 2776 ms (single thread, page frozen); 18,805 ms at 6x CPU emulation (`bev`
  `summary.baseline.proofMain`, `.proofWorker`, `.proofMainSingleThread`,
  `summary.throttle6Mobile.proofMainSingleThread`). The two sets were measured with different code and machines. No
  physical phone was tested (`notTested.physicalMobile`).

Current: option C is implemented for local use. ADR-0032 is Proposed.

| Option | Consequence |
|---|---|
| A. ADR allowing the multi-threaded prover | Faster; more workers join the secret boundary |
| B. Single thread in the app page | Page blocked during each proof: up to 2,609 ms on desktop and 17,112 ms at 6x emulation (`bev` `summary.baseline.proofMainSingleThread.maxHeartbeatGapMs`, `summary.throttle6Mobile.proofMainSingleThread.maxHeartbeatGapMs`); needs OD-10 B |
| C. One own worker, single thread inside (**current**) | Slower proof, page stays usable; the owner must accept the hand-off of words and store key and add it to the invariant |
| D. Refuse | No in-product prover |

Ids to ratify: the WP2 rows of the runtime (named in OD-19).

Recommended by this lane, not decided: C.

Blocks: activation.

## OD-12 Engine plaintext-at-rest storage and local data protection

Question: Is the way local RAILGUN data is now protected at rest acceptable?

Facts:
- Upstream: engine 9.9.1 encrypts only the wallet record; decrypted notes (value, random, counterparties, memo,
  nullifier, POI data) are stored as plain msgpack (`RESEARCH.md` section 10; `rec-readme:404-409`;
  `rg:recovery/requirements.ts:39-42`).
- **Engine store (new).** The runtime worker gives the SDK an in-memory database and writes only AES-GCM records and a
  sealed manifest to IndexedDB. The keys come from the 32-byte store key by HKDF (`rt:src/store.mjs:1`, `:34-41`). A
  changed, removed or added record gives `store-corrupt` before the SDK starts (test RT-W05). Limits: a complete older
  copy opens (D2), sizes, counts and write times are visible (D3), seed text and notes are readable in the worker while
  it runs (D4), another page can delete the database (D5), and a proof runs without a connection to it (D6)
  (`rt:DEVIATIONS.md:26-31`).
- **App store (new).** Wallet profile, journal, inventory, restore sessions and invoice links are in the IndexedDB
  database `ghostpay-railgun`, encrypted with AES-GCM. The store key of the runtime is derived from the root key of this
  vault. The recovery words are not in it. The root key is wrapped with a key made from a passphrase of at least 10
  characters (PBKDF2-SHA256, 600,000 iterations; `apps/web/src/features/railgun/storage/keys.ts:29-30`, `:61-66`). Tests
  RT-S01 to RT-S12, WP3-V1 to WP3-V11 and W5-LEADS-3 are in `apps/web/src/features/railgun/storage/*.test.ts`.
- Known limits of the app store (`apps/web/DEVIATIONS.md`, "RAILGUN app storage"): someone who copies the database or a
  backup file can guess a weak passphrase offline; an older copy of the database is noticed through a counter in
  localStorage, but a copy of the whole browser profile holds the older counter too; the backup file contains the key of
  the payment tags; it was checked in Chromium only, by six committed specs (RT-S07 to RT-S09 and RT-S13 to RT-S15,
  OD-20).
- Stop of a page or of the browser: a page that is killed at a write of a payment or of an import opens again without a
  second payment (RT-S13, RT-S14). A stop of the **whole browser** is weaker, because the browser can write the counter
  in localStorage up to a minute after the database. An import is still noticed after it (W5-LEADS-3). An older copy of
  the database of an existing wallet is then not noticed when the app wrote to it right before the stop. This is open
  and was not tried in a browser.
- EP-VAULT-1 (MUST) says that notes and secrets are stored only through `@ghostpay/secret-box`
  (`docs/remote/privacy-specs/external-pools.md:234`). Both new stores use WebCrypto directly and do not use that package.
  The rule was written for `external-pools`; whether it binds these stores is part of this decision.
- W6 RG-PRIV-02 (low): ACCEPTED-RESIDUAL R1-RG-PRIV-02. Every guarantee carries the at-rest text
  (`rg:disclosures.ts:26`, `:67`) and a structured `atRest` list per operation (`rg:disclosures.ts:32-45`;
  R1-INT-RG-PRIV-02, `rg-dev:58`, `sp-dev:52`). The port contract requires an encrypting or in-memory store
  (`rg-dev:40`); the runtime meets it. The adapter cannot see which store is used, so the text stays unconditional. The
  UI shows `atRest` as its own "kept on this device" section with its own acknowledgement (`rg:ui-model.ts:13-16`).
- The settlement-provider `Observer` type was not widened; `atRest` is a separate field. Widening it is an open owner
  decision (`sp-dev:52`, R1-INT-RG-PRIV-02).
- Harness: the engine store must be `memdown` (`0d2ce3a2`; `h-dev:39`, P1; `ev:port-e2e.json` `engineDb`). The browser
  measurement harness still uses level-js (`tools/railgun-qualification/browser/src/entry.mjs:8`, `:186`). The runtime
  does not use level-js.
- Journal sealing is caller-supplied (`rg-dev:19`, W3-D13). `seal`/`open` receive a context (intent digest, version,
  state) to bind as associated data (`rg:provider.ts:47-54`, `:112-113`; W6 RG-INFO-01 FIXED in `55d08397`). The app
  vault supplies a real AES-GCM sealer. The harness test sealer binds the context but is NOT encryption (`h-dev:44`,
  P6).
- The restore session key can be recognised from a public 0zk address (`rec-readme:454-455`; W6 RG-PRIV-03, info).
  ACCEPTED-RESIDUAL R1-RG-PRIV-03 (`rec-readme:468-469`). The app stores sessions encrypted, so the name is not readable
  in its database (test RT-S01).
- Error views never show or copy the error message (`rg:ui-model.ts:24`, R1-F-ERRORS); recovery messages are fixed
  text (W6 RG-PRIV-04 FIXED in `cdf1ddb9`; `rep:r1-c.md`).

Current: options A and B are combined: encrypted app store, encrypted engine store that can be rebuilt by a scan.

| Option | Consequence |
|---|---|
| A. Accept the two WebCrypto stores as built (**current**) | Needs a decision on EP-VAULT-1 and on the limits above; no outside review was done |
| B. Move the app store to `@ghostpay/secret-box` | Meets EP-VAULT-1 to the letter; new work and a format change |
| C. In-memory engine database with a full rescan after every unlock | No notes at rest; Sepolia-size scan time unmeasured (the recovery E2E chain head was block 1250, `ev:recovery-e2e.json` `activity.head`) |

Also decide: a keyed session fingerprint (R1-RG-PRIV-03); widen `Observer` or keep `atRest` separate
(R1-INT-RG-PRIV-02); the passphrase rule; the payment tag key in the backup file (WP3-V2); whether the window after a
stop of the whole browser is acceptable (W5-LEADS-3).

Ids to ratify: R1-RG-PRIV-02 (`rg-dev:40`); R1-INT-RG-PRIV-02 (`rg-dev:58`, `sp-dev:52`); R1-RG-PRIV-03
(`rec-readme:468-469`); R1-F-OBSERVER, R1-F-DEVICE-ACK, R1-F-ERRORS (`rg:ui-model.ts:13-16`, `:24`); harness P1 and P6
(`h-dev:39`, `:44`); runtime D1 to D6 (`rt:DEVIATIONS.md:26-31`); WP3-V2, WP3-V6; W5-LEADS-3
(`apps/web/DEVIATIONS.md`, "RAILGUN app storage").

Recommended by this lane, not decided: A, for tests with synthetic assets.

Blocks: activation.

## OD-13 Approval-record authentication

Question: What key and scheme authenticate the owner approval that enables a provider?

Facts:
- The record is plain data: `{approvalId, scope, chainIds, expiresAt}` plus, since R1, optional `issuedAt`,
  `deploymentDigest`, `providerVersion` and `signature` (`sp:activation.ts:6-30`). Validity is at most 90 days
  (`sp:activation.ts:43`).
- W6-07 and W6S-10 are FIXED for the bound API in `83af3d8a`: `evaluateBoundActivation` requires the three binding
  fields, checks the provider version and the exact deployment digest, accepts off 31337 only deployment status
  `owner-approved`, and off 31337 requires an injected `ApprovalVerifier` over the canonical bytes
  (`sp:activation.ts:154-187`, key lines `:172-176`; `encodeApprovalRecord` `:119`; verifier type `:133`). A throw or
  any result other than `true` refuses.
- The adapter uses the bound check (`rg:provider.ts:831-835`) and computes the digest with `railgunDeploymentDigest`
  (`rg:provider.ts:507`). The digest covers deployment id, chain, addresses, code hashes, fee caps, POI fields, list
  keys, `minConfirmations`, status and artifact pins (`rg:deployment.ts:126-130`). It does not cover the RPC, POI node
  URLs or broadcaster policy, which `sp-dev:37` names as possible digest content (OWNER DECISION R1-W6-07).
- ACCEPTED-RESIDUAL R1-W6S-10: the legacy `evaluateActivation`/`assertActivated` stay unbound and unauthenticated
  for read-only UI status and compatibility (`sp:activation.ts:95-111`; `sp-dev:38`).
- Provider version is `0.3.0` (`rg:provider.ts:36`); approvals for 0.1.0 and 0.2.0 no longer activate (`rg-dev:44`,
  R1-VERSION; `rg-dev:69`, R2-VERSION).
- Off 31337 the UI offers a provider only when `activation.authenticated === true` (`rg:ui-model.ts:19`, R1-F-AUTH).
- The repo has a manifest signature module whose `RELEASE_KEY` is deliberately `undefined` until an offline key is
  generated (`packages/chain-adapters/src/deploymentsSignature.ts:14-19`).
- Web invariant: payment stays disabled without an authenticated manifest (`SKILL.md:24`).
- For local use the loopback tool writes an approval into `railgun-local.json` that is bound to that local deployment
  and chain 31337 (`rt:serve/local-stack.mjs:69-76`; test "local-stack: the config has the agreed form, a valid
  deployment and an approval that is bound to it" in `rt:test/runtime.e2e.test.mjs:215`). It is a test record and
  activates nothing else.

Current: no owner record and no verifier exist, so the provider is disabled everywhere except on a local chain with a
local test record (`sp:activation.ts:45`); off 31337 bound activation is refused without a verifier
(`sp:activation.ts:175-176`).

| Option | Consequence |
|---|---|
| A. Build-time constant in a committed, reviewed release config | Approval equals code review plus release; off 31337 a verifier is still required, so it would check against the committed constant (inference) |
| B. Signed record checked by an injected `ApprovalVerifier` against the pinned release key | Owner must first generate the offline release key and choose the scheme |
| C. No scheme (**current effect**) | Off-31337 activation impossible |

Also decide: who may sign; the maximum validity (90 days today); what goes into the deployment digest (R1-W6-07);
when the legacy unbound API is removed (R1-W6S-10).

Ids to ratify: R1-W6-07 (`sp-dev:37`); R1-W6S-10 (`sp-dev:38`); R1-VERSION (`rg-dev:44`); R2-VERSION (`rg-dev:69`);
R1-F-AUTH (`rg:ui-model.ts:19`).

Recommended by this lane, not decided: B.

Blocks: Sepolia testing through the adapter, activation.

## OD-14 Abandon path and the no-deadline residual

Question: How does an intent leave `submitted` when its transaction never lands, and is the residual acceptable?

Facts:
- Write-ahead rule: `submitted` is saved before anything leaves the device; afterwards the state changes only on
  chain evidence and never becomes `expired` (`sp:lifecycle.ts:17-24`).
- W6-04 (medium) is FIXED with residuals. `submitted -> abandoned` is legal only with chain evidence
  (`sp:lifecycle.ts:32`; `validateAbandonEvidence` `sp:lifecycle.ts:354-391`): no receipt (or, for a spend, its own
  bound reverted receipt), at least `minConfirmations` blocks since submission (at least 12 off 31337), spend
  nullifiers unspent, and the user's acknowledgement that a signed transaction may still land. An intent abandoned
  after submission stays watched; chain evidence can still move it to `included` or `failed`
  (`sp:lifecycle.ts:21-22`, `:37`). Adapter: `abandon` (`rg:provider.ts:1471-1540`; `rg-readme:294-336`). Restore
  reports it as `abandoned-watched`; it does not block spends, but the UI must keep watching (`rec-readme:480-481`);
  the UI shows an abandoned record with unknown `everSubmitted` as still watched (`rg:ui-model.ts:22`). Commits:
  `83af3d8a`, `55d08397`, `cdf1ddb9`, `92b54bb8`/`9aeaccc9`, `10ae1934`.
- A bound reverted spend at depth with unspent nullifiers can be abandoned (`RevertedReplayableAbandonEvidence`,
  R1-INT-W6-04, `sp-dev:53`, `rg-dev:57`). Its proof stays valid, so a retry of the same payment must spend one of the
  same notes in the same tree, and no retry is accepted once those nullifiers are spent (R1-W6-04-RETRY `rg-dev:32`,
  R1-INT-RETRY-TREE `rg-dev:59`). R1-W6-04-REPLAY ("stays pending") is superseded (`rg-dev:31`).
- RAILGUN `shield()` and `transact()` have no deadline (W6 W6-01 verdict; `RailgunSmartWallet.sol:21`, `:97` at
  `36bcf5ed`), and older Merkle roots stay valid (W1a), so a signed or proved transaction can be mined much later.
  ACCEPTED-RESIDUAL R1-W6-04: a retry after abandoning can pay twice (deposits) or race (spends; nullifiers let only
  one spend win) (`sp-dev:34`). For deposits this is explicit: if the old signed shield lands later, both execute
  (R1-W6-04-DEPOSIT, `rg-dev:30`).
- W6-01 (adapter part) FIXED in `55d08397`: activation, expiry and disclosure completeness are re-checked right before
  `submitted` (`recheck`, `rg:provider.ts:863-870`).
- **Three more ways out were added in passes 2 and 3. Each needs its own answer of the user**, and each keeps the record
  watched:
  - R2-REG-08 (`rg-dev:77`): a deposit whose blocks cannot be searched completely can be given up with
    `acknowledgeUnsearched`. Text: "This deposit may already be on chain. If you deposit again, both can go through."
  - R2-NEW-07 (`rg-dev:95`): a deposit of exactly this amount to the same note in another transaction needs
    `acknowledgeMatchingDeposit`. Text: "... If you deposit again, you deposit twice."
  - AB2-R3-02 (`rg-dev:107`): a spend whose notes a final transaction spent, when nobody can tell whether that was this
    payment, needs `acknowledgePossiblyPaid`. Text: "This payment may already have been made. Check with the recipient
    before you pay again." The state is `abandoned`, never `failed`.
- R2-NEW-03 (`rg-dev:91`): a record whose payload cannot be read is rebuilt from the last inventory
  (`reconcile({ previous })`). Without evidence in that inventory it stays blocked for good.
- R2-REG-09 (`rg-dev:78`): a payment that is confirmed can be made again only with `repeatPayment: true`; otherwise it is
  refused as `REPEAT_PAYMENT`. The UI must ask.
- AB2-R3-08 (`rg-dev:111`): a deposit whose own transaction reverted is `failed` and no longer watched when the search is
  complete. A second copy that lands later is not noticed.
- R2-NEW-06 (`rg-dev:94`): records written with the older content encoding v1 are not recognised as the same payment. No
  such journal is known to exist.
- Duplicate guard (W6-09): `intentContentKey` (HMAC-SHA-256 with a wallet secret) and exclusive acquire
  (`sp:journal.ts:27`, `:50`, `:55`; FIXED in `83af3d8a`, passed by the adapter `rg:provider.ts:119-120`).
  ACCEPTED-RESIDUAL R1-W6-09: atomic only as far as the journal port is linearizable; of two racing tabs at most one
  proceeds and both may refuse; a Web Lock would be stricter (`sp-dev:36`). A "different" payment (other amount or
  recipient) from the same notes is not blocked by the content key (`rg-dev:57`).
- A spend whose own transaction reverted and whose nullifiers stay unspent is `unresolved` for restore until it is
  abandoned (`rec-readme:470-475`); an `unresolved` intent blocks spends with no time limit (`rec-readme:441-444`).
- Relayed submission is not enabled (OD-17), so no relayed timeout exists.
- **How far the chain is searched (W4-FUNDS-2, `rg-dev:129`).** Without a transaction hash the search covers the
  `minConfirmations` blocks below the submission block, the first 100,000 blocks from it and, for the spender of used
  notes, up to four more windows. A spend outside of this needs its hash, a start block or a restore. A reorganisation
  deeper than `minConfirmations` (1 block on 31337) is not covered: a deposit that it moved further down counts as not
  found and can be given up although it is on the chain.
- **An invoice is paid once per browser vault (V3-FLOW-1).** When the user gave up the first payment of an invoice, the
  app refuses a payment of the same invoice to another address, because the seller could be paid twice. The check is in
  the vault of this browser. After a deletion or on another device it is gone (`apps/web/DEVIATIONS.md`, "RAILGUN
  view").

Current: evidence-gated abandon; the record stays watched; retries of spends must share a nullifier; a second deposit
after an unproven first one needs the extra acknowledgement; the invoice link of this browser vault stops a second
payment of the same invoice to another address.

| Option | Consequence |
|---|---|
| A. Evidence-gated abandon plus disclosure of the residual (**current**, R1-W6-04) | A signed or broadcaster-held transaction can still land after abandon; reconcile must catch it; a deposit retry can pay twice |
| B. Stricter: no retry at all while the old proof or signed transaction could land (user-side invalidation first: a confirmed same-nonce replacement, or re-spending the same notes) | Not implemented; leaves notes locked until the user spends them another way (`rg-dev:57`, `sp-dev:53`); re-spend path not tested (inference from nullifier design) |
| C. No exit (pre-R1 behaviour) | One stuck intent blocks all RAILGUN spends |

Also decide: a user-acknowledged timeout for relayed submission if C2 is ever enabled (W6 W6-04 remediation); whether a
Web Lock is required around authorization (R1-W6-09; the app vault already takes one per profile, tests RT-S07); a
dropped-transaction rule for intents that stay `unresolved` (`rec-readme:441-444`); the wording of the three questions
above; whether a deposit may be given up at all without a complete search (R2-REG-08), or only after the user names the
transaction; whether the search windows of W4-FUNDS-2 are wide enough.

Ids to ratify: R1-W6-04 (`sp-dev:34`; `rec-readme:480-481`); R1-W6-04-DEPOSIT, R1-W6-04-RETRY (`rg-dev:30`,
`:32`); R1-INT-W6-04 (`sp-dev:53`, `rg-dev:57`); R1-INT-RETRY-TREE (`rg-dev:59`); R1-W6-09 (`sp-dev:36`); R1-F-WATCHED
(`rg:ui-model.ts:22`); R2-REG-02, R2-REG-03 (`rg-dev:71-72`; `sp-dev:62`); R2-REG-08, R2-REG-09, R2-NEW-03, R2-NEW-06,
R2-NEW-07 (`rg-dev:77-78`, `:91`, `:94-95`; `sp-dev:63-68`); AB2-R3-02, AB2-R3-08 (`rg-dev:107`, `:111`; `sp-dev:76`);
UI-MATCHING-DEPOSIT, UI-GIVE-UP, UI-UNKNOWN (`rg-dev:159`, `:162-163`); W4-FUNDS-2 (`rg-dev:129`); the first part of
R1-W6-03 (`rec-readme:470-475`), shared with OD-18.

Recommended by this lane, not decided: A, and let somebody outside of the project read the texts.

Blocks: activation.

## OD-15 Delivery semantics

Question: Is `confirmed` (included at depth) enough, or must the payee confirm receipt before anything says "paid"?

Facts:
- `confirmed` means included and at the pinned depth, not delivered (`rg:provider.ts:173-174`); every guarantee says
  so (`rg:disclosures.ts:25`, `:67`). `reconcile` sets it only for a receipt bound to the intent at the deployment's
  depth (`rg:provider.ts:1328-1466`, `:1364`; binding `:1123-1134`).
- W6-CRYPTO-01 (low) is FIXED in `55d08397` and `10ae1934`: the note memo must be empty and `annotationData` exactly
  62 bytes, else `CALLDATA_INVALID` (`rg:calldata.ts:129-138`); the UI label is "Confirmed on chain" with an
  "included, not delivered" explanation (`rep:r1b-f.md` W6-CRYPTO-01 row).
- Whether the recipient can decrypt is still not checked: that needs the payee's viewing key or EC arithmetic, which
  the package must not implement (`rg-readme:536-540`). Only the prover can bind a wrong ciphertext (W6 PoC:
  third-party edit fails verification).
- A RAILGUN payment does not change the invoice status in GhostPay, and the Pay screen does not know it. The user accepts
  this in the review (`INVOICE_NOTE` in `apps/web/src/features/railgun/flow/payments.ts`). A status for the seller would
  need the acknowledgement of option B.
- ACCEPTED-RESIDUAL R1-W6-CRYPTO-01: no payee acknowledgement is implemented; a payee-side scan acknowledgement is an
  owner/product decision (`rg-dev:33`).

Current: chain-evidence meaning; no "paid" text.

| Option | Consequence |
|---|---|
| A. Accept "included" semantics; UI never says paid or delivered for private transfers (**current**, R1-W6-CRYPTO-01) | Merchant may not see a payment the payer's journal shows as confirmed, if the payer's engine misbehaves |
| B. Require payee-side acknowledgement (payee scan finds the note) | Payee must scan; with no GhostPay backend the acknowledgement channel is undesigned [UNVERIFIED]. The signed payment request of this lane goes from seller to payer only (`packages/settlement-railgun/src/request`) |
| C. Allow only shield and unshield, no third-party private transfers | Removes the main RAILGUN use |

Ids to ratify: R1-W6-CRYPTO-01 (`rg-dev:33`).

Recommended by this lane, not decided: A.

Blocks: activation.

## OD-16 Upstream fee governance window

Question: Is upstream governance control over fees, keys and code between quote and inclusion acceptable?

Facts:
- The upstream owner can raise shield or unshield fees to 50% (`RailgunLogic.sol:141-144` at `36bcf5ed`), set
  verification keys (`Verifier.sol:35-39`) and upgrade or pause the proxy; execution uses the live fee
  (`RailgunLogic.sol:328`) (W6 W6-CRYPTO-04, low). The deployed build `4beb117f` has the same 50% caps
  (`RailgunLogic.sol:138-139`), `setVerificationKey` at `Verifier.sol:35` and the live unshield fee at
  `RailgunLogic.sol:327`. Read from the public repository with `git show 4beb117f:contracts/logic/RailgunLogic.sol`; the
  harness provenance cache that an earlier version named is gone.
- Before signing, the adapter reads both fees and refuses any above the pin (`FEE_ABOVE_PIN`,
  `rg:deployment.ts:210-212`). `authorize` re-quotes after the user's review and refuses if a fee or another bound term
  changed (`QUOTE_CHANGED`, `rg:provider.ts:981-984`, `:855-861`; bound keys `:324`; W6-08 FIXED in `83af3d8a`,
  `55d08397`).
- W6-CRYPTO-04 FIXED in `55d08397` and `10ae1934`: the quote carries `feeAsOfBlock` and a governance caveat
  (`rg:provider.ts:644-650`; text `rg:disclosures.ts:27`), and `reconcile` compares the included fee and net amount and
  reports `fee-discrepancy` (`rg:provider.ts:175`, `:1151-1162`, `:1341`, `:1364-1365`). Without a valid fee block the
  UI says "when quoted"; the caveat is shown either way (`rg:ui-model.ts:23`, R1-F-FEE-BLOCK).
- `feeAsOfBlock` is read before the two fee reads (DOC-2, `01d6a70c`; `rg:deployment.ts:208-211`). The fees are those of
  that block or a later one. The reads are still not pinned to one block.
- ACCEPTED-RESIDUAL R1-W6-CRYPTO-04: a discrepancy is flagged, not prevented; the contract has no max-fee field
  (`rg-dev:36`). Fee arithmetic matches upstream in 120,042 cases (W6 W6-CRYPTO-04).
- Transactions carry no deadline (OD-14). Sepolia governance addresses: OD-06.

| Option | Consequence |
|---|---|
| A. Accept governance trust, disclose it, flag fee mismatches at reconcile (**current**, R1-W6-CRYPTO-04) | Users can pay more than shown if governance acts between the last read and inclusion |
| B. Re-read right before each signature (**current**, re-quote in `authorize`) | Narrows, does not close, the window |
| C. Treat upstream governance as unacceptable | Reject (OD-02 C) |

Current: pre-sign pin and re-quote; disclosure states the fee as of a block with the governance caveat.

Ids to ratify: R1-W6-CRYPTO-04 (`rg-dev:36`); R1-F-FEE-BLOCK (`rg:ui-model.ts:23`).

Recommended by this lane, not decided: A together with B.

Blocks: activation.

## OD-17 External services and submission modes

Question: Which third-party services may RAILGUN depend on, and is relayed submission allowed?

Facts:
- Services of the upstream SDK: the user's RPC; a POI node (OD-07); a hard-coded quick-sync indexer
  (`rail-squid.squids.live`) and a hard-coded IPFS gateway `ipfs-lb.com` (`RESEARCH.md` section 10); for relayed mode,
  Waku service nodes and third-party broadcasters (`RESEARCH.md` sections 6 and 9). Who sees what: `RESEARCH.md` section
  9, `PRIVACY.md` section 9.
- **The runtime of this lane contacts only its own origin** (`connect-src 'self'`, `rt:src/csp.mjs:3`; tests RT-W01). It
  sends chain requests to `/rpc` on the loopback server, which passes them to a local node and refuses every method that
  could send a transaction (`rt:README.md:84-86`). The quick-sync functions are stubbed out, and the build fails when an
  indexer address is in the bundle (`rt:DEVIATIONS.md:11`, S3). Circuit files come from the build folder, not from a
  gateway. No POI node and no broadcaster can be configured. So a configuration without the indexer now exists and is
  tested on chain 31337. On Sepolia it was never run.
- Self-submission makes the public wallet `msg.sender`, linking it to the transaction and, for unshields, to the
  recipient (`RESEARCH.md` section 9; `rg:disclosures.ts:11`).
- RG-PRIV-01 FIXED in `55d08397`: off 31337, spends name the eligibility service, indexer and artifact host
  (`rg:disclosures.ts:48`, `:58-61`).
- W6-02 FIXED for `authorize` in `55d08397`: no port, RPC or broadcaster call before activation, consent and the
  reviewed quote (`rg:provider.ts:968-975`). OWNER DECISION R1-W6-02: `prepare*`, `availability` and
  `checkEligibility` still make read-only RPC, engine and POI-node status calls without consent, and a relayed quote
  reads the broadcaster fee cache only (`rg-dev:38`).
- The UI consent names the union of the capability's external services and every external party in the guarantees,
  the RPC provider included (`rg:ui-model.ts:17-18`, R1-F-CONSENT).
- The structured RPC entry now also names the token, the fee, the amount and the withdrawal recipient that the reads
  before submission show, and the free text says so (DOC-3, `01d6a70c`; `rg:disclosures.ts:52-57`, `:17`). The gas
  estimate and the simulation send the unsigned transaction with the public address (`rg:provider.ts:872-881`).
- MISSION §5: new trust assumptions and external services must be disclosed and approved before becoming mandatory.
  REV3 D4 permits disclosed non-custodial external providers. No configuration needs a GhostPay backend or relayer
  (`RESEARCH.md` section 9).

Current: self-submission only unless an integrator injects a broadcaster client; never relayed on 31337
(`rg:provider.ts:510`); relayed needs consent and is never a fallback (`rg:provider.ts:127`; the runtime protocol
accepts `sendWithPublicWallet: true` only, `rt:src/protocol.mjs:133-134`; `ev:port-e2e.json`
`g["relayed.noBroadcaster"]` = `CAPABILITY_UNSUPPORTED`). No broadcaster client exists in the repo or the harness
(`PRIVACY.md` configuration C2).

| Option | Consequence |
|---|---|
| A. Self-submission only (**current**) | User needs gas ETH in a public wallet that becomes linked |
| B. Also allow upstream Waku broadcasters with consent | New third parties; Sepolia broadcaster coverage and Tor behaviour [UNVERIFIED] |
| Indexer: allow quick-sync, or full RPC log scan only | Quick-sync discloses scan scope and IP to the indexer; RPC-only scan time on Sepolia unmeasured |
| Artifacts: allow `ipfs-lb.com`, or a user-chosen gateway | Gateway sees IP and timing; integrity rests on hashes and the vkey pin (OD-19) |

Also decide: whether read-only probes before consent are acceptable (R1-W6-02).

Ids to ratify: R1-W6-02 (`rg-dev:38`); R1-F-CONSENT (`rg:ui-model.ts:17-18`).

Recommended by this lane, not decided: A.

Blocks: Sepolia testing, activation.

## OD-18 Recovery policy, lost journal and finality depth

Question: Which recovery and finality defaults apply? May a user spend again after the payment journal was lost and the
loss was accepted? Do RAILGUN recovery records enter the shipped backup format?

Facts, lost journal:
- `journalCoverage: 'lost'` blocks every spend (`INVENTORY_INCOMPLETE` / `journal-lost`, `rg:recovery/safeguards.ts:113`,
  `rec-readme:439-440`). This holds also after the user accepted the loss.
- **Spends open again only when the owner turns on `allowAcceptedJournalLoss`** (`rg:recovery/safeguards.ts:26-31`,
  default `false` at `:42`). The app sets it to `false` in `createRailgunDeps`
  (`apps/web/src/features/railgun/flow/deps.ts`). A test ties the texts of the view to that value (V3-ASM-F1). Even then
  the user must first run a restore, wait at least `minConfirmations` blocks, confirm the loss, and the scan must start
  at the deployment block (`rec-readme:305-353`; tests `REG-2: ...` in `rg:recovery/remediation-r2.test.ts:357-472`).
  The app vault adds its own lock: after a rollback, a lost counter or an import of a backup file it takes no new
  payment until that loss was accepted (tests `WP3-V1` in
  `apps/web/src/features/railgun/storage/recovery.test.ts:105-205`).
- **What the user sees today.** Every restored wallet can only be viewed, with or without the backup file: balances are
  visible, and every operation is blocked. This also holds after "Delete all RAILGUN data" and a restore. The view says
  so on the restore form, with the recovery words, at the backup file and at the deletion. The specs RT-R02 and RT-R03
  check it in Chromium.
- **E2E-RG-02.** A wallet that was restored with a backup file asks for the 12 words again at each unlock, because the
  vault counts imported records as possibly incomplete until the loss is accepted. A wallet that was restored from the
  words alone opens directly. So the user with the better backup has more work. This is a result of option A below.
  RT-R02 asserts it (`apps/web/DEVIATIONS.md`, "RAILGUN view").
- In the adapter, deposits are not gated by the inventory. After the loss was accepted, the same deposit can be made
  again (test `WP3-V1 T18: after a rollback only an accepted loss makes the vault current ...`, last line).
- **What can happen to a payment that was sent before the loss:**
  - The lost journal was the only record of it: nothing in the app knows it. It can still land. If the user pays the same
    again, the recipient can be paid twice. One note can never be spent twice, but the second payment can use other notes
    (`rec-readme:352-353`).
  - An older copy of the journal still lists it as `authorized` ("never sent"): applying the restore result moves that
    record to `abandoned` without marking it as sent, and a new payment is then possible (`rg:recovery/restore.ts:519`;
    read in the code and seen by a lane in a scratch test, no committed test).
  - An older copy lists it as `submitted`: the record cannot be moved without chain evidence and stays
    `RECONCILIATION_REQUIRED`. New payments stay refused. This is safe, but the user may have no way on.
  - A spend whose notes were spent since, and that nobody can match, can be ended only with the user's own answer that
    it may have been paid (`possiblyPaidAcknowledged`, AB2-R3-02, `rec-readme:445-448`).
- C2V2-06 (`rg-dev:117`, ACCEPTED-RESIDUAL): the waiting time does not cover a payment made with the original journal
  after a restore that could not read it. The app has to restore with the journal before the next payment.
- Without `findShieldTransaction` in the adapter, a deposit in a lost journal has no end (C2V2-05, `rg-dev:116`). The
  runtime client has it.

Facts, backups:
- The inventory is not in the shipped GhostPay backup format; adding it needs owner approval and a restore-protocol review
  (`rec-readme:149-151`).
- This lane has a separate encrypted RAILGUN backup file with the journal, the inventory and the invoice links
  (`apps/web/src/features/railgun/storage/backup-file.ts`, tests RT-S11). It is a new format and not the shipped one. It
  holds no recovery words and no key that opens the vault. An import always counts as a possible loss.
- The mnemonic (and optional password) is the root backup (`RESEARCH.md` section 10). Exiting through another RAILGUN
  client is outside GhostPay and untested [UNVERIFIED].
- A backup confirmation is valid for 90 days by default (`DEFAULT_MAX_BACKUP_AGE_SECONDS` = 7,776,000,
  `rg:recovery/safeguards.ts:34-35`, `:163`). After that the user enters the words once more. This closes RG-REC-03, REG-3
  and FV-01; it replaces the R1 default of no limit (`rec-readme:467`, `:486-488`).

Facts, finality and staleness:
- Spend-gate staleness defaults: 32 blocks and 600 s (`rg:recovery/safeguards.ts:41-43`).
- W6-10 FIXED in `55d08397`, `cdf1ddb9` and `9aeaccc9`: confirmation depth is one deployment field, 1 on 31337 and at
  least 12 elsewhere (`rg:deployment.ts:96-101`; Sepolia candidate 12, `:155`); success and revert become final at
  the same depth; restore takes the deployment's value per chain, default 12 (`rec-readme:171-173`); abandon evidence
  off 31337 needs at least `MIN_PUBLIC_TESTNET_CONFIRMATIONS` = 12 (`sp:lifecycle.ts:44`).
- **12 is below the finality of the chain.** On 2026-12-30 the `finalized` block of Sepolia was 62 blocks behind the head
  (12441013 and 12441075, one read). A block 12 deep can still be replaced in theory. Upstream states no depth.

Facts, findings:
- The two recovery defects of W1c are FIXED: a creation block between first and last activity is flagged and the scan
  starts from the deployment block (`cdf1ddb9`; `ev:recovery-e2e.json` check
  `7b.creationBetweenFirstAndLastActivity.flaggedAndAllNotesRecovered(W1c-D2)`); a deposit is not confirmed from an
  unrelated receipt (`5b.restoreDoesNotConfirmDepositFromApproveReceipt(W1c-D3)`). Recovery E2E: 60/60 checks,
  `defects` = [] (`ev:recovery-e2e.json` `summary`; run on `ba52f807b`).
- RG-REC-01 FIXED in `cdf1ddb9` (`not-sent` needs the live journal) with ACCEPTED-RESIDUAL R1-RG-REC-01: a rollback to
  an older inventory is detected only while the restore session store survives, and an empty journal next to an
  all-final inventory only through `journalRecordCount` (`rec-readme:462-466`). The app vault adds a counter in
  localStorage; a copy of the whole browser profile still passes (`apps/web/DEVIATIONS.md`,
  "RAILGUN app storage").
- RG-REC-02 FIXED in `55d08397` and `9aeaccc9`: the spend gate runs before the write-ahead record and sees every
  journal record (`rg-dev:41`, `:55`). Deposits are refused while another intent may be on chain (`rg-dev:41`).
- RG-REC-06 FIXED in `55d08397` and `cdf1ddb9`: a deposit without a hash reconciles from its Shield log, and an
  unreconcilable intent stays `unresolved` while spend stays blocked (`ev:recovery-e2e.json` checks
  `5.depositWithoutHash.confirmedByShieldEvent(RG-REC-06)`, `8.unreconcilableIntentStaysUnresolved(RG-REC-06)`).
- W6-03 (medium) FIXED in `55d08397`, `cdf1ddb9` and `9aeaccc9`: the provider counts a receipt only if the transaction
  went to the proxy with the recorded calldata and, for self-submission, from the submitter
  (`rg:provider.ts:1123-1134`). ACCEPTED-RESIDUAL R1-W6-03: restore binds by target, calldata digest and effect, not by
  sender, so a third party replaying the same calldata is reported as this intent's inclusion (`rec-readme:476-479`).
  Default R1-W6-03: a deposit's own reverted receipt is final (`failed`) at depth; a spend's is not
  (`rec-readme:470-475`; see OD-14).
- REV3 D6: independent recovery, encrypted backups, reconcile chain state before retry.

Current: spends stay blocked after a journal loss, also after the user accepted it; backup confirmation at most 90 days
old; 12 confirmations off 31337; RAILGUN records only in the own encrypted stores and the own backup file.

| Option (lost journal) | Consequence |
|---|---|
| A. Keep spends blocked for good (**current**, `allowAcceptedJournalLoss: false`) | No double payment through a spend. The funds stay in the pool until another RAILGUN client moves them, and nobody has tested that another client accepts these 12 words. The words come again at each unlock after a restore with a backup file (E2E-RG-02) |
| B. Turn on `allowAcceptedJournalLoss` with the texts of `rec-readme:317-320` | The user can spend again; a payment that only the lost journal knew can be paid twice. The value and the texts of the view have to change together (the test of V3-ASM-F1 fails otherwise), and the path needs a browser spec first: today only unit tests cover it |
| C. B, but only for a withdrawal to the user's own address | Not built; smaller harm when a payment is made twice (inference) |

| Option (backup format) | Consequence |
|---|---|
| A. Keep the separate RAILGUN backup file (**current**) | Two files for the user; an import still needs B above before a spend |
| B. Add the inventory to the shipped backup format | Migration and review of the restore protocol |

| Option (finality) | Consequence |
|---|---|
| A. 12 blocks (**current**, not used on Sepolia) | Below the finalized block of the chain |
| B. Use the `finalized` tag or a depth above it | A payment needs more than 12 minutes until it counts as confirmed (62 blocks at 12 s); the RPC must support the tag |

Also decide: the 90 days; the staleness defaults; what the app does with an older journal copy that lists a payment as
`authorized` or `submitted` after an accepted loss; whether a remote or user-held counter should close the rollback
residual (R1-RG-REC-01).

Ids to ratify: R1-W6-10 (`rg-dev:39`); R1-floor (`sp-dev:43`); R1-RG-REC-02 (`rg-dev:41`); R1-RG-REC-01 both
parts, R1-W6-03 both parts (`rec-readme:462-479`); R2-FV-01, R2-REG-2 (`rec-readme:486-490`); C2V2-05, C2V2-06
(`rg-dev:116-117`); UI-LOSS-INPUTS, UI-BACKUP-LIMIT (`rg-dev:161`, `:164`); R1-INT-WIRING, R1-INT-BINDINGS
(`rg-dev:55-56`); R2-REG-4 (`rg-dev:79`, `rec-readme:491-492`); E2E-RG-02 (`apps/web/DEVIATIONS.md`, "RAILGUN view");
AB2-R3-02 (`rg-dev:107`), shared with OD-14.

Recommended by this lane, not decided: A for the lost records and for the backup file, B for the finality depth before
any use of Sepolia.

Blocks: activation.

## OD-19 Upstream SDK provenance and supply chain

Question: On what basis would GhostPay trust the RAILGUN SDK in a shipped client?

Facts:
- The public source moved to GitLab, `https://gitlab.com/railgun-protocol/community/{wallet,engine,shared-models}`, with
  tags `v11.3.5`, `v9.9.1` and `v8.2.3` that carry the pinned versions (read on 2026-12-30; `RESEARCH.md` section 0).
  The GitHub repositories are older copies. On 2026-12-31 agents of this project compared the npm files with these tags,
  in three separate runs. The commits are wallet `0b806f1381b06bb2f148a063c72a7f3033c57761`, engine
  `39cd0e3c3300212252510e05bc2aa8a4c7996dba` and shared-models `2c5ee21d96b61268079805a8bfce1d1675be4e90`. Each was
  compiled with the TypeScript version of its own lockfile (4.9.5, 5.4.2, 5.1.3). The sha512 of each npm tarball equals
  the integrity value in both private lockfiles. All compiled `.js` files are byte-identical: wallet 107 of 107, engine
  158 of 158, shared-models 30 of 30. The `.json` files that both sides have are identical too. The first version of
  this file said that no public commit exists; that was true only for GitHub.
- Limits of that comparison: `.js.map` files and some `.d.ts` files can differ with the set-up of the build, such as the
  output folder and the installed type packages. The runs did not agree on how many differ, and the cause was not
  isolated. The wallet tarball has 49 more `.js` files and one more `.json` file than the build. The `.js` files are
  tests and test helpers, and none of them is in the runtime bundle. The dependencies of the SDK were not compared.
  There is no signed provenance. Neither the script nor its output is committed, so a repeat needs a new build of the
  three tags.
- npm has nothing newer than the three pins (`npm view`, 2026-12-30). OSV.dev lists no advisory for wallet, engine and
  shared-models; that is not evidence of none.
- The wallet pins axios 1.7.2, its artifact downloader, with known advisories (W1a;
  `tools/railgun-qualification/NOTICE.md:75-77`).
- Harness tree: 859 lock entries, all from registry.npmjs.org with integrity hashes (W6 W6S-08 verdict). The finder
  also reports 855 verified registry signatures and 92 attestations from `npm audit signatures` (W6S-08 finder
  evidence); the W6 verifier did not re-run that check, so those two counts are finder-reported only. The harness
  lockfile is unchanged since `96f099b3` (`git diff --stat 96f099b3 c86102383 --
  tools/railgun-qualification/package-lock.json` is empty).
- Runtime tree: its own lockfile with 870 entries, all from registry.npmjs.org with integrity hashes, and the same three
  SDK versions plus snarkjs 0.7.6 as direct dependencies (`rt:package.json`, `rt:package-lock.json`). `npm run check`
  tests for exact pins. The build gives equal output for equal input (`rt:README.md:38-39`, test RT-B03 to RT-B05).
- Artifacts: the wallet hashes zkey and wasm only at download, never vkey, never cached files (`RESEARCH.md` section 5;
  W6 W6S-06). The adapter pins the vkey and compares it with the on-chain key (`rg-dev:11`, W3-D5). In the package the
  zkey and wasm digests stay port-attested (ACCEPTED-RESIDUAL R1-W6S-06, `rg-dev:37`; `rg-readme:551-552`). The runtime
  loads circuit files from its build folder and checks the SHA-256 of each one at every use; a changed file ends the
  runtime before a proof (`rt:DEVIATIONS.md:12`; tests RT-B01, RT-B02). The harness port now hashes the exact bytes the
  prover loads, cache hits included (FIXED in `0d2ce3a2`; `h-dev:40`, P2): a tampered cached file is refused with
  `ARTIFACT_MISMATCH` and the restored cache passes (`ev:port-e2e.json` `f.cases["vi.tamperedCachedArtifact"]`,
  `["vi.afterCacheRestored"]`).
- The verifier stays an injected trust root. The factory runs a known-answer test under the watchdog
  (`rg:provider.ts:506`; `rg:verifier-kat.ts:72-88`; W6-CRYPTO-03 FIXED in `55d08397`); a verifier that special-cases
  the test inputs is not detectable (ACCEPTED-RESIDUAL R1-W6-CRYPTO-03, `rg-dev:35`). In the runtime the verifier runs
  in the same worker as the prover, so it is not an independent check (WP1-VERIFIER, `rg-dev:176`).
- Native prebuilt binaries load in the harness despite `--ignore-scripts`; NOTICE now says so (W6S-04 FIXED as
  documentation in `0d2ce3a2`; `NOTICE.md:60-69`). Whether keccak, secp256k1 and utf-8-validate load prebuilds or JS
  fallbacks in a full E2E is [UNVERIFIED] (`NOTICE.md:68-69`).
- Bundle: 2,910,142 B brotli (`bev` `build.sdkBundleTotal.brotliBytes`), plus the circuit files per shape. Only the
  01x02 shape was measured: 4,429,517 B served (`bev` `summary.baseline.artifactBytesServed`; W5).

Current: SDK only in the harness and the runtime; adapter treats port output as untrusted (W3); artifact digests
port-attested. The runtime files are bound to one build by the SHA-256 of `manifest.json`, which the app build has to name
(`VITE_GHOSTPAY_RAILGUN_RUNTIME_SHA256`).

| Option | Consequence |
|---|---|
| A. Accept the npm tarball (integrity hash) as the audit unit, add app-level controls: re-hash artifact bytes on every load (as the harness port now does), keep the vkey pin, lazy-load the SDK | Engineering work; trust rests on the public source at the three tags and, for the dependencies, on the npm publishers |
| B. Override vulnerable transitive deps (e.g. axios) | Departs from the tested upstream tree; needs re-qualification |
| C. Wait for a signed provenance statement from upstream | The match with the tags exists for the `.js` and `.json` files of the three packages. A signed statement does not, and its timing is outside GhostPay control |

Ids to ratify: R1-W6S-06 (`rg-dev:37`); R1-W6-CRYPTO-03 (`rg-dev:35`); WP1-VKEY, WP1-VERIFIER (`rg-dev:171`, `:176`);
harness P2 (`h-dev:40`); the WP2 rows of the runtime, S1 to S11 and P1 to P9 (`rt:DEVIATIONS.md:9-19`, `:37-45`), shared
with OD-10 and OD-11.

Recommended by this lane, not decided: A.

Blocks: activation.

## OD-20 Browser support and Tor Browser posture

Question: Which browsers must be qualified before activation, and what is the Tor Browser policy?

Facts:
- Three headless Chromium builds were run. The harness used Chromium 158.0.8127.88 (`bev` `browser.version`). The
  browser tests of the runtime and the browser specs of the app used Chrome for Testing 159.0.8154.112, which was named
  through `RG_CHROMIUM` or `GHOSTPAY_CHROMIUM`. The build that Playwright 1.64.1 pins (156.0.8078.4) ran on GitHub, for
  both.
- Committed specs run the view, the runtime, the recovery and the app storage in Chromium (`EVIDENCE.md` section 10.7).
  The committed evidence file is of `ba52f807b`, 43 of 43 results. On GitHub 42 of 42 passed on `c86102383`, and 38 of 38 on
  `dcc58121f` and `be2e9a639`; before that, RT-E09 had failed on `62c0025e1` because of the colour contrast of three
  buttons. On a developer machine 41 of 41 passed on `37a78097d`. The wallet in these specs is a script, not a wallet
  extension.
- The workflow `RAILGUN qualification` runs eleven tests of the runtime in the Firefox and WebKit builds of Playwright
  1.64.1 (`scripts/railgun/engines.mjs`): RT-W01 (4), RT-W02 (2), RT-W08 (2), RT-W09 (1) and W4-RUNTIME-01 (2). All
  eleven passed in Firefox 157.0 and in WebKit 27.2 on `be2e9a639` and on `c86102383`. Before that, two tests of RT-W01
  had failed in Firefox on `62c0025e1` and on `dcc58121f`. The cause of these two failures is not known. The test now
  asks the worker in another way (`0b58ab817`), and the runtime was not changed for it. The app view was not run in
  either engine. The WebKit build of Playwright is not Safari (`EVIDENCE.md` section 10.2).
- Safari, Tor Browser, physical mobile and headed Chromium were not run (`bev` `notTested`). Mobile
  figures are emulation; workers were likely not throttled [UNVERIFIED] (W5 finding 7).
- The browser matrix of the final run is in `EVIDENCE.md` section 10.4.
- With WebAssembly off, engine start fails and the SDK has no JavaScript fallback (`bev` `summary.wasmDisabled.failures`).
- Tor Browser security-level handling of WebAssembly is cited in W5 from Tor Project pages; which release does what is
  [UNVERIFIED]; the `tor-browser-safer-like` runtime profile is a simulation, not a measurement (`sp:runtime.ts:231-238`).
  Tor changes the network path only; on-chain data stays public (`RESEARCH.md` section 6). Tor compatibility is not
  transaction confidentiality.
- The view has its own texts in English, Spanish, Arabic and Japanese. The safety texts are shown in English in the
  other three languages until a native speaker has reviewed the translation, and the view says so (V3-ASM-F7). No native
  speaker has reviewed them. Texts that come from the packages are English only. Whether other languages are required
  before activation is an owner decision.
- Since R1 the UI treats the synchronous runtime report as a hint and marks WebAssembly and workers as supported only
  after the active probe (`rg:ui-model.ts:20-21`, R1-F-RUNTIME; `sp:runtime.ts:197-206`).
- Web Locks and IndexedDB are needed for the app vault; a browser without Web Locks is refused (test RT-S07).

| Option | Consequence |
|---|---|
| A. Desktop Chromium-family only for a testnet pilot | Narrow audience |
| B. Require Firefox, Safari and physical-mobile runs before activation | More qualification work. Until then the view must say "checked in Chromium only" |
| C. Tor Browser: unsupported at Safer/Safest (fail closed with explanation), or test at Standard | Must not be described as transaction confidentiality |

Current: nothing activated; the runtime check fails closed when WebAssembly is missing, and the active probe removes
the CSP false positive for callers that use it (OD-10).

Also decide: who reviews the Spanish, Arabic and Japanese safety texts, and whether this is needed before activation.

Ids to ratify: R1-F-RUNTIME (`rg:ui-model.ts:20-21`) and R1-W5 (`sp-dev:42`), both shared with OD-10.

Recommended by this lane, not decided: A for tests, B before activation.

Blocks: activation.

## OD-21 Lean-build guards

Question: Do the guards that keep RAILGUN out of the lean build cover everything that this lane added?

Facts:
- The gap of W6S-07 is closed. The lean build now refuses modules under `features/railgun` and
  `features/future/railgun-settlement`, every `settlement-*` package, `tools/railgun-*` and `@railgun-community`
  (`apps/web/scripts/localBuildProfile.mjs:121`, `:125-127`; `00f921a1c`, `8823b530a`). Since the merge `dcc58121f` the
  same rule also refuses `features/privacypools`, the opt-in view of Privacy Pools V1 on `main`. That view belongs to
  another lane.
- Lean builds refuse both build variables, `VITE_GHOSTPAY_EXPERIMENTAL_RAILGUN` and `VITE_GHOSTPAY_RAILGUN_RUNTIME_SHA256`
  (`apps/web/scripts/stoppedProducts.mjs:98-99`; test RT-G01 in `apps/web/scripts/localBuildProfile.test.mjs:571`).
- Release and Pages outputs refuse runtime files, the local config and circuit files
  (`scripts/release/verify-paused-exclusions.mjs:310-311`, `:358`; tests RT-G01 in
  `scripts/tests/release-paused-exclusions.test.mjs:712`, `:731`, `:748` and
  `scripts/pages/verify-pages-site.test.mjs:318`).
- `dormant.test.ts`, which said that no app file may name the settlement packages, was removed in `0d8d5d3ba`, because
  this work changes that on purpose. `apps/web/src/features/railgun/ui/boundary.test.ts` replaces it. It checks that
  `apps/web` declares exactly the two settlement packages, that only `features/railgun` names them, that no app file
  names the SDK, a prover or the runtime project, and that the view is loaded only with `import()` behind the literal
  flag. This is a change of a gate, not only of a test: the owner should look at it.
- Earlier versions of this file left the entry to PR #929 or #906. #929 was closed on 2026-12-24 without a merge and
  #906 is still open (read on 2026-12-30). The entry was therefore made in this lane.
- RT-E01 opens the default build and the lean build in Chromium and finds no RAILGUN entry, no RAILGUN file and no
  RAILGUN request (runs on `89a8cdc4b`, `62c0025e1`, `dcc58121f`, `be2e9a639`, `c86102383` and `ba52f807b`).

Current: the guards are in place and tested. On `ba52f807b` nine of their tests failed, because they did not copy a new helper
file of `main`. `53fce4b67` repairs the tests, and no guard was changed (`EVIDENCE.md` section 10.4).

Decide: confirm the replacement of the old gate. The allowance of the bundle scan is OD-24.

Recommended by this lane, not decided: confirm.

Blocks: nothing now.

## OD-22 Harness and runtime npm audit and Dependabot policy

Question: How are advisories in the two private lockfiles handled once they are on main?

Facts:
- Harness, `npm audit` of 2026-12-16: 95 vulnerable packages, 3 critical, 42 high, 29 moderate, 21 low
  (`ev:npm-audit.json` `metadata.vulnerabilities`; 95 `packages` entries). These are package counts; they rest on 85
  advisory entries (`NOTICE.md:75-76`). 33 of the 95 entries suggest downgrading the wallet to 10.0.5, a semver-major
  change (`packages.*.fixAvailable`). The audit file was not renewed.
- Runtime, `npm audit --package-lock-only` in `tools/railgun-runtime` on 2026-12-30: 89 vulnerable packages, 3 critical,
  42 high, 28 moderate, 16 low. The output is not committed. 18 of these package names are also in the licence list of a
  local build (`dist/railgun-runtime/LICENSES.txt`, 170 package names), among them `axios` 1.7.2 (high), `elliptic`
  6.6.1 (low) and `underscore` 1.13.6 (high). The three critical ones (`form-data`, `request`, `tar`) are not in that
  list. Only four of the 18 have an advisory of their own; the other 14 are listed because of a dependency.
  The table shows whether the runtime reaches them. It was made on 2026-12-31 by reading the code and by following the
  imports of a local bundle. No run proves it.

  | Package | Advisories | Who requires it | Does the runtime call it |
  |---|---|---|---|
  | axios 1.7.2 | 35 | only `artifact-downloader.js` and `poi-node-request.js` of the wallet SDK | Not found. The runtime sources name neither file, no POI node is configured, and the page can contact only its own origin. RT-W03 checks that no foreign request leaves the page |
  | underscore 1.13.6 | 1 | only jsonpath, through bfj and snarkjs | No. No file of it is in the bundle, although `LICENSES.txt` names it |
  | bn.js 4.11.6 | 1 | only ethjs-unit and number-to-bn, under web3-utils | It is in the bundle. The calls were not traced further [UNVERIFIED] |
  | elliptic 6.6.1 | 1 | only browserify-sign and create-ecdh, through crypto-browserify, which `rt:build.mjs` puts in the place of `crypto` | Not found. No call of `createSign`, `createVerify` or `createECDH` is in the SDK files, the snarkjs build or the runtime sources |

- CI audits only the root workspace: on `6867d3e1` the `ts-check` step `npm audit --omit=dev --audit-level=high`
  printed "found 0 vulnerabilities" (`EVIDENCE.md` section 8.3).
- Neither the harness nor the runtime is a workspace. The workflow `RAILGUN qualification` installs both lockfiles with
  `npm ci --ignore-scripts` and runs their tests, on pull requests that change these files, and, once it is on main,
  each night and by hand. It runs no audit, and so no job reports a new advisory in these two trees. Pages ships only
  `apps/web/dist` (W6 W6S-08).
- Dependabot watches npm at `/` only (`.github/dependabot.yml:15-16`). W6S-08 install part FIXED as documentation in
  `0d2ce3a2`: the harness README uses `npm ci --ignore-scripts --no-audit --no-fund`
  (`tools/railgun-qualification/README.md:43`; `NOTICE.md:57`). The runtime README uses `npm ci --ignore-scripts`
  (`rt:README.md:35`).
- Exposure of the harness is availability and proxy-credential handling; artifact integrity is unaffected (W6 W6S-08). The
  runtime bundle runs in the user's browser, so an advisory there matters more. Its page can contact only its own origin.

| Option | Consequence |
|---|---|
| A. No Dependabot for the two folders; manual triage at each re-qualification; written policy | Cheapest; alerts may still appear depending on repo settings [UNVERIFIED] |
| B. Dependabot entries for both folders with ignores for the pinned RAILGUN packages | PR noise; updates can invalidate the pinned evidence and the runtime pin |
| C. Overrides for specific packages (e.g. axios) and re-run E2E | Departs from the authentic upstream tree |

Current: exact lockfile install documented; no audit policy.

Recommended by this lane, not decided: A.

Blocks: merge.

## OD-23 Merge authorization

Question: May this work be merged, and in what form?

Facts:
- PR #1013, which earlier versions of this file were about, was closed on 2026-12-24 without a merge (head `57f4ac19`).
  Its commits are in this branch through `ae86c69c0`. The current pull request is draft #1294 (base main, not
  merged; read on 2026-12-31). `c86102383` contains main up to `3cfe06f9b` and is not on main (`git merge-base
  --is-ancestor c86102383 3cfe06f9b` fails).
- The owner's instruction lets eligible work be integrated after independent review and green CI. It does not authorize an
  activation (OD-01).
- CI on the R1 head `6867d3e1` is recorded in `EVIDENCE.md` section 3.6. It says nothing about this head.
- Open before a merge: OD-09 (dependency exception), OD-22 (audit policy), OD-25 (web closure), and the ratification of the
  ids in Appendix C. OD-26 is resolved.
- Local runs are in `EVIDENCE.md` section 10.1. The RAILGUN workflow failed on `62c0025e1` and on `dcc58121f` and passed
  on `be2e9a639`, `c86102383`, `71c8957f1` and `ccff4b350` with all six jobs (sections 10.2 and 10.4).
- Main came into the branch on 2026-12-31 with the merges `712d97643`, `dcc58121f`, `be2e9a639`, `ab9028785`,
  `043a00f38`, `9097287bf` and `8e2bf6533` (up to `1ed6a24a0`). GitHub said on the
  same day that #1294 has no conflict with main. Main now has a second opt-in view, Privacy Pools V1, with a flag of its
  own. The two views do not use each other's code. What they share is in OD-21, OD-24 and OD-25.
- The final product code is `ba52f807b`. All local RAILGUN runs passed on it. Two suites of the repository failed there, because
  three test files did not follow the new check of main, and `53fce4b67` repairs those files. The GitHub runs are on `ccff4b350`. On `71c8957f1`, twelve code commits and one merge before it, the workflow
  `CI` failed in two tests that still expected the older web build of main (`EVIDENCE.md` section 10.4).
- AI agents of this project reviewed the merged branch in passes 5 and 6, and a last round compared the files that RAILGUN
  shares with the rest of the repository against main. What nobody read a second time is named in `AUDIT.md` sections 6.5 and 10.3.
  Nobody outside of the project has reviewed it (OD-04). The instruction asks for an independent review before a merge. The
  owner has to say whether the review by separate agents of this project is enough for that.
- Since `bad4b682d` question 36 in `docs/consolidation/session8-20261230/DISPOSITIONS.md` on main asks for the answers to
  OD-09, OD-22, OD-23, OD-25 and OD-26. OD-26 needs no answer any more. The same file says that the instruction of 2026-12-30 is
  recorded only on this branch, which is right, and that RAILGUN stays held on main until the owner answers.
- Question 6 of that list asks the owner to approve or reject what main has not taken from #1138. `provider-boundary.ts`,
  `snapshot-restore.ts` and the clean-up in `Vault.importBundle` of that question are in this branch, so a merge would settle
  them too. The finality value from the chain config is not in this branch.
- MISSION §14: merge only when authorized and independently qualified.

| Option | Consequence |
|---|---|
| A. Keep the draft until OD-09, OD-22, OD-25 and the ratification of Appendix C are done (**current**) | No main-branch impact |
| B. Merge the default-off code after those | Code on main; still no activation, and nothing in the lean site |
| C. Close and archive, keep evidence (OD-02 C) | Work preserved on the branch |

Ids to ratify here (no other decision covers them; Appendix C): R1-W6-CRYPTO-02, R1-W6-13, R1-RG-REC-05,
R1-W6-08, R1-W3, R1-INT-JOURNAL, R1-INT-TESTKIT, R1-RG-INFO-01, harness P4 and P7 to P11, runtime S12, W4-FUNDS-1,
W4-FUNDS-3, W5-REQUEST-4, W5-LEADS-2 (`rg-dev:140-141`), UI-REVIEW-SUBJECT (`rg-dev:160`), the WP1 and WP4 rows
(`rg-dev:170-176`, `:184-191`).

Recommended by this lane, not decided: A.

Blocks: merge.

## OD-24 Scan-bundle allowance and the texts in the default bundle

Question: May the bundle scan accept two words in the one file that holds the RAILGUN view? May the default bundle hold
the texts of a view that it does not have?

Facts:
- `apps/web/scripts/scan-bundle.mjs` refuses `groth16` and `privacy-pools` in every script, because they are signs of
  preserved code that is not shipped (`PRESERVED_CODE_MARKERS`). The settlement packages contain both words as the name
  of a proof system and of a provider family.
- The allowance covers only these two words and only files named `assets/RailgunView-<hash>.js` (`RAILGUN_VIEW_MARKERS`,
  `RAILGUN_VIEW_CHUNK`). It is on only when the flag is exactly `1`, the profile is not lean and the build records no
  commit (`scanOptionsFromEnv`). `scripts/release-build.sh` always records a commit, so it writes no tarball with such a
  chunk (test WP6-V1).
- Every other rule stays active for that file. The same script now also refuses WebAssembly, proving keys, constraint
  files and witness files in every web build (`RAILGUN_LOCAL_ONLY`, `CIRCUIT_MAGIC`).
- Tests: RT-G02, RT-G03, WP6-V1, WP6-V2 in `apps/web/src/scanBundle.test.ts`. Text: `apps/web/DEVIATIONS.md` item 26.
- It touches an existing release gate. SCOPE-1230 says that existing gates are not weakened. The lane reads the
  allowance as compatible, because no lean, release or recorded build can use it. That reading is for the owner to
  confirm.
- The allowance is not for the Privacy Pools V1 view of main, which has the same words. That view has a build command of
  its own (`npm run build:privacy-pools -w @ghostpay/web`) with a folder of its own (`dist-privacypools/`), and this
  command does not run the scan (`apps/web/DEVIATIONS.md`, "Privacy Pools V1"). The command does not refuse the RAILGUN
  flag. With both flags set it would make one build with both views that no scan has checked (read in
  `apps/web/scripts/build-privacy-pools.mjs`, not run). Its folder must not be published in any case.
- **Texts (V3-ASM-F6).** The text catalogs are one file per language. A default build therefore holds the texts of the
  view, and it has no RAILGUN chunk and no entry in the navigation. The lean build, which is the one of the public site,
  removes the texts and keeps only the message ids (`apps/web/scripts/stoppedProducts.mjs`). The texts hold no secret
  and no address. The texts of the Privacy Pools V1 view are treated the same way, by the other lane.

Current: both are in the code of this branch. Builds with the RAILGUN flag exist only on a developer machine and inside
a job of the RAILGUN workflow. This lane published none.

| Option | Consequence |
|---|---|
| A. Accept the allowance and the texts as built (**current**) | A local build with the RAILGUN flag passes the scan. The default bundle is larger by the texts |
| B. Refuse it | The two words must leave the packages' text, or a build with the RAILGUN flag cannot pass `npm run build -w @ghostpay/web` |
| C. Accept the allowance, and take the texts out of the default bundle | A catalog of its own for the view, or the text filter of the lean build in every build without the flag |

Recommended by this lane, not decided: A.

Blocks: a build with the RAILGUN flag outside of tests.

## OD-25 Four packages that enter the web closure

Question: May `apps/web` depend on the settlement packages, and through them on the two external-pools packages?

Facts:
- `WEB_PENDING_OWNER_REVIEW` in `scripts/tests/lean-core-reachability.test.mjs` has eleven entries. Four are of this
  lane: `@ghostpay/settlement-provider` and `@ghostpay/settlement-railgun` (direct dependencies of `apps/web`),
  `@ghostpay/external-pools-railgun` and `@ghostpay/external-pools` (they come with settlement-railgun). The file says:
  "The owner must accept (move to REVIEWED) or remove each one."
- The Privacy Pools V1 view of main now uses `@ghostpay/external-pools` too, as a direct dependency of `apps/web`. An
  eleventh entry, `@ghostpay/external-pools-privacypools`, belongs to that view and is not part of this decision. So
  `@ghostpay/external-pools` stays in the closure as long as that view does, whatever is decided here.
- `settlement-railgun` uses only `railgunAbi`, `erc20Abi` and `SNARK_SCALAR_FIELD` of `external-pools-railgun`
  (`packages/settlement-railgun/src/boundary.test.ts`).
- They are dependencies in `package.json`, not modules of the lean bundle: OD-21 has the guards.

Current: listed as pending. The test passes with them on the list, so the list is the only reminder.

| Option | Consequence |
|---|---|
| A. Accept all four | Entries move to `WEB_REVIEWED` |
| B. Accept the two settlement packages and take the other two out of the RAILGUN part | The two ABIs and the field constant must move into `settlement-railgun` or a small shared module. `@ghostpay/external-pools` still stays in the closure because of the Privacy Pools V1 view |
| C. Refuse | The RAILGUN view cannot be part of `apps/web` |

Recommended by this lane, not decided: A.

Blocks: merge.

## OD-26 Exception in the guard for the wallet disclosure

**Resolved on 2026-12-31 without an exception** (`39fa1ee35`).

The test `apps/web/src/lib/walletDisclosure.callsites.test.ts` reads the source of the app. It requires that every call of
`connectWallet(` passes the disclosure that tells the user what a wallet learns. The controller of the RAILGUN view had an
action with the same name, so an earlier version of this branch skipped that one call in the test. The owner's
instruction says that findings are resolved without weakening existing gates. The action is now called `connectPayer`, and
the test is the file of `main` again.

The real connection of the view is not a call that this test can find. It passes the disclosure, and
`apps/web/src/features/railgun/flow/payments.test.ts` tests that ("the wallet disclosure of the app").

## OD-27 Token approval that a stopped deposit leaves behind

Question: Is it enough that the app tells the user about a token approval that is left over?

Facts:
- A deposit can need two transactions: an approval of exactly the amount for the pinned RAILGUN proxy, and the deposit
  itself (`rg:provider.ts`, `authorizeDeposit`). When the user stops after the first one, the approval stays in the
  token contract (W4-PEOPLE-03).
- With the contract code of today only a deposit that the same wallet sends can use the approval. The upstream owner can
  change that code (OD-16), and changed code could take tokens up to the approved amount (inference). A later deposit of
  the same token uses the approval up.
- The view says so in the list of payments, with the hash of the approval, and names the two ways out: a later deposit,
  or setting the approval to 0 in the wallet (text `railgun.activity.approvalLeft`). It has no button for the second
  way. The text says that the app asked for exactly this amount, and that an amount changed in the wallet counts
  (W6-RECENT-1).
- The app always asks for the exact amount and never for an unlimited approval. The user can lower the amount in the
  wallet. The app then sends no deposit and says why, and the lower approval stays (W6-APPROVAL-1, `c86102383`). The
  user can also raise it. The deposit then goes on, the rest of the approval stays, and after a confirmed deposit the app
  does not say so (read from the code, not run). An approval that the app does not see within about 40 seconds stops the
  deposit with its own text, and the same button works once the approval is on the chain (W6-RECENT-2). An
  approval that the wallet replaces with a higher fee does not stop the deposit (V5-FIX-1, `46ccd0aa2`). Both were
  tested with a scripted wallet, not with a real one.
- The approval costs a network fee also when the contract blocks the token between the approval and the deposit
  (W5-LEADS-2, `rg-dev:141`). A token that is blocked earlier is refused before the approval.

Current: text only. On the local test chain nothing of value is at risk.

| Option | Consequence |
|---|---|
| A. Accept the text (**current**) | The user has to know how to change an approval in the wallet |
| B. Add an action that sets the approval to 0 | One more kind of wallet transaction, with its own review, its own check of the call and its own tests |

Recommended by this lane, not decided: A for local tests, B before any public network.

Blocks: activation.

---

## Appendix A: W6 findings and where they stand

Severity is the verifier's (`w6-result.json` `verdicts[].severity`): 4 medium, 20 low, 19 info. R1 work packages: A
settlement-provider, B settlement-railgun, C recovery, D harness, E docs, F UI; integration commits `92b54bb8`
(settlement-provider) and `9aeaccc9` (settlement-railgun). Status sources: `rep:r1-a.md`, `rep:r1-b.md`, `rep:r1-c.md`,
`rep:r1b-integ.md`, `rep:r1b-f.md`, `rep:r1b-d.md`, checked against the code at `6867d3e1` and at `0d8d5d3ba`; the line
numbers are those of `c86102383`. Tests named after the finding are in `sp:remediation-r1.test.ts`,
`sp:integration-r1.test.ts`, `rg:remediation-r1.test.ts`, `rg:integration-r1.test.ts`,
`rg:recovery/remediation-r1.test.ts`, `rg:ui-model-r1.test.ts`,
`apps/web/src/features/railgun/ui/railgunSettlementR1.test.tsx` and `tools/railgun-qualification/test/*.mjs` (found by
`grep -l <id>`). The later passes found gaps in some of the R1 fixes. Where a later fix changed the status, the row says
so; the full tables are in `AUDIT.md` sections 5, 6, 8, 9 and 10.

| W6 id | Severity | Decision | R1 package | Status at `c86102383` |
|---|---|---|---|---|
| W6-CRYPTO-01 | low | OD-15 | B, F | FIXED `55d08397`, `10ae1934` (memo empty, annotationData 62 bytes, `rg:calldata.ts:137-138`; included-not-delivered wording) + ACCEPTED-RESIDUAL R1-W6-CRYPTO-01 (no payee acknowledgement) |
| W6-CRYPTO-02 | low | engineering (wallet pin) | B | FIXED `55d08397` (`expectedWallet`, `rg:provider.ts:114-118`, `:498-504`; `ENGINE_MISMATCH`); default R1-W6-CRYPTO-02 |
| W6-CRYPTO-03 | info | engineering (verifier known-answer test) | B | FIXED `55d08397` (`rg:provider.ts:506`), swap of the verifier closed in pass 2 (R2-REG-07, `rg-dev:76`) + ACCEPTED-RESIDUAL R1-W6-CRYPTO-03 |
| W6-CRYPTO-04 | low | OD-16 | B, F | FIXED `55d08397`, `10ae1934` (fee as of block, governance caveat, `fee-discrepancy`) + ACCEPTED-RESIDUAL R1-W6-CRYPTO-04 |
| W6-CRYPTO-05 | low | OD-09 | B, E | **OPEN** until the owner decides ADR-0032 (Proposed). THIRD_PARTY.md part done |
| W6-CRYPTO-06 | info | OD-19 | B | package: ACCEPTED-RESIDUAL R1-W6S-06 (port-attested digests); harness port: FIXED `0d2ce3a2` (P2) |
| W6-CRYPTO-07 | info | engineering (E2E labels) | D | FIXED `0d2ce3a2` (local E2E a1 expects "Snark: Invalid negation", d2 relabelled; `ev:local-e2e.json` 55/55, run on `ba52f807b`) |
| W6-CRYPTO-08 | info | engineering (proof-point checks) | B | FIXED `55d08397` (documentation plus pinning test) |
| W6-CRYPTO-09 | info | engineering (real-snarkjs test skips in CI) | B, D | FIXED `55d08397`, `84e02a62` (test runs by default; `REQUIRE_SNARKJS=1` fails instead of skipping), `0d2ce3a2` (harness verifier passes the known-answer test) |
| W6-03 | medium | engineering (receipt-to-intent binding) | B, C | FIXED `55d08397`, `cdf1ddb9`, `9aeaccc9` (`rg:provider.ts:1123-1134`), extended in passes 2 and 3 (R2-NEW-01, AB2-R3-03, R3SR-V2-06) + ACCEPTED-RESIDUAL R1-W6-03 (restore does not bind the sender) |
| W6-04 | medium | OD-14 | A, B | FIXED `83af3d8a`, `55d08397`, `cdf1ddb9`, `92b54bb8`/`9aeaccc9`, `10ae1934` + ACCEPTED-RESIDUAL R1-W6-04, R1-W6-04-DEPOSIT, R1-W6-04-RETRY, R1-INT-W6-04; more acknowledged ends in passes 2 and 3 (OD-14) |
| W6-08 | low | engineering (quote binding) | B | FIXED `83af3d8a`, `55d08397` (`QUOTE_CHANGED`, `rg:provider.ts:855-861`) |
| W6-06 | low | engineering (EIP-55 checksum) | B | FIXED `55d08397` (`RECIPIENT_INVALID`) |
| W6-09 | low | engineering (spend gate in authorize) | A | FIXED `83af3d8a` (opt-in content key), used by the adapter `55d08397` + ACCEPTED-RESIDUAL R1-W6-09 |
| W6-01 | low | OD-14 | B | FIXED `55d08397` (re-check before `submitted`, `rg:provider.ts:863-870`); upstream no-deadline design stays (R1-W6-04) |
| W6-10 | low | OD-18 | B, C | FIXED `55d08397`, `cdf1ddb9`, `9aeaccc9` (one depth per deployment); defaults R1-W6-10, R1-floor |
| W6-05 | info | OD-07 | B | FIXED `55d08397` (factory re-validates, `rg:provider.ts:484`) |
| W6-02 | info | OD-17 | B | FIXED for `authorize` `55d08397` + OWNER DECISION R1-W6-02 (read-only probes before consent) |
| W6-07 | info | OD-13 | A | FIXED (bound API) `83af3d8a`, digest `55d08397` + OWNER DECISION R1-W6-07 (digest content) |
| W6-12 | info | engineering (validator re-reads) | B | PARTIAL after `55d08397`; FIXED in pass 2 (`8cc40e25`, `01d6a70c`, R2-REG-01) |
| W6-13 | info | engineering (journal invariants) | A | FIXED `83af3d8a`, UI `10ae1934` |
| RG-REC-01 | low | OD-18 | C | FIXED `cdf1ddb9` (+ journal view `92b54bb8`/`9aeaccc9`) + ACCEPTED-RESIDUAL R1-RG-REC-01 |
| RG-REC-02 | medium | engineering (spend gate in authorize) | B | FIXED `55d08397`, `9aeaccc9` (R1-RG-REC-02, R1-INT-WIRING) |
| RG-PRIV-01 | medium | OD-07, OD-17 | B, F | FIXED `55d08397` (`rg:disclosures.ts:48`, `:59`), `10ae1934` |
| RG-PRIV-02 | low | OD-12 | B, E | ACCEPTED-RESIDUAL R1-RG-PRIV-02 / R1-INT-RG-PRIV-02 (disclosed, `atRest`); harness memdown FIXED `0d2ce3a2`; RESEARCH.md part fixed in `96f099b3` |
| RG-REC-03 | info | engineering (identity checks) | C | FIXED `cdf1ddb9`, wired `9aeaccc9`; maximum age of 90 days since pass 2 (R2-FV-01, `rg:recovery/safeguards.ts:35`) |
| RG-REC-04 | low | OD-18 | C | FIXED `cdf1ddb9` (`scannedFromBlock`) |
| RG-REC-05 | low | engineering (recommended-state transitions) | A, C | FIXED `83af3d8a`, `cdf1ddb9` |
| RG-REC-06 | low | OD-18 | B, C | FIXED `55d08397` (Shield log by `npk`), `cdf1ddb9` (unreconcilable intent stays unresolved) |
| RG-PRIV-03 | info | OD-12 | C | ACCEPTED-RESIDUAL R1-RG-PRIV-03 |
| RG-DOC-01 | low | fixed in `RESEARCH.md` | E | FIXED `96f099b3`; open-question line struck in `01d001b3` (`RESEARCH.md` section 14) |
| RG-PRIV-04 | info | engineering (block numbers in errors) | C | FIXED `cdf1ddb9` (fixed-text messages) |
| RG-INFO-01 | info | engineering (seal context, encoder cap) | B, C | FIXED `55d08397` (seal context, `rg:provider.ts:47-54`), `cdf1ddb9` (encoder size cap) |
| W6S-01 | low | OD-06 | D | FIXED `0d2ce3a2` (provenance check), `6867d3e1` and `01d6a70c` (text, `rg:provider.ts:517-519`) |
| W6S-02 | low | evidence correction (Appendix B) | D | FIXED `0d2ce3a2` (`sev` `verifierParity.summary.artifactHashChecksRun` = 6, passed `true`) |
| W6S-03 | low | OD-09 | B, E | **OPEN** until the owner decides ADR-0032 (with W6-CRYPTO-05) |
| W6S-04 | info | OD-19 | D | FIXED as documentation `0d2ce3a2` (`NOTICE.md:60-69`); full-E2E loading of three prebuilds [UNVERIFIED] |
| W6S-05 | low | engineering (hard-coded harness path) | B, D | FIXED `55d08397` (package), `0d2ce3a2` (harness) |
| W6S-06 | low | OD-19 | B | package: ACCEPTED-RESIDUAL R1-W6S-06; harness port: FIXED `0d2ce3a2` |
| W6S-07 | info | OD-21 | E, F | FIXED `10ae1934` (own-folder guard), `00f921a1c` and `8823b530a` (`localBuildProfile` and the other gates); the own-folder guard was replaced in `0d8d5d3ba` (OD-21) |
| W6S-08 | info | OD-22 | D, E | FIXED as documentation `0d2ce3a2` (`npm ci`); audit policy open (OD-22) |
| W6S-09 | info | OD-03 | D, E | ACCEPTED-RESIDUAL, kept as a BLOCKER for the owner (`rep:r1b-d.md`) |
| W6S-10 | info | OD-13 | A | FIXED (bound API) `83af3d8a`, UI `10ae1934` + ACCEPTED-RESIDUAL R1-W6S-10 (legacy unbound API) + OWNER DECISION (scheme, key) |

Other findings this file mentions:

| Finding | Status at `c86102383` |
|---|---|
| W1c D1 (engine-asserted POI) | ACCEPTED-RESIDUAL R1-W1c-D1; list-key pin and refresh check FIXED `55d08397` (OD-07) |
| W1c D1b (factory skips `validateDeployment`) | FIXED `55d08397` (same as W6-05) |
| W1c D2 (creation block between first and last activity) | FIXED `cdf1ddb9`; evidence `0d2ce3a2` (OD-18) |
| W1c D3 (deposit confirmed from an unrelated receipt) | FIXED `55d08397`, `cdf1ddb9`; evidence `0d2ce3a2` (OD-18) |
| W5 finding 2 (proving hang) | FIXED `55d08397` (watchdog); harness abort ACCEPTED-RESIDUAL P3 (OD-10) |
| W5 finding 4 (CSP false positive) | FIXED as a new async API `83af3d8a`, UI `10ae1934` + ACCEPTED-RESIDUAL R1-W5 (synchronous hint) (OD-10) |

Package mapping source: `docs/qualification/gp-railgun-01/sources/w6/wp-{A..F}.json`.

## Appendix B: evidence and text inconsistencies the owner should know

1. Severity count: `w6-result.json` verifier severities give 4 medium, 20 low, 19 info (finder severities 10/21/12);
   CF says "9 medium (after verification: 4 medium, 20 low, 19 info by verifier severity)" (`coordinator-facts.md`
   line 30). The post-verification counts match the JSON; the finder count 9 does not (the JSON has 10). This file uses
   the JSON.
2. Provenance text: corrected in `6867d3e1` and `01d6a70c` (`rg:deployment.ts:134-141`, `rg-readme:546-549`, `BN254.md`
   section 4, `rg:provider.ts:517-519`). Closed (DOC-1).
3. `sev` `verifierParity.summary.artifactHashChecksPassed`: fixed. The file was regenerated by the script in
   `0d2ce3a2`; `artifactHashChecksRun` = 6 and passed is `true` (W6 W6S-02; `rep:r1b-d.md`).
4. The literal "about 100 bits" statement: `BN254.md` section 3 cites draft lines 70 and 943, and `RESEARCH.md` section
   7 now points there. Closed.
5. JavaScript-fallback statement in NOTICE.md: fixed in `0d2ce3a2` (`NOTICE.md:60-69`, W6S-04).
6. `feeAsOfBlock` is now read before the fees (DOC-2, `01d6a70c`; `rg:deployment.ts:208-211`; OD-16). Closed.
7. The structured RPC disclosure now names what the reads before submission show (DOC-3, `01d6a70c`;
   `rg:disclosures.ts:52-57`; OD-17). Closed. The payee's view of a self-submitted transfer was corrected with it (DOC-4,
   `rg:disclosures.ts:84-86`).
8. `ev:port-e2e.json` keeps the earlier runs in `runs[]`; its `summary` is the last committed run (2026-12-31 on
   `ba52f807b`, 80 of 80 checks). The number of evidence checks and the number of node tests of the harness are
   different units.
9. The UI decisions R1-F-* and UI-* are now in `rg-dev:143-164` as well as in the source comment
   (`rg:ui-model.ts:10-32`); a test compares the two lists (UI-V2-09 in `rg:ui-model-r2.test.ts`). Closed.
10. `rec-readme:470-475` now describes the abandon rule for a reverted, unspent spend (OD-14). Closed.
11. `NOTICE.md` called the 95 vulnerable packages of the harness "advisories". It now says 95 packages and 85 advisory
    entries (`NOTICE.md:75-76`). Closed.
12. `NOTICE.md` said that 142 packages ship no licence file. It now says 110 without a licence file, and 32 that are
    flagged for LGPL-3.0 or GPL-3.0 (`NOTICE.md:36-37`). Closed.
13. The harness check `b.reconcileNoHash.needsScan` expected the answer of the code before pass 2. It is replaced by
    `b.reconcileNoHash.fullLogSearchConfirms(R2-E2E)` and `b.reconcileNoHash.logsDown.needsScan`
    (`ev:port-e2e.json` `checks`; REG-INFO-1). Closed.
14. `rg-dev:45` and the README of the package had old texts about W6-CRYPTO-05, W6S-03 and `THIRD_PARTY.md`. Both now
    say that the exception is open (OD-09). Closed.

## Appendix C: decision ids and where the owner decides them

Kinds: ACCEPTED-RESIDUAL (a gap kept), OWNER DECISION (an open question with a conservative default), default (a
conservative choice that needs confirmation, `rg-dev:24`), none (additive or test-only change, no question).

| R1 id | Source | Kind | Decision |
|---|---|---|---|
| R1-W6-04 | `sp-dev:34` | ACCEPTED-RESIDUAL | OD-14 |
| R1-W6-13 | `sp-dev:35` | none | OD-23 |
| R1-W6-09 | `sp-dev:36` | ACCEPTED-RESIDUAL | OD-14 |
| R1-W6-07 | `sp-dev:37` | OWNER DECISION | OD-13 |
| R1-W6S-10 | `sp-dev:38` | OWNER DECISION + ACCEPTED-RESIDUAL | OD-13 |
| R1-RG-REC-05 | `sp-dev:39` | none | OD-23 |
| R1-W6-08 | `sp-dev:40` | none (adapter duty, done: `rg:provider.ts:855-861`) | OD-23 |
| R2-VERSION | `rg-dev:69` | default (0.2.0 approvals void) | OD-13 |
| R2-REG-02 | `rg-dev:71`, `sp-dev:62` | none expected | OD-14 |
| R2-REG-03 | `rg-dev:72` | ACCEPTED-RESIDUAL (evidence comes from the RPC) | OD-14 |
| R2-REG-08 / 08b | `rg-dev:77`, `sp-dev:64` | OWNER DECISION | OD-14 |
| R2-REG-09 | `rg-dev:78`, `sp-dev:63` | OWNER DECISION | OD-14 |
| R2-REG-4 | `rg-dev:79`, `rec-readme:491-492` | integration duty | OD-18 |
| R2-NEW-03 | `rg-dev:91`, `sp-dev:66` | ACCEPTED-RESIDUAL (no evidence, no way on) | OD-14 |
| R2-NEW-06 | `rg-dev:94`, `sp-dev:67` | ACCEPTED-RESIDUAL | OD-14 |
| R2-NEW-07 | `rg-dev:95`, `sp-dev:68` | OWNER DECISION | OD-14 |
| R2-FV-01 | `rec-readme:486-488` | default (90 days) | OD-18 |
| R2-REG-2 | `rec-readme:490` | OWNER DECISION (default off) | OD-18 |
| AB2-R3-02 | `rg-dev:107`, `sp-dev:76` | OWNER DECISION (text and rule) | OD-14, OD-18 |
| AB2-R3-08 | `rg-dev:111` | ACCEPTED-RESIDUAL | OD-14 |
| C2V2-05 | `rg-dev:116` | default (no lookup, no acceptance) | OD-18 |
| C2V2-06 | `rg-dev:117` | ACCEPTED-RESIDUAL | OD-18 |
| RV-C2-06 | `rec-readme:451-452` | closed later by C2V2-04 (`rg-dev:115`) | OD-18 |
| R1-W3 | `sp-dev:41` | none (additive) | OD-23 |
| R1-W5 (settlement-provider) | `sp-dev:42` | ACCEPTED-RESIDUAL | OD-10, OD-20 |
| R1-floor | `sp-dev:43` | OWNER DECISION | OD-18 |
| R1-INT-JOURNAL | `sp-dev:51` | none (additive) | OD-23 |
| R1-INT-RG-PRIV-02 | `sp-dev:52`, `rg-dev:58` | OWNER DECISION | OD-12 |
| R1-INT-W6-04 | `sp-dev:53`, `rg-dev:57` | OWNER DECISION + ACCEPTED-RESIDUAL | OD-14 |
| R1-W1c-D1 | `rg-dev:29` | ACCEPTED-RESIDUAL | OD-07 |
| R1-W6-04-DEPOSIT | `rg-dev:30` | default (double pay possible) | OD-14 |
| R1-W6-04-REPLAY | `rg-dev:31` | superseded by R1-INT-W6-04 | OD-14 |
| R1-W6-04-RETRY | `rg-dev:32` | default | OD-14 |
| R1-W6-CRYPTO-01 | `rg-dev:33` | ACCEPTED-RESIDUAL | OD-15 |
| R1-W6-CRYPTO-02 | `rg-dev:34` | default | OD-23 |
| R1-W6-CRYPTO-03 | `rg-dev:35` | ACCEPTED-RESIDUAL | OD-19 |
| R1-W6-CRYPTO-04 | `rg-dev:36` | ACCEPTED-RESIDUAL | OD-16 |
| R1-W6S-06 | `rg-dev:37` | ACCEPTED-RESIDUAL | OD-19 |
| R1-W6-02 | `rg-dev:38` | default | OD-17 |
| R1-W6-10 | `rg-dev:39` | default | OD-18 |
| R1-RG-PRIV-02 | `rg-dev:40` | ACCEPTED-RESIDUAL | OD-12 |
| R1-RG-REC-02 | `rg-dev:41` | default | OD-18 |
| R1-W5 (settlement-railgun) | `rg-dev:42` | default (watchdog values) | OD-10 |
| R1-W6S-05 | `rg-dev:43` | OWNER DECISION | OD-03 |
| R1-VERSION | `rg-dev:44` | default (0.1.0 approvals void) | OD-13 |
| R1-W6-CRYPTO-05 / W6S-03 | `rg-dev:45` | OPEN, waits for ADR-0032 | OD-09 |
| R1-INT-WIRING | `rg-dev:55` | none (no check relaxed) | OD-18 |
| R1-INT-BINDINGS | `rg-dev:56` | none | OD-18 |
| R1-INT-RETRY-TREE | `rg-dev:59` | default (stricter retry rule) | OD-14 |
| R1-INT-TESTKIT | `rg-dev:60` | none (test-only) | OD-23 |
| R1-RG-REC-01 (residual) | `rec-readme:462-464` | ACCEPTED-RESIDUAL | OD-18 |
| R1-RG-REC-01 (gate F1b) | `rec-readme:465-466` | ACCEPTED-RESIDUAL | OD-18 |
| R1-RG-REC-03 | `rec-readme:467` | superseded by R2-FV-01 | OD-18 |
| R1-RG-PRIV-03 | `rec-readme:468-469` | ACCEPTED-RESIDUAL | OD-12 |
| R1-W6-03 | `rec-readme:470-475` | default | OD-18 (abandon: OD-14) |
| R1-W6-03 (residual) | `rec-readme:476-479` | ACCEPTED-RESIDUAL | OD-18 |
| R1-W6-04 (restore) | `rec-readme:480-481` | default | OD-14 |
| R1-RG-INFO-01 | `rec-readme:482` | none (seal context moved to the provider, FIXED) | OD-23 |
| R1-F-OBSERVER | `rg:ui-model.ts:13-14` | default | OD-12 |
| R1-F-DEVICE-ACK | `rg:ui-model.ts:15-16` | default | OD-12 |
| R1-F-CONSENT | `rg:ui-model.ts:17-18` | default | OD-17 |
| R1-F-AUTH | `rg:ui-model.ts:19` | default | OD-13 |
| R1-F-RUNTIME | `rg:ui-model.ts:20-21` | default | OD-10, OD-20 |
| R1-F-WATCHED | `rg:ui-model.ts:22` | default | OD-14 |
| R1-F-FEE-BLOCK | `rg:ui-model.ts:23` | default | OD-16 |
| R1-F-ERRORS | `rg:ui-model.ts:24` | default | OD-12 |
| UI-MATCHING-DEPOSIT, UI-GIVE-UP, UI-UNKNOWN | `rg-dev:159`, `:162-163` | default | OD-14 |
| UI-REVIEW-SUBJECT | `rg-dev:160` | default | OD-23 |
| UI-LOSS-INPUTS, UI-BACKUP-LIMIT | `rg-dev:161`, `:164` | default | OD-18 |
| WP1-VKEY, WP1-VERIFIER | `rg-dev:171`, `:176` | ACCEPTED-RESIDUAL | OD-19 |
| WP1-VALUES, WP1-QUEUE, WP1-CREATE, WP1-START, WP1-SCAN-END | `rg-dev:170-175` | default or residual | OD-23 |
| WP2 (runtime S1 to S11, P1 to P9) | `rt:DEVIATIONS.md:9-19`, `:37-45` | design differences | OD-10, OD-11, OD-19 |
| Runtime S12 (a second tree or a full store ends the runtime) | `rt:DEVIATIONS.md:20` | residual | OD-23 |
| Runtime D1 to D6 | `rt:DEVIATIONS.md:26-31` | residual | OD-12 |
| W4-RUNTIME-01 (guards for databases and locks) | `rt:DEVIATIONS.md:49-52` | residual | OD-10 |
| WP3-V2 (payment tag key in the backup file), WP3-V6 | `apps/web/DEVIATIONS.md`, "RAILGUN app storage" | OWNER DECISION, residual | OD-12 |
| WP4-D1 to WP4-D5, WP4-T10, WP4-V1, WP4-V3 | `rg-dev:184-191` | default or residual (request text is not encrypted; the key proves no identity) | OD-23 |
| Harness P1 (memdown only) | `h-dev:39` | default | OD-12 |
| Harness P2 (hash loaded artifact bytes) | `h-dev:40` | default | OD-19 |
| Harness P3 (abort cannot cancel the SDK call) | `h-dev:41` | ACCEPTED-RESIDUAL | OD-10 |
| Harness P4 (gas estimate reused within 5 minutes, only while a new one is at most 10 percent higher) | `h-dev:42` | none | OD-23 |
| Harness P5 (`poiLists` refuses on Hardhat) | `h-dev:43` | default | OD-07 |
| Harness P6 (test sealer is not encryption) | `h-dev:44` | default | OD-12 |
| Harness P7 to P9 (runner and expectation changes) | `h-dev:45-47` | none | OD-23 |
| Harness P10, P11 (digest check, creation block of the payee) | `h-dev:48-49` | none | OD-23 |
| W4-FUNDS-1 (withdrawal to a token contract) | `rg-dev:128` | ACCEPTED-RESIDUAL (a token outside the policy is not known) | OD-23 |
| W4-FUNDS-2 (search windows) | `rg-dev:129` | ACCEPTED-RESIDUAL | OD-14 |
| W4-FUNDS-3 (balance is read before a deposit) | `rg-dev:130` | ACCEPTED-RESIDUAL (it can change after the check) | OD-23 |
| W4-GATES-1 (committed 01x02 key) | `rg-dev:131` | OWNER DECISION | OD-03 |
| W5-REQUEST-4 (the result names the transaction that is on the chain) | `rg-dev:140` | none (a real speed-up was not tested) | OD-23 |
| W5-LEADS-2 (block list is read for a deposit quote) | `rg-dev:141` | ACCEPTED-RESIDUAL (a token blocked after the approval still costs its fee) | OD-23 |
| W5-LEADS-3 (older copy of the database after a stop of the whole browser) | `apps/web/DEVIATIONS.md`, "RAILGUN app storage" | OWNER DECISION, residual | OD-12 |
| E2E-RG-02 (12 words at each unlock after a restore with a file) | `apps/web/DEVIATIONS.md`, "RAILGUN view" | OWNER DECISION | OD-18 |
| W4-PEOPLE-03 (approval that is left over) | `apps/web/DEVIATIONS.md`, "RAILGUN view" | OWNER DECISION | OD-27 |

Recovery limitations that are owner decisions without an own id: an `unresolved` or `journal-missing` intent blocks
spend with no time limit (`rec-readme:441-444`, OD-14 and OD-18); the inventory is not in the shipped backup format
(`rec-readme:149-151`, OD-18); an old journal copy that lists a payment as `authorized` or `submitted` after an accepted
loss (OD-18). Decision from the harness report without an R1 id: `--poi-probe` egress (OD-07; `rep:r1b-d.md` OWNER
DECISIONS 3). The production sealer that the same report asked for now exists (OD-12).
