# P13 confidential amounts: requirement inventory and completion matrix (2026-12-09)

Status: research record for mission GP-FHE-FINAL (Worker J part 2). P13 stays dormant: not exported to the app,
settlement refused (`P13_SETTLEMENT_DISABLED`), testnet only (31337, 11155111). Nothing here activates P13, changes
code, pins or claims, or counts as review. AI-assisted inventory; not an independent audit.

Machine-readable twin: `/home/user/research/requirements.json` (same data, full paths). Generated from one data
table so the counts below and the JSON agree.

## 1. What was read

| Ref | Commit | Notes |
|---|---|---|
| `origin/main` | `27b2acd0` | Task base was `1366f40c`; #901 merged on top (merge commit time 2026-12-09T14:37:09Z; tree equals #901 head `c263d247` plus `.claude/settings.json`). All 'main' statuses use `27b2acd0`. |
| PR #866 head | `225c0688` | D1-D8 'accepted' (no signed record). |
| #866 reconciled snapshot | `0223feb4` | Fetched by SHA. Supersedes the head's D1-D8 text with the owner policy used by this mission (D5 randomized fee). Not on the PR head, not merged. |
| PR #922 | `b4f998b0` | `AUDIT_20261209.md`, fixes SA/SB/QA/FZ. |
| PR #902 | `3ddd8c58` | `docs/handoffs/P13_SDK_BOUNDARIES_20261208.md` (verdict BLOCKED). |
| PR #936 | `5fc38b0d` | 2-hour soak evidence. |
| PR #872 | `81b48c21` | CT-C-2 event-log privacy (test-only). |
| PR #882 | `bc607254` | IMPLEMENTATION.md sync. |
| PR #944 | `ced25ca3` | This mission's branch (pushed head): native real-TFHE arithmetic crate, research drafts. The local checkout is at `e3fc1586` (unpushed: harness v2 `f7151b20`, reconciliation draft `467d30cb`, merge of main). |

Source aliases used in the tables (line numbers refer to the named commit):

| Alias | Path |
|---|---|
| `SPEC` | `docs/future/modules/P13-confidential-amounts/SPEC.md` |
| `IMPL` | `docs/future/modules/P13-confidential-amounts/IMPLEMENTATION.md` |
| `Q07` | `docs/future/modules/P13-confidential-amounts/P13-07-QUALIFICATION.md` |
| `Q09` | `docs/future/modules/P13-confidential-amounts/QUALIFICATION_20261209.md` |
| `PM` | `docs/future/modules/P13-confidential-amounts/PRIVACY_MODES.md` |
| `HY` | `docs/future/modules/P13-confidential-amounts/HYBRID_FHE_ZK_RESEARCH_20261203.md` |
| `OF` | `docs/future/modules/P13-confidential-amounts/OPENFHE-EVALUATION.md` |
| `SV` | `docs/future/modules/P13-confidential-amounts/SETTLEMENT-VERIFICATION.md (on main since #901)` |
| `ADR30` | `docs/adr/ADR-0030-p13-confidential-amount-modes.md` |
| `DEV` | `packages/confidential-amounts/DEVIATIONS.md` |
| `CDEV` | `packages/confidential-contracts/DEVIATIONS.md` |
| `STOP` | `docs/ai/STOP_WORK_20261125.md` |
| `OD866` | `origin/claude/p13-owner-decision-brief@225c0688:docs/future/modules/P13-confidential-amounts/OWNER-DECISIONS.md (PR #866 head)` |
| `ADRP866` | `origin/claude/p13-owner-decision-brief@225c0688:docs/future/modules/P13-confidential-amounts/ADR-P13-01-protocol.md (PR #866 head)` |
| `OD866R` | `0223feb4493b2a33171c7f10656dc5d829752e0f:docs/future/modules/P13-confidential-amounts/OWNER-DECISIONS.md (reconciled snapshot, not the #866 head)` |
| `ADRP866R` | `0223feb4493b2a33171c7f10656dc5d829752e0f:docs/future/modules/P13-confidential-amounts/ADR-P13-01-protocol.md (reconciled snapshot)` |
| `AUD922` | `origin/nodata/friendly-hamilton-of2le4@b4f998b0:docs/future/modules/P13-confidential-amounts/AUDIT_20261209.md (PR #922)` |
| `H902` | `origin/qual/p13-sdk-boundaries-20261208@3ddd8c58:docs/handoffs/P13_SDK_BOUNDARIES_20261208.md (PR #902)` |
| `S936` | `origin/qual/p13-tfhe-soak-2h-20261209@5fc38b0d:docs/future/modules/P13-confidential-amounts/evidence/tfhe-sustained-assessment-20261209.md (PR #936)` |
| `H872` | `origin/fix/ct-c-2-event-log-privacy-20261207@81b48c21:docs/handoffs/CT_C_2_EVENT_LOG_PRIVACY_20261207.md (PR #872)` |
| `RS` | `docs/future/modules/P13-confidential-amounts/research-20261209/ (branch nodata/eager-maxwell-ysloxr@ced25ca3, PR #944)` |
| `TA` | `packages/confidential-amounts/native/tfhe-arith/ (branch nodata/eager-maxwell-ysloxr@ced25ca3, PR #944)` |
| `CAS` | `packages/confidential-amounts/src/` |
| `CAQ` | `packages/confidential-amounts/qualification/` |
| `CC` | `packages/confidential-contracts/` |
| `EVD` | `docs/future/modules/P13-confidential-amounts/evidence/` |
| `MISSION` | `GP-FHE-FINAL mission brief (task text; not a repository file)` |

Executed here [E]: the origin/main `27b2acd0` package Vitest suite in a scratch extraction (78 files, 2180 tests:
2179 passed, 1 failed in `src/qual-scripts.test.ts` because the extraction was not a git checkout; that file passed
42/42 in a git-initialised snapshot; coverage not measured), the node qualification tests (82/83 passed; the failure
compares a commit SHA from real repository history), and
`docs/tools/third-party-table.mjs --check` (exit 1). CI on `c263d247` (same P13 tree as main) reports success for
`ts-test (confidential-contracts)`, `ts-test (rest-0..2)` and the Pages verification; checks on `27b2acd0` were still
queued when read. Everything else is read from the named commits.

## 2. Method and formula

- **status_main**: Highest rung reached on origin/main 27b2acd0 on the ladder not-started < implemented < tested < independently-reviewed < merged < release-qualified. 'independently-reviewed' needs a review by a party independent of the authors that is not AI-assisted (owner D8, OD866R:25; AI reviews do not count). No P13 requirement has one, so the strict 'merged' and higher rungs are unreachable today and status_main is one of not-started / implemented / tested.
- **implemented**: An artifact intended to satisfy the requirement exists on origin/main or on a listed open-PR or mission branch. Partial artifacts count; notes say what is missing. For kind decision: the decision is recorded as accepted without a conflicting record. For kind review: the review is complete.
- **tested**: Executed evidence (automated test, qualification receipt or executed reproduction) shows the requirement as stated is met, on main or a listed branch. For kinds decision and review, tested equals implemented.
- **merged**: An implementing artifact is on origin/main 27b2acd0, whatever its review level. This is the flag behind the 'merged' percentage; it is not the strict ladder rung.
- **release_qualified**: Met at the release bar: live testnet qualification under reviewed pins, independent professional review, owner activation decision. No P13 requirement meets it.
- **blockers**: Classes that stop the requirement from reaching its next unmet level up to release qualification, most limiting first. 'none' means repository engineering or merge work only.
- **percent_formula**: pct(area, level) = 100 * |{r in area : flags[level](r)}| / |area|, rounded to one decimal; every requirement has weight 1; no LOC or test counts are used.

Requirement sources: SPEC acceptance A01-A11 and sequence, IMPLEMENTATION remaining work and D1-D8,
P13-07 A01-A05 and Q-* gaps, QUALIFICATION_20261209 section 6, ADR-0030 gates 1-12, DEVIATIONS open items,
SETTLEMENT-VERIFICATION B1-B6, OD-1..OD-6 and CV-01..CV-15, #922 audit findings, #902 remaining items, the #866
decision records, and the mission's tracking areas, including the 17 payment-lifecycle steps. A requirement that
several documents state appears once, with every source listed.

## 3. Completion by area

Columns are percentages of the area's requirements that meet each flag (counts in brackets).

| Area | N | implemented | tested | merged (on main) | release-qualified | status on main (n / i / t) |
|---|---:|---:|---:|---:|---:|---|
| ER External research | 7 | 100.0 (7) | 28.6 (2) | 71.4 (5) | 0.0 (0) | 2 / 4 / 1 |
| DQ Donor qualification | 6 | 66.7 (4) | 50.0 (3) | 0.0 (0) | 0.0 (0) | 6 / 0 / 0 |
| SP Specification | 12 | 58.3 (7) | 50.0 (6) | 58.3 (7) | 0.0 (0) | 5 / 1 / 6 |
| CI Cryptographic implementation | 13 | 69.2 (9) | 69.2 (9) | 61.5 (8) | 0.0 (0) | 5 / 0 / 8 |
| CA Confidential arithmetic | 9 | 66.7 (6) | 55.6 (5) | 55.6 (5) | 0.0 (0) | 4 / 0 / 5 |
| LC Payment lifecycle | 25 | 72.0 (18) | 68.0 (17) | 72.0 (18) | 0.0 (0) | 7 / 1 / 17 |
| CF Confidential fees | 15 | 73.3 (11) | 66.7 (10) | 60.0 (9) | 0.0 (0) | 6 / 0 / 9 |
| BI Browser integration | 8 | 50.0 (4) | 37.5 (3) | 50.0 (4) | 0.0 (0) | 4 / 1 / 3 |
| KM Key management | 8 | 62.5 (5) | 62.5 (5) | 50.0 (4) | 0.0 (0) | 4 / 0 / 4 |
| ES Encrypted storage | 10 | 60.0 (6) | 50.0 (5) | 40.0 (4) | 0.0 (0) | 6 / 0 / 4 |
| RC Recovery | 8 | 37.5 (3) | 37.5 (3) | 37.5 (3) | 0.0 (0) | 5 / 0 / 3 |
| PI Privacy integration | 14 | 78.6 (11) | 71.4 (10) | 64.3 (9) | 0.0 (0) | 5 / 1 / 8 |
| FC FHE/ZK composition | 6 | 50.0 (3) | 33.3 (2) | 50.0 (3) | 0.0 (0) | 3 / 1 / 2 |
| FT Functional testing | 8 | 75.0 (6) | 62.5 (5) | 75.0 (6) | 0.0 (0) | 2 / 1 / 5 |
| RF Real FHE qualification | 11 | 45.5 (5) | 9.1 (1) | 45.5 (5) | 0.0 (0) | 6 / 4 / 1 |
| FU Fuzz | 9 | 88.9 (8) | 66.7 (6) | 77.8 (7) | 0.0 (0) | 2 / 1 / 6 |
| ST Stress | 6 | 100.0 (6) | 100.0 (6) | 100.0 (6) | 0.0 (0) | 0 / 0 / 6 |
| BQ Browser QA | 7 | 28.6 (2) | 28.6 (2) | 28.6 (2) | 0.0 (0) | 5 / 0 / 2 |
| SR Security remediation | 16 | 68.8 (11) | 62.5 (10) | 31.2 (5) | 0.0 (0) | 11 / 1 / 4 |
| PF Performance | 7 | 71.4 (5) | 42.9 (3) | 57.1 (4) | 0.0 (0) | 3 / 2 / 2 |
| MI Main integration | 11 | 81.8 (9) | 63.6 (7) | 36.4 (4) | 0.0 (0) | 7 / 0 / 4 |
| RA Release activation readiness | 7 | 57.1 (4) | 57.1 (4) | 57.1 (4) | 0.0 (0) | 3 / 0 / 4 |
| **All** | 223 | 67.3 (150) | 55.6 (124) | 54.7 (122) | 0.0 (0) | 101 / 18 / 104 |

Strict ladder: 0 requirements are independently reviewed, so 0 % reach the 'merged' or 'release-qualified' rung.

Blocker mentions (a requirement can name several): audit 112, owner-decision 54, none 49, external-infra 48, contract-change 8, ceremony 4.
Primary blocker: audit 93, none 48, owner-decision 42, external-infra 34, contract-change 5, ceremony 1.

Reading the numbers: the high 'tested' share in code areas is fixture, mock and local-crypto evidence. The
unmet rows are owner decisions, live Sepolia infrastructure, contract changes and independent audits, which
engineering in this repository cannot close alone.

## 4. Findings that change the picture

1. #901 is merged (27b2acd0, merge commit time 2026-12-09T14:37:09Z), not open as the brief says. The settlement-verification library and SETTLEMENT-VERIFICATION.md are on main (SP-06, LC-12, MI-04).
2. The owner fee policy (randomized 0.0900-0.3199 %) is recorded only in the #866 reconciled snapshot 0223feb4 (OD866R:22). The #866 head conflicts with it (OD866:17, 'Fee stays in the clear'), and main lists D5 open (IMPL:119). The settlement spec quotes the snapshot (SV:8-11, SV:47-52) (CF-01, MI-08).
3. Randomized fees cannot be enforced on CT-1: the router hard-codes FEE_DIVISOR = 400 (GhostPayConfidentialRouter.sol:37, 203-204). SV:479 and SV:486-490 give the contract change and its approval request (CF-08, blocker contract-change). The client fee model is merged and tested (CF-02..CF-06).
4. #902's adapter finding (182/188 malformed SDK outputs accepted) was measured on a parent that predates the #905 port. Main now applies the P13-33 checks in ZamaBackend.encryptAmount (DEV:279-282). Whether the #902 harness passes on main is UNVERIFIED (CI-07, MI-06). The raw-proof canonicality issue (CI-06) has no GhostPay hook and stays upstream.
5. DEVIATIONS numbering collides: main uses P13-53 for #901 (DEV:420); #922 adds P13-53..P13-55 (MI-05).
6. Stale text on main: ADR30:147 and DEV:276-277 call #888 open (it is merged); IMPLEMENTATION.md and ADR-0030 do not mention the merged #901 verifiers or SETTLEMENT-VERIFICATION.md (IMPL:82-91 item 5, the chain-reading adapter, is still correctly open as LC-12b); the fee copy says 0.25 % (src/future/p13/copy.ts:72, PM:73, PM:145), which D5 would replace (MI-09, CF-07).
7. SPEC:75 treats a recovery guarantee the protocol does not support as a blocking incompatibility. CT-1 unwrap needs a live Zama KMS proof (PM:139-140), so RC-04 is blocked on the protocol, not on engineering.
8. The native tfhe-rs crate on #944 conflicts with the refuse list (OF:39, OD866:59) until the owner clears it (DQ-06). No real-TFHE arithmetic campaign has completed: the v1 smoke summary has all_passed=false (mutant fee-divisor-399 undetected at 2 cases per section), the v1 full run was terminated (exit 143, 74 payment records) and superseded, and the v2 smoke run was still in progress (CA-04).
9. Payment lifecycle: 14 of the 17 mission steps are tested on main at fixture, mock or local-crypto level; not started: LC-10, LC-16 (client signing, receipt); implemented only: LC-17 (fund recovery: unwrap builders, no flow). No step has run against a live network, and the mission fee policy (CF-01, CF-08) is not in any step.

## 5. Requirement inventory

Columns: status on main (`n` not-started, `i` implemented, `t` tested); flags I/T/M/R = implemented, tested,
merged (on main), release-qualified; open PR = PR and the level reached there.

### ER External research (7)

| ID | Requirement | Source | Main | Evidence on main (source; tests) | Open PR | I T M R | Blocker | Notes |
|---|---|---|---|---|---|---|---|---|
| ER-01 | Compare audited existing protocols against confidentiality, recovery, fee and custody needs; record rejected options | SPEC:115, SPEC:19 | i | HY:21-31; HY:204-242; ADR30:74-87; docs/remote/privacy-specs/confidential-tokens.md section 3 (per IMPL:19) ; - | #944 i: RS/DONOR_CENSUS.md (repository census, read-only clones); #866 i: ADRP866:15-21 option table | Y - Y - | none | Read-only source research ([R]); no executed reproduction of the protocol comparison. |
| ER-02 | Survey verifiable FHE and record revisit triggers | ADR30:42-43, ADR30:59-72 | i | HY:160-203 ; - | - | Y - Y - | none | No-go recorded in a Proposed ADR. |
| ER-03 | Evaluate combined FHE plus ZK shielded-settlement options | ADR30:44-45, PM:238-243 | i | HY:204-242; ADR30:74-87 ; - | - | Y - Y - | none | - |
| ER-04 | OpenFHE / FHE repository reuse evaluation with licences, reuse and refuse lists | OF:8-45 | t | OF:21-35; CAS future/p13/he-params.ts ; CAS future/p13/he-params.test.ts; CAS future/p13/he-params.fuzz.test.ts; DEV:182-196 (records 132/132 rows identical, marked [E] in DEVIATIONS; not re-run here) | - | Y Y Y - | audit | - |
| ER-05 | Close the open UNVERIFIED research items (OpenFHE section 4 items 1-5; hybrid research section 8) | OF:46-52, HY:264-276 | n | - ; - | #944 i: RS/CRYPTO_LIBRARIES.md, RS/SDK_NETWORK_TRUST.md address part of the list (partial) | Y - - - | external-infra, none | Live-Sepolia items (signer counts, KMS version, key host, CRS) need network access; documentary items do not. |
| ER-06 | Evaluate cryptographic libraries for client-side encrypted arithmetic (pinned tfhe 1.5.3 WASM has no FheUint64 arithmetic) | MISSION, Q07:76-78 | n | - ; - | #944 t: RS/CRYPTO_LIBRARIES.md with verification log; raw measurements /home/user/research/crypto-measurements.json [E] | Y Y - - | none | Merge pending. |
| ER-07 | Map SDK, WASM and network dependencies and their trust (relayer, KMS, RPC, key host) | Q07:48-59, MISSION | i | Q07:48-59 (source inspection) ; - | #944 i: RS/SDK_NETWORK_TRUST.md (source reads of @fhevm/sdk 0.13.2, @zama-fhe/sdk 3.7.1; nothing live) | Y - Y - | external-infra | Live egress never observed. |

### DQ Donor qualification (6)

| ID | Requirement | Source | Main | Evidence on main (source; tests) | Open PR | I T M R | Blocker | Notes |
|---|---|---|---|---|---|---|---|---|
| DQ-01 | Census and score external FHE / confidential-amount donor repositories with licences | MISSION | n | - ; - | #944 i: RS/DONOR_CENSUS.md; /home/user/research/census.json | Y - - - | none | Clones read as untrusted data; no clone code executed for the census. |
| DQ-02 | Execute the OpenZeppelin confidential-contracts suite and diff it against the pinned 0.5.3 | MISSION | n | - ; - | #944 t: RS/DONOR_EXEC_OPENZEPPELIN.md: 1476 passing, 0 failing; log /home/user/research/oz-test.log | Y Y - - | none | Clone HEAD is ahead of the 0.5.3 release. |
| DQ-03 | Execute zama-ai fhevm-hardhat-template, dapps and fhevm-mocks suites | MISSION | n | - ; - | #944 t: RS/DONOR_EXEC_ZAMA_APPS.md: template 3 passing, dapps hardhat 90 passing, fhevm-sdk 6 passing | Y Y - - | none | dapps install used a non-frozen resolution (disclosed in the record). |
| DQ-04 | Independent audit coverage of OpenZeppelin Confidential Contracts 0.5.1-0.5.3 established | ADR30:114, HY:274 | n | - ; - | #944 n: RS/DONOR_EXEC_OPENZEPPELIN.md section 4 lists vendor audit reports; independence UNVERIFIED, so the requirement is not met | - - - - | audit | Only vendor-run audit reports found; no separate audit of 0.5.1-0.5.3. |
| DQ-05 | D7 licensing decision for Zama BSD-3-Clause-Clear code (no patent grant) | IMPL:120, ADR30:118, IMPL:99-100 | n | - ; - | #866 n: OD866:19 'research and testnet only' conflicts with OD866R:24 'prefer commercially permissive'; neither merged nor signed | - - - - | owner-decision | - |
| DQ-06 | Clear the use of native tfhe-rs code in qualification tooling against the refuse list | OF:39, OD866:59 | n | - ; - | #944 i: TA (tfhe =1.5.3 crate, qualification-only, not a workspace) and a THIRD_PARTY.md row | Y Y - - | owner-decision | The refuse list says 'any tfhe-rs code ... without owner legal review'; no recorded owner clearance found. |

### SP Specification (12)

| ID | Requirement | Source | Main | Evidence on main (source; tests) | Open PR | I T M R | Blocker | Notes |
|---|---|---|---|---|---|---|---|---|
| SP-01 | Initial-phase output: protocol ADR, exact asset representation, audited trust assumptions, recovery analysis, local fixtures | SPEC:19 | i | ADR30:1-150 (Proposed); SV:22-45; IMPL:28-42; IMPL:102-113 ; - | #866 i: ADRP866:23-31 / ADRP866R:24-44 (two conflicting texts) | Y - Y - | owner-decision, audit | Trust assumptions are documented but not audited; the ADR is not accepted. |
| SP-02 | Owner acceptance of ADR-0030 | Q09:97, ADR30:3 | n | - ; - | - | - - - - | owner-decision | - |
| SP-03 | D1 settlement / privacy-method decision | IMPL:117, ADR30:117 | n | - ; - | #866 n: OD866:13 (CT-1 research lane) vs OD866R:18 (user choice Standard/FHE/ZK, ZK preferred, FHE first) | - - - - | owner-decision | - |
| SP-04 | Exact confidential asset representation (ConfidentialAssetV1 with underlying and rate; 'none' for the fixture) | SPEC:43-50, DEV:66-67 | t | CAS future/p13/asset.ts; CAS future/p13/strict.ts; CAS future/p13/units.ts ; CAS future/p13/asset.test.ts; CAS future/p13/units.test.ts | - | Y Y Y - | audit | - |
| SP-05 | Provider capability and prepare contract (AmountSettlementProvider realised as functions) | SPEC:58-64, DEV:63-65 | t | CAS future/p13/gate.ts:68; CAS future/p13/plan.ts ; CAS future/p13/plan.test.ts; CAS future/p13/policy.test.ts | - | Y Y Y - | audit | The chain-reading verifyEvidence half is LC-12b. |
| SP-06 | Executable settlement-verification specification (GP-P13-CV) with acceptance matrix CV-01..CV-15 | SV:1-20, SV:492-512 | t | CAS future/p13/settlement/*.ts ; CAS future/p13/settlement/*.test.ts (25 files) | - | Y Y Y - | audit | Merged with #901 (27b2acd0). Reviews were AI-assisted (SV:3-4). |
| SP-07 | Threat and leakage table with per-route public fields | SPEC:83-91, IMPL:28-42 | t | CAS future/p13/disclosure.ts:101-170 ; CAS future/p13/policy.test.ts; CAS future/p13/audit.test.ts | - | Y Y Y - | audit | - |
| SP-08 | Three-mode catalogue (standard, confidential-fhe, shielded-zk); only standard selectable | ADR30:44-45, ADR30:54-55, PM:3-5 | t | CAS future/p13/modes.ts:165 ; CAS future/p13/modes.test.ts:23-28; CAS future/p13/qual.terms-modes.test.ts | - | Y Y Y - | audit | - |
| SP-09 | D3: the signed invoice commits to the mode or terms digest (ADR-0030 gate 11) | ADR30:46-55, ADR30:123, Q09:61-62, IMPL:118 | n | - ; - | #866 n: OD866:15 'deferred' vs OD866R:21 'versioned confidentiality fields' | - - - - | owner-decision | Until closed, removing terms in transit makes an invoice standard. |
| SP-10 | Halting conditions: unknown manifest, unpinned code, unapproved asset, incompatible decoder, resource limits halt preparation; account/chain/policy changes invalidate review | SPEC:73 | t | CAS future/p13/asset.ts:71-82; CAS future/p13/plan.ts ; CAS future/p13/asset.test.ts; CAS future/p13/plan.test.ts | - | Y Y Y - | audit | - |
| SP-11 | Shared COMMON types (ModuleResult, AssetRefV1, capability descriptor) owned by a shared package | DEV:68, IMPL:20 | n | - ; - | - | - - - - | owner-decision | P13 keeps local copies (deviation P13-3). |
| SP-12 | Alternative FHE adapters CT-2 (Fhenix) and CT-3 (Inco) spiked or formally dropped | DEV:16, ADRP866:31 | n | - ; - | - | - - - - | owner-decision | - |

### CI Cryptographic implementation (13)

| ID | Requirement | Source | Main | Evidence on main (source; tests) | Open PR | I T M R | Blocker | Notes |
|---|---|---|---|---|---|---|---|---|
| CI-01 | Client amount encryption with ZK proof of knowledge through the pinned SDK adapter | Q07:38-42, IMPL:35 | t | CAS backends/zama-sdk.ts:219; CAS backends/zama.ts:128 ; CAS backends/zama-sdk.pins.test.ts; CAS zama.test.ts; EVD tfhe-local-20261208.md (local key/CRS) | - | Y Y Y - | external-infra, audit | Fakes plus local real TFHE only; real SDK runtime glue unverified (DEV:8). |
| CI-02 | Pinned SDK/TFHE WASM provenance and offline artifact verification (Q-ART-3 partial) | Q07:38, Q07:95-103, DEV:173-180 | t | CAS backends/zama-artifacts.ts; CAQ browser-artifacts/verify.mjs ; CAS backends/zama-artifacts.test.ts; CAQ browser-artifacts/verify.test.mjs | - | Y Y Y - | audit | - |
| CI-03 | Reviewed Sepolia FHE public key and CRS pins (Q-ART-1) | Q07:91, Q09:92-93, ADR30:115 | n | CAS backends/zama-artifacts.ts:76 (CT1_FHE_KEY_PINS holds no reviewed pin) ; - | - | - - - - | external-infra, audit | - |
| CI-04 | Verified-key path: encrypt fails closed without a verified key, key metadata bound to chain and relayer, read-back before first encrypt, keyless decrypt sessions | Q09:24, Q09:27-28, DEV:301-338 | t | CAS backends/zama-sdk.ts ; CAS backends/zama-sdk.pins.test.ts; CAS qual.sdk-pins.test.ts | - | Y Y Y - | audit | Residual: read-back covers only the first encrypt and relies on the process-global SDK cache (DEV:323-331). |
| CI-05 | CT-1 evidence structure checks (handle, input proof 1..32 low-s signatures, extraData 0x00, KMS proof v0/v1, uint64) and proof-byte bound | Q09:21-23, DEV:279-300 | t | CAS backends/zama-artifacts.ts:415; CAS backends/zama-artifacts.ts:442; CAS calldata.ts:45 ; CAS backends/zama-evidence.test.ts; CAS calldata.test.ts; CAS backends/fixtures/ct1-kat.json | - | Y Y Y - | audit, external-infra | Structural only; signer sets not verified (Q09:54-55). |
| CI-06 | Canonical raw proven-list bytes before they become handle identities (SDK parser accepts 6/8 suffix or concatenation encodings) | H902:36-37, H902:139, Q07:186-188 | n | CAQ tfhe-provenance.mjs (qualification-only strict helper) ; - | #902 t: H902:33-41 BLOCKED verdict; strict helper repair tested (strict-red/green tap) | Y Y - - | external-infra | Production path has no hook: the raw proof is built and posted inside @fhevm/sdk. |
| CI-07 | Adapter return contract for the encrypt route (one euint64 handle, chain/index/version, proof counts and length, embedded handle, route extraData) | H902:41, H902:74, H902:140 | t | CAS backends/zama-artifacts.ts:415 (applied in ZamaBackend.encryptAmount, DEV:279-293) ; CAS backends/zama-evidence.test.ts | #902 t: 182/188 malformed outputs accepted at source 44ecb5b4, which predates the #905 port | Y Y Y - | audit | #902 measured before #905 (its parent includes main ed1f19d1, an ancestor of #905). Whether the #902 harness now refuses all 188 on main is UNVERIFIED (not re-run). |
| CI-08 | Input-proof attestation: recompute EIP-712 digest, recover pinned signers, enforce threshold | SV:249-255 | t | CAS future/p13/settlement/input-proof.ts:143 ; CAS future/p13/settlement/input-proof.test.ts; CAS future/p13/settlement/input-proof.fuzz.test.ts | - | Y Y Y - | external-infra, audit | Mock signer keys only; live signer pins absent (SV:483 B5). |
| CI-09 | Client-side verification of KMS decryption signatures against pinned KMS signers | SV:35, SV:328-329 | n | - ; - | - | - - - - | external-infra | Today the check runs inside the SDK tkms WASM; verdicts carry 'caller-attested'. |
| CI-10 | A05: changed verifier/backend artifact is an integrity failure with no unpinned fallback | SPEC:105 | t | CAS future/p13/asset.ts:71-82; CAS backends/zama-artifacts.ts:168 ; CAS future/p13/asset.test.ts; CAS backends/zama-artifacts.test.ts | - | Y Y Y - | audit | - |
| CI-11 | Manifest on-chain code-hash pins from a reviewed source (CT-08) | DEV:6, IMPL:85, Q09:92 | n | packages/confidential-amounts/manifest/confidential.testnet.json:21,48,64 (codeHashes not pinned) ; - | - | - - - - | external-infra, audit | - |
| CI-12 | Owner confirms the pinned manifest digest sha256:570c59a0... against an external source | DEV:318-322 | n | - ; - | - | - - - - | owner-decision | - |
| CI-13 | Fixed error messages; no raw SDK, viem or port error (key scalar, amount) propagates | DEV:41-44 | t | CAS backends/zama.ts; CAS backends/zama-sdk.ts ; CAS backends/zama-sdk.security-acceptance.test.ts; CAS backends/zama-artifacts.test.ts | - | Y Y Y - | audit | - |

### CA Confidential arithmetic (9)

| ID | Requirement | Source | Main | Evidence on main (source; tests) | Open PR | I T M R | Blocker | Notes |
|---|---|---|---|---|---|---|---|---|
| CA-01 | Client mirror of the router split fee = floor(t/400), net = t - fee, minimal grossForNet, plan-level conservation | IMPL:69, SPEC:103 | t | CAS future/p13/units.ts:176-190 ; CAS future/p13/units.test.ts; CAS future/p13/fuzz.test.ts | - | Y Y Y - | audit | - |
| CA-02 | A03 / B3: independent range and conservation checks over ciphertexts or proofs | SPEC:67, SPEC:103, Q07:142-144, SV:481 | n | - ; - | - | - - - - | contract-change, ceremony | fhEVM exposes no proof of correct evaluation; needs another protocol relation. |
| CA-03 | On-chain router arithmetic and conservation under the fhEVM mock (seeded fee-split fuzz, boundary amounts, 4 x 40-step sequences) | CDEV:25-26 | t | CC contracts/GhostPayConfidentialRouter.sol:203-204 ; CC test/fuzz.test.ts:30-42; CC test/router.test.ts; .github/workflows/ci.yml:157-160 | - | Y Y Y - | audit, external-infra | Plaintext mock coprocessor only (CDEV:27). |
| CA-04 | Real-TFHE execution of CT-1 settlement arithmetic (div 400, sub, select, ERC7984 _update, FHESafeMath) against an independent oracle with mutation controls | MISSION, Q07:76-78 | n | - ; - | #944 i: TA (cases.rs, fhe_model.rs, oracle.rs) at ced25ca3; v1 smoke summary all_passed=false (mutant fee-divisor-399: 0 disagreements at limit 2); v1 full run terminated (finished.json exit_status 143, 74 payment records, moved to full-superseded-v1); harness v2 is on unpushed local commit f7151b20 and its smoke run had 6 payment records at read time | Y - - - | none, owner-decision | No completed real-TFHE campaign exists. Owner clearance of tfhe-rs use is DQ-06. Raw output: /home/user/research/tfhe-arith/. |
| CA-05 | Differential: fee model at rate 2500 vs confidentialRouterSplit and the 7 mock fixture decryptions (CV-05) | SV:500 | t | CAS future/p13/settlement/fee-terms.ts; CAS future/p13/settlement/fixtures/ct1-mock-v1.json ; CAS future/p13/settlement/vectors.test.ts; CAS future/p13/settlement/fee-terms.test.ts | - | Y Y Y - | audit | - |
| CA-06 | CT-M cleartext ledger executed against the real Solidity on a local chain (CT-09/CT-10 equivalence) | DEV:5, IMPL:85-86 | n | - ; CAS calldata.test.ts (ABI cross-check only; skipped without the contracts ABI) | - | - - - - | none | - |
| CA-07 | R-1 empty-proof replay test and on-chain differential corpus (ADR-0030 gate 4) | ADR30:116, Q09:81, Q09:94, DEV:393-398 | n | - ; - | - | - - - - | none | The Hardhat suite itself runs in CI with solc 0.8.28 (ci.yml:157-160, hardhat.config.ts:28); the R-1 test and corpus do not exist on main. |
| CA-08 | euint64 domain: zero payment refused, overflow refused, exact decimal parse/format, wrapper rate mirror | DEV:72-73, IMPL:69 | t | CAS future/p13/units.ts ; CAS future/p13/units.test.ts | - | Y Y Y - | audit | - |
| CA-09 | Silent zero transfer is never verified as payment | IMPL:42, SV:330-332, SPEC:106 | t | CAS future/p13/lifecycle.ts:89; CAS future/p13/settlement/evidence.ts ; CAS ledger.test.ts; CAS future/p13/settlement/evidence.test.ts; CAS future/p13/lifecycle.test.ts | - | Y Y Y - | audit | - |

### LC Payment lifecycle (25)

| ID | Requirement | Source | Main | Evidence on main (source; tests) | Open PR | I T M R | Blocker | Notes |
|---|---|---|---|---|---|---|---|---|
| LC-00 | Lifecycle state machine (unavailable to verified/reverted) with transition table | SPEC:71 | t | CAS future/p13/lifecycle.ts:18-42 ; CAS future/p13/lifecycle.test.ts | - | Y Y Y - | audit | - |
| LC-01 | Step 1 mode selection: catalogue, selectable filter, terms-bound mode, no substitution or downgrade | PM:28-36, ADR30:46-55, OD866R:18 | t | CAS future/p13/modes.ts:165; CAS future/p13/terms.ts:223; CAS future/p13/terms.ts:266 ; CAS future/p13/modes.test.ts; CAS future/p13/terms.test.ts; CAS future/p13/qual.terms-modes.test.ts | - | Y Y Y - | audit, owner-decision | Absent terms are unauthenticated until D3 (SP-09). |
| LC-02 | Step 2 asset and chain validation before signing (A04): approved list, testnet allow-list, manifest pin, mainnet refused | SPEC:104, DEV:13 | t | CAS future/p13/asset.ts:183; CAS manifest.ts ; CAS future/p13/asset.test.ts; CAS manifest.test.ts; CAS zama.manifest.test.ts | - | Y Y Y - | audit | - |
| LC-02b | D2: one explicitly allowlisted testnet asset pinned (chain, representation, contract evidence) | IMPL:118, OD866:14, OD866R:19 | n | - ; - | - | - - - - | owner-decision, external-infra | Manifest has ghostpay.router null and tokens [] (SV:199-200). |
| LC-02c | No silent wrap, deposit or chain change; public wrap/unwrap amounts disclosed | SPEC:38, OD866:14 | t | CAS payment.ts (wrapWarnings); CAS future/p13/gate.ts:40 (wrap refused) ; CAS misc.test.ts | - | Y Y Y - | audit | - |
| LC-03 | Step 3 invoice preparation: unchanged invoice-schema fixed_token mapping; fixture plan prepare/review/cancel journaled | IMPL:76-77, DEV:80-81 | t | CAS future/p13/invoice.ts:27; CAS future/p13/plan.ts ; CAS future/p13/invoice.test.ts; CAS future/p13/plan.test.ts | - | Y Y Y - | audit | Only ctm-cleartext on 31337 can be prepared. |
| LC-04 | Step 4 encrypted amount bound to payer, router and chain, and to the locked statement | SV:30-31, SV:144-145 | t | CAS backends/zama.ts:128; CAS future/p13/settlement/statement.ts:317 ; CAS zama.test.ts; CAS future/p13/settlement/statement.test.ts | - | Y Y Y - | external-infra, audit | No live encryption against the network key. |
| LC-05 | Step 5 encrypted fee computed on-chain from the transferred amount (CT-1 FHE.div(t,400), FHE.sub) | SV:33, SV:64 | t | CC contracts/GhostPayConfidentialRouter.sol:36-39; CC contracts/GhostPayConfidentialRouter.sol:203-204 ; CC test/fuzz.test.ts:30-42 | - | Y Y Y - | audit, external-infra | Fixed 25 bp only; D5 randomized fee is CF-08. |
| LC-06 | Step 6 recipient authorization: seller-signed confidential terms bound to invoice digest, chain and signer; seller expectation | ADR30:46-55, SV:182-195 | t | CAS future/p13/terms.ts:190-266; CAS future/p13/settlement/statement.ts:485-504 ; CAS future/p13/terms.test.ts; CAS future/p13/settlement/statement.test.ts | - | Y Y Y - | audit, owner-decision | - |
| LC-07 | Step 7 payment authorization: payer statement locked once (commitments, fee terms, deadline, pins digest) | SV:122-170 | t | CAS future/p13/settlement/statement.ts:317 ; CAS future/p13/settlement/statement.test.ts; CAS future/p13/settlement/statement.property.test.ts | - | Y Y Y - | audit, owner-decision | authorizePlan still returns P13_SETTLEMENT_DISABLED (plan.ts:180). |
| LC-08 | Step 8 ciphertext validation before transaction construction (input-proof layout against the authorized handle; evidence checks) | SV:155-158, SV:226-247, Q09:21 | t | CAS future/p13/settlement/input-proof.ts:71; CAS backends/zama-artifacts.ts:415 ; CAS future/p13/settlement/input-proof.test.ts; CAS backends/zama-evidence.test.ts | - | Y Y Y - | audit, external-infra | Raw-proof canonicality is CI-06. |
| LC-09 | Step 9 transaction construction: payConfidential calldata with pinned router and token, byte-equal calldata binding | SV:172-180, DEV:21-29 | t | CAS calldata.ts:107; CAS future/p13/settlement/statement.ts:406 ; CAS calldata.test.ts; CAS future/p13/settlement/statement.test.ts | - | Y Y Y - | external-infra, audit | With the shipped manifest every CT-1 builder refuses (no router pinned). |
| LC-10 | Step 10 client signing of the authorized transaction by the payer wallet | SPEC:71, MISSION | n | CAS future/p13/gate.ts:40 ('sign' is in the refused SETTLEMENT list) ; - | - | - - - - | owner-decision | 'sign' is refused with P13_SETTLEMENT_DISABLED; the qualification fence refuses transaction signing (DEV:140-142). |
| LC-11 | Step 11 authorized on-chain settlement (router: deadline, token allow-list, operator window at most 900 s, announcement) | CDEV:16-21, DEV:12, DEV:33-35 | t | CC contracts/GhostPayConfidentialRouter.sol; CAS calldata.ts:57-74 ; CC test/router.test.ts; CAS calldata.test.ts | - | Y Y Y - | external-infra, audit, owner-decision | Mock only; client submit refused; no Sepolia deployment (RF-06). |
| LC-12 | Step 12 settlement verification (A06): payer and seller evidence verifiers; SDK success, hash, handle or decryption alone never positive | SPEC:106, SV:257-359, DEV:85-87 | t | CAS future/p13/settlement/evidence.ts:653; CAS future/p13/settlement/evidence.ts:719; CAS payment.ts:113; CAS future/p13/lifecycle.ts:89 ; CAS future/p13/settlement/evidence.test.ts; CAS future/p13/settlement/evidence.adversarial.test.ts; CAS payment.provenance.test.ts | - | Y Y Y - | audit, external-infra | Verdict trust is 'trust-based', never 'proven' (SV:24-26). |
| LC-12b | Chain-reading evidence adapter: receipts, logs and decrypt results through an approved transport | IMPL:86-87, DEV:63-65, DEV:156-158 | n | - ; - | - | - - - - | owner-decision, external-infra | Verifiers take caller-supplied snapshots; no RPC/transport adapter exists. |
| LC-13 | Step 13 discovery codec: confidential announcement metadata (viewTag, 0x5bebed7e, token, handle) | SV:295-296 | t | CAS metadata.ts:25-62 ; CAS metadata.test.ts | - | Y Y Y - | audit | - |
| LC-13b | Discovery integration: payee scan finds confidential payments | IMPL:22, SV:188-189 | n | - ; - | - | - - - - | owner-decision | No scanner or app wiring. |
| LC-14 | Step 14 authorized decryption: EIP-712 permit by the stealth key, handle check before unseal, scheduler with random gaps | DEV:9, DEV:11, DEV:45-48, Q07:42 | t | CAS backends/zama.ts; CAS decrypt.ts:69; CAS qualification/composition.ts:318 ; CAS decrypt.test.ts; CAS qualification/composition.test.ts | - | Y Y Y - | external-infra, audit | Fakes only; no KMS. |
| LC-15 | Step 15 reconciliation: reload reconciliation, reorg rollback (A09), registry-to-record comparison | SPEC:109, SV:425-446, DEV:238-243 | t | CAS future/p13/store.ts:451; CAS future/p13/settlement/registry.ts:644 ; CAS future/p13/lifecycle.scenario.test.ts; CAS future/p13/settlement/registry.crash-recovery.test.ts | - | Y Y Y - | audit | - |
| LC-16 | Step 16 receipt: a user-facing confidential payment receipt | MISSION | n | - ; - | - | - - - - | none | Settlement verdicts are private device data (SV:350-359); no receipt artifact exists. |
| LC-17 | Step 17 fund recovery: rescan, KMS decrypt, unwrap and finalizeUnwrap back to the underlying | IMPL:108-109, PM:135-141, Q07:148-150 | i | CAS calldata.ts:135; CAS calldata.ts:153 ; - | - | Y - Y - | external-infra, owner-decision | Builders only; the recovery flow is untested; unwrap needs a live KMS proof. |
| LC-18 | Local intent reservation: one registry entry per invoice, unique (chainId, txHash) | SV:361-399 | t | CAS future/p13/settlement/registry.ts:382 ; CAS future/p13/settlement/registry.test.ts; CAS future/p13/settlement/registry.model-fuzz.test.ts | - | Y Y Y - | audit | - |
| LC-18b | Protocol-level intent replay prevention (router nullifier keyed by intentNonce, B2) | SV:37, SV:480 | n | - ; - | - | - - - - | contract-change, audit | - |
| LC-19 | OD-5 end of a refused authorization; OD-6 registry archive and manual-review resolution | SV:452-459, SV:484 | n | - ; - | - | - - - - | owner-decision | - |

### CF Confidential fees (15)

| ID | Requirement | Source | Main | Evidence on main (source; tests) | Open PR | I T M R | Blocker | Notes |
|---|---|---|---|---|---|---|---|---|
| CF-01 | D5 owner fee policy accepted: randomized 0.0900-0.3199 %, 4 dp, sender or recipient, disclosed and locked at authorization, exact integer, confidential fee required | OD866R:22, SV:47-52, MISSION | n | - ; - | #866 n: OD866:17 'fee stays in the clear' (PR head) conflicts with OD866R:22 | - - - - | owner-decision | On main IMPL:119 and ADR30:117 list D5 open; SV quotes unmerged text (SV:8-11). |
| CF-02 | Rate representation ratePpm in [900, 3199], 4-dp formatting, strict refusal (CV-02) | SV:54-57, SV:497 | t | CAS future/p13/settlement/fee-terms.ts:33-43 ; CAS future/p13/settlement/fee-terms.test.ts | - | Y Y Y - | audit | - |
| CF-03 | Uniform CSPRNG rate sampling once per intent (CV-03) | SV:77-84, SV:498 | t | CAS future/p13/settlement/fee-terms.ts:79-95 ; CAS future/p13/settlement/fee-terms.exhaustive.test.ts | - | Y Y Y - | audit, contract-change | Sampled on the payer device; unenforced on CT-1 (B1). |
| CF-04 | Sender-pays / recipient-pays exact gross and expected net; responsibility derived from invoice feePolicy (CV-01) | SV:66-72, SV:496 | t | CAS future/p13/settlement/fee-terms.ts:51; CAS future/p13/settlement/fee-terms.ts:191; CAS future/p13/settlement/fee-terms.ts:204 ; CAS future/p13/settlement/fee-terms.exhaustive.test.ts; CAS future/p13/settlement/fee-terms.property.test.ts | - | Y Y Y - | audit | - |
| CF-05 | Overflow boundary per rate and interim dust rule decided before sampling (CV-02, CV-04) | SV:68, SV:93, SV:497, SV:499 | t | CAS future/p13/settlement/fee-terms.ts ; CAS future/p13/settlement/fee-terms.test.ts | - | Y Y Y - | owner-decision | Final dust rule is OD-3. |
| CF-06 | Fee terms bound into the locked statement and disclosure digest; never resampled on retry or reload | SV:80-81, SV:96-103, SV:147 | t | CAS future/p13/settlement/statement.ts:317 ; CAS future/p13/settlement/statement.test.ts | - | Y Y Y - | audit | - |
| CF-07 | Disclosure copy for the randomized fee (rate, fee amount, who pays, effective %) replacing the 0.25 % copy | SV:96-103, PM:145 | n | CAS future/p13/copy.ts:21,38,72 (current copy states 0.25 %) ; - | - | - - - - | owner-decision | - |
| CF-08 | On-chain enforcement of the randomized rate: new immutable router with bounded plaintext ratePpm in its event; fee terms in a new signed-terms version (B1) | SV:38, SV:479, SV:486-490 | n | - ; - | - | - - - - | contract-change, owner-decision, audit | CT-1 router hard-codes FEE_DIVISOR = 400 (GhostPayConfidentialRouter.sol:37). |
| CF-09 | Exact randomized-fee formula on euint64 without widening: floor(t/D)*r + floor((t mod D)*r/D) | SV:479 | n | CAS future/p13/settlement/fee-terms.ts:149 (plaintext bigint model only) ; - | #944 i: TA src/feepolicy.rs (real TFHE design evidence; cargo unit test of the plaintext identity; no recorded TFHE run output found) | Y - - - | none, contract-change | - |
| CF-10 | A10: unenforceable fee terms refused; no transparent fee fallback | SPEC:95, SPEC:110, SV:110-116 | t | CAS future/p13/settlement/fee-terms.ts:216; CAS future/p13/gate.ts ; CAS future/p13/policy.test.ts; CAS future/p13/settlement/fee-terms.test.ts | - | Y Y Y - | audit | - |
| CF-11 | OD-1..OD-4 decided (fee basis, rounding, dust, replace vs add) | SV:86-94 | n | - ; - | - | - - - - | owner-decision | - |
| CF-12 | CT-1 fixed path exact: rate 2500 equals floor(t/400); zero fee below 400 | SV:59-73 | t | CAS future/p13/settlement/fee-terms.ts:62 ; CAS future/p13/settlement/vectors.test.ts | - | Y Y Y - | audit | - |
| CF-13 | Fee-recipient residual disclosed in the NOT-protected copy (CT-03, spec R-4; SA-06) | IMPL:41-42, AUD922:34 | n | - ; - | #922 t: regression.audit-SA-06.test.ts; router NatSpec comment | Y Y - - | none | - |
| CF-14 | Encrypted fee aggregation with 7-day epoch flush (epochStart semantics) | CDEV:17 | t | CC contracts/GhostPayConfidentialRouter.sol:39; CC contracts/GhostPayConfidentialRouter.sol:169 ; CC test/router.test.ts | - | Y Y Y - | audit | Open edge tests are SR-10 (QA-07). |
| CF-15 | Fee confidentiality: fee handles not public; only the fee recipient decrypts epoch totals | OD866R:22, IMPL:41-42, SV:36 | t | CC contracts/GhostPayConfidentialRouter.sol ; CC test/router.test.ts | - | Y Y Y - | owner-decision, audit | Low traffic reveals gross within 400 units (CT-03). D5 text conflict is CF-01. |

### BI Browser integration (8)

| ID | Requirement | Source | Main | Evidence on main (source; tests) | Open PR | I T M R | Blocker | Notes |
|---|---|---|---|---|---|---|---|---|
| BI-01 | apps/web composition behind a flag, outside the lean artifact, with consent UI, i18n and accessibility | IMPL:89-90 | n | apps/web/scripts/localBuildProfile.test.mjs:242 (P13 dist path classified FUTURE) ; - | - | - - - - | owner-decision | STOP:41 forbids activating experimental privacy packages. |
| BI-02 | Release exclusion: Pages bundle excludes confidential-amounts and @zama-fhe | Q07:45-46 | t | scripts/pages/verify-pages-site.mjs:51 ; apps/web/scripts/localBuildProfile.test.mjs:242; CI 'Build and verify the Pages site' (success on c263d247) | - | Y Y Y - | none | - |
| BI-03 | Browser constraints accepted: CSP worker-src 'self' blob:, no COEP on Pages, about 50 MB key download, no-new-egress line (gate 7) | ADR30:119, Q09:98-99 | n | - ; - | - | - - - - | owner-decision | - |
| BI-04 | Pinned TFHE WASM encrypt+prove in Chromium, Firefox and WebKit (local key and CRS) | Q07:196-202 | t | CAQ tfhe-browser.mjs ; EVD tfhe-local-20261208.json; EVD tfhe-local-firefox-20261208.json; EVD tfhe-local-webkit-20261208.json | - | Y Y Y - | external-infra, audit | 64-bit local CRS, not the network CRS. |
| BI-05 | A11 browser cancellation: a stale proof or decrypt result cannot enter a new identity session | SPEC:111, IMPL:61-63, Q07:41-42 | t | CAS future/p13/lifecycle.ts; CAS qualification/authority.ts:91 ; CAS future/p13/plan.test.ts; CAS qualification/authority.test.ts; CAS qualification/composition.test.ts | - | Y Y Y - | audit | - |
| BI-06 | Exact application-build artifact verification and SDK worker execution (Q-ART-3 remainder) | Q07:101-103 | n | - ; - | - | - - - - | owner-decision | No app build includes P13. |
| BI-07 | SDK worker and WASM-thread behaviour measured in a real session (Q-THREAD-1) | Q07:131-132 | n | - ; - | - | - - - - | external-infra | - |
| BI-08 | Pinned key actually used for every encrypt despite the process-global SDK key cache (Q-ART-2) | Q07:92-94, DEV:128-129, DEV:323-331 | i | CAS backends/zama-sdk.ts (first-encrypt read-back) ; - | - | Y - Y - | external-infra | Read-back covers the first encrypt only. |

### KM Key management (8)

| ID | Requirement | Source | Main | Evidence on main (source; tests) | Open PR | I T M R | Blocker | Notes |
|---|---|---|---|---|---|---|---|---|
| KM-01 | P06 key-role separation (view and decrypt roles), a hard dependency | SPEC:10, IMPL:85, ADR30:120, OD866R:23 | n | - ; - | - | - - - - | owner-decision | No P06 package on main (packages/ listing at 27b2acd0). |
| KM-02 | Record key: non-extractable WebCrypto AES-256-GCM key from the composition root | IMPL:46-47 | t | CAS future/p13/cipher.ts:41-49 ; CAS future/p13/store.test.ts; packages/confidential-amounts/browser/run.mjs | - | Y Y Y - | audit | - |
| KM-03 | D6 record-key custody and derivation (profile-key derivation vs separated roles; backup inclusion) | IMPL:87-88, IMPL:120, DEV:69-70 | n | - ; - | #866 n: OD866:18 vs OD866R:23 conflict | - - - - | owner-decision | - |
| KM-04 | Stealth key unsealed only after the decrypt handle check; one SDK session; adapter zeroizes | DEV:11, DEV:142-143 | t | CAS backends/zama.ts ; CAS zama.test.ts; CAS qualification/composition.test.ts | - | Y Y Y - | audit | - |
| KM-05 | Stealth key unsealed only under a granted, checked session lease (SA-04) | AUD922:32 | n | - ; - | #922 t: regression.audit-SA-04.test.ts | Y Y - - | none | - |
| KM-06 | userDecrypt checks that the unsealed key belongs to signer.address (SA-08) | AUD922:36 | n | - ; - | - | - - - - | none | - |
| KM-07 | SecretAmount guardrail and payload scanner | IMPL:52-53 | t | CAS future/p13/secret.ts:13; CAS future/p13/secret.ts:83 ; CAS future/p13/secret.test.ts | - | Y Y Y - | audit | - |
| KM-08 | Session authority: one SDK lease per unlocked session, epoch bump on lock/unlock, revoked authority checked before effects | Q07:41, DEV:147-150 | t | CAS qualification/authority.ts:91 ; CAS qualification/authority.test.ts; CAS qualification/authority.model-fuzz.test.ts | - | Y Y Y - | audit | - |

### ES Encrypted storage (10)

| ID | Requirement | Source | Main | Evidence on main (source; tests) | Open PR | I T M R | Blocker | Notes |
|---|---|---|---|---|---|---|---|---|
| ES-01 | GPC1 envelopes: AES-256-GCM with AAD binding id, revision and namespace; compare-and-set; corrupt reporting | IMPL:54-55, IMPL:75, DEV:69-70 | t | CAS future/p13/store.ts:146; CAS future/p13/cipher.ts:49 ; CAS future/p13/store.test.ts; CAS future/p13/store.recovery-integrity.test.ts | - | Y Y Y - | audit | - |
| ES-02 | Production IndexedDB KvPort in the package | IMPL:89, OD866:24 | n | packages/confidential-amounts/browser/harness.ts:55 (test harness only) ; - | - | - - - - | owner-decision | - |
| ES-03 | Cross-session rollback protection with a trusted monotonic anchor | DEV:76-77, IMPL:55-56, OD866R:23 | n | - ; - | - | - - - - | owner-decision, external-infra | OD866R:23: an ordinary local counter does not prove protection. |
| ES-04 | Record cap (10,000) and paged export (1,000 per backup) | DEV:88-90 | t | CAS future/p13/store.ts ; CAS future/p13/store.test.ts | - | Y Y Y - | audit | - |
| ES-05 | One transaction hash settles at most one record; salted claim keys; lost salt fails closed | DEV:364-384, Q09:33-34 | t | CAS future/p13/store.ts ; CAS future/p13/settlement-claims.test.ts; CAS future/p13/qual.claims.test.ts | - | Y Y Y - | audit | - |
| ES-06 | FZ-01 salt-removal race closed (claim format records its salt) | AUD922:48, AUD922:74-79, AUD922:102-105 | n | - ; - | #922 i: narrowed only: salt-removal-race still fails at case 866 | Y - - - | owner-decision, audit | Owner accepted it as a settlement-activation blocker (AUD922:102-105). |
| ES-07 | Sealed settlement registry: compare-and-set, size bounds, descent (rollback) rule | SV:361-413 | t | CAS future/p13/settlement/registry.ts:382 ; CAS future/p13/settlement/registry.test.ts; CAS future/p13/settlement/registry.model-fuzz.test.ts | - | Y Y Y - | audit | - |
| ES-08 | Registry key class added to the browser key-class check, or a separate store | DEV:420-434, SV:366-371 | n | - ; - | - | - - - - | none | - |
| ES-09 | Archival or deletion design for records beyond the cap | DEV:89-90 | n | - ; - | - | - - - - | owner-decision | - |
| ES-10 | Same-store concurrency correctness (FZ-02, FZ-03, FZ-04) | AUD922:49-51 | n | - ; - | #922 t: regression.audit-FZ-02/03/04 tests; evidence/audit-concurrency-rerun-20261209.md | Y Y - - | none | - |

### RC Recovery (8)

| ID | Requirement | Source | Main | Evidence on main (source; tests) | Open PR | I T M R | Blocker | Notes |
|---|---|---|---|---|---|---|---|---|
| RC-01 | Records survive reload and restore from a ciphertext-only backup (same key and namespace); staged import | IMPL:104-107 | t | CAS future/p13/store.ts ; CAS future/p13/store.test.ts; CAS future/p13/store.recovery-integrity.test.ts; packages/confidential-amounts/browser/run.mjs | - | Y Y Y - | audit | - |
| RC-02 | A07 local outage recovery (network and storage port unavailable) | SPEC:107, Q07:148-149 | t | CAS future/p13/store.ts ; CAS future/p13/outage.recovery.test.ts:80; CAS future/p13/outage.recovery.test.ts:137 | - | Y Y Y - | audit | - |
| RC-03 | Recovery after a real protocol outage or device loss; payments found again by rescan | Q07:149-150 | n | - ; - | - | - - - - | external-infra | - |
| RC-04 | Independently recoverable plan before deposit or wrap (protocol outage, restricted decryption, migration, contract failure) | SPEC:75 | n | PM:135-141 (states unwrap needs a live Zama decryption service) ; - | - | - - - - | external-infra, owner-decision | SPEC:75 calls an unsupported guarantee a blocking incompatibility; CT-1 unwrap depends on KMS liveness. |
| RC-05 | D6 (reconciled): mandatory verified encrypted backups before the first invoice; reimport verification; encrypted 7z; standalone offline recovery utility | OD866R:23, OD866R:27-30 | n | - ; - | #866 n: reconciled snapshot only; not on the PR head | - - - - | owner-decision | - |
| RC-06 | Corrupt envelopes reported and kept, never deleted; exportable | IMPL:113, DEV:153-154 | t | CAS future/p13/store.ts ; CAS future/p13/store.recovery-integrity.test.ts | - | Y Y Y - | audit | - |
| RC-07 | One corrupt envelope does not block import of the rest of its backup page (FZ-06) | AUD922:53 | n | - ; - | - | - - - - | none | - |
| RC-08 | Recovery path for a namespace whose claim salt is lost while claims remain | Q09:63-64, DEV:382-383 | n | - ; - | - | - - - - | owner-decision | - |

### PI Privacy integration (14)

| ID | Requirement | Source | Main | Evidence on main (source; tests) | Open PR | I T M R | Blocker | Notes |
|---|---|---|---|---|---|---|---|---|
| PI-01 | A01: transparent route makes no confidential claim and no synthetic success | SPEC:101, IMPL:32 | t | CAS future/p13/disclosure.ts:101 ; CAS future/p13/policy.test.ts:15 | - | Y Y Y - | audit | - |
| PI-02 | A02: cleartext double labelled fixture-only, confidentiality 'none' | SPEC:102, DEV:66-67 | t | CAS future/p13/disclosure.ts; CAS future/p13/gate.ts ; CAS future/p13/policy.test.ts; CAS future/p13/audit.test.ts | - | Y Y Y - | audit | - |
| PI-03 | A08 local trace: no fetch, storage, logging or dynamic import in P13 sources; no foreign browser requests; ciphertext-only storage | SPEC:108, IMPL:46-48 | t | CAS future/p13/boundary.test.ts ; CAS future/p13/boundary.test.ts; packages/confidential-amounts/browser/run.mjs:83-99 | - | Y Y Y - | audit | - |
| PI-04 | A08 live trace and P13-07-A03: measured egress to relayer, KMS and RPC matches disclosures (Q-NET-1, Q-NET-2) | Q07:19, Q07:109-114, Q07:145-147 | i | Q07:48-59 (source-mapped disclosure) ; - | - | Y - Y - | external-infra, owner-decision | Only loopback egress measured. |
| PI-05 | Per-job transport isolation refused truthfully (CAPABILITY_REFUSED) | Q07:57-59, DEV:125-127 | t | CAS qualification/composition.ts:379 ; CAS qualification/composition.test.ts | - | Y Y Y - | audit | - |
| PI-06 | Consent digest over exact fields, wording and endpoints | IMPL:58-60, DEV:137-140 | t | CAS future/p13/disclosure.ts:170 ; CAS qualification/composition.test.ts:155-168; CAS future/p13/audit.test.ts | - | Y Y Y - | audit | Identifies what was shown; not proof a person read it. |
| PI-07 | Wording guard refuses forbidden claims, including 'break the link' | DEV:14, DEV:385-388 | t | CAS copy.ts:62 ; CAS future/p13/policy.test.ts; CAS future/p13/modes.test.ts | - | Y Y Y - | audit | - |
| PI-08 | Wording guard covers inflections, look-alike and invisible characters (SB-02, QA-01) | AUD922:38, AUD922:41 | n | - ; - | #922 t: regression.audit-SB-02.test.ts, regression.audit-QA-01.test.ts | Y Y - - | none | - |
| PI-09 | D4 relayer exposure and transport (direct relayer with consent vs local-first; approved transport) | IMPL:119, Q07:160-161 | n | - ; - | #866 n: OD866:16 vs OD866R:21 | - - - - | owner-decision | - |
| PI-10 | Decide whether 'hosted' joins the wording ban | AUD922:107 | n | - ; - | - | - - - - | owner-decision | - |
| PI-11 | Mode copy names unwrap dependency, pause/block/upgrade/signer powers, relayer and RPC exposure | DEV:347-354, PM:123-141 | t | CAS future/p13/modes.ts; CAS future/p13/copy.ts ; CAS future/p13/modes.test.ts | - | Y Y Y - | audit | - |
| PI-12 | CT-C-2 event-log privacy: no plaintext gross, net or fee in logs (false-positive classification, hardened check) | IMPL:18 | n | - ; - | #872 t: H872:1-25 eventLogConfidentiality.test.ts; 'partially qualified' | Y Y - - | none | - |
| PI-13 | SA-07: a contract payer cannot make the seller's net handle publicly decryptable in the same transaction | AUD922:35, AUD922:106 | n | - ; - | - | - - - - | none | Needs a compiled Hardhat test; must be resolved before activation. |
| PI-14 | Decrypt metadata: one owner per job, random gaps, no multi-address batching | ADRP866:41, DEV:9 | t | CAS decrypt.ts:69 ; CAS decrypt.test.ts | - | Y Y Y - | audit, external-infra | - |

### FC FHE/ZK composition (6)

| ID | Requirement | Source | Main | Evidence on main (source; tests) | Open PR | I T M R | Blocker | Notes |
|---|---|---|---|---|---|---|---|---|
| FC-01 | Verifiable-FHE no-go with revisit triggers recorded | ADR30:42-43, ADR30:59-72 | i | ADR30:59-72 ; - | - | Y - Y - | owner-decision | ADR-0030 is Proposed. |
| FC-02 | Exactly three modes; CT-1 ZKPoK not marketed as a separate mode | ADR30:39-45, PM:238-243 | t | CAS future/p13/modes.ts ; CAS future/p13/modes.test.ts:23-28 | - | Y Y Y - | audit | - |
| FC-03 | Copy separates proven, attested and not-provided (ZKPoK checked by coprocessors; decryption signed; computation not proven) | ADR30:23-29, ADR30:103, PM:165-169 | t | CAS future/p13/copy.ts ; CAS future/p13/modes.test.ts | - | Y Y Y - | audit | - |
| FC-04 | ZK amount-settlement backend (reconciled D1: ZK preferred) composed only through compatible capabilities | SPEC:20, SPEC:118, ADRP866R:26-30 | n | - ; - | - | - - - - | owner-decision, ceremony, contract-change | - |
| FC-05 | shielded-zk prerequisites: multi-party trusted setup with public transcript; audit of pool contracts, circuits and association-set publisher; own ADR (gate 12) | ADR30:124, Q09:101-102, PM:227-228 | n | - ; - | - | - - - - | ceremony, audit | - |
| FC-06 | Third-party-verifiable settlement evidence (B4) | SV:482 | n | - ; - | - | - - - - | contract-change | Only public decryption, which reveals amounts (refused). |

### FT Functional testing (8)

| ID | Requirement | Source | Main | Evidence on main (source; tests) | Open PR | I T M R | Blocker | Notes |
|---|---|---|---|---|---|---|---|---|
| FT-01 | Package Vitest suite passes with coverage thresholds unchanged | Q09:40-46, Q09:75 | t | packages/confidential-amounts/vitest.config.ts ; [E] origin/main 27b2acd0 extraction, vitest --coverage=false: 78 files, 2180 tests, 2179 passed, 1 failed in src/qual-scripts.test.ts because the extraction was not a git checkout; that file re-run in a git-initialised snapshot: 42/42 passed; coverage not measured here; CI ts-test (rest-*) success on c263d247 | - | Y Y Y - | audit | - |
| FT-02 | Node qualification tests (tfhe-*, chromium-path, browser-artifacts verify) | Q07:66, Q07:197-201 | t | packages/confidential-amounts/package.json:24 (test script runs node --test then vitest) ; [E] 82/83 pass in a scratch git snapshot; the failing reconcile test expects a commit SHA from real repository history (environment-dependent, not re-run in a real checkout) | - | Y Y Y - | audit | - |
| FT-03 | Contract Hardhat suite under the fhEVM mock in CI | CDEV:25 | t | CC test/ ; .github/workflows/ci.yml:157-160; CI ts-test (confidential-contracts) success on c263d247 | - | Y Y Y - | audit, external-infra | Not run in this sandbox. |
| FT-04 | CT-1 known-answer vectors from the pinned @fhevm/sdk 0.13.2 | Q09:48-50 | t | CAS backends/fixtures/ct1-kat.json ; CAS backends/zama-evidence.test.ts | - | Y Y Y - | audit | Not from a live network. |
| FT-05 | Differential test against the @fhevm/sdk parsers with its generator script | DEV:395-397, Q09:49-50 | n | - ; - | - | - - - - | none | @fhevm/sdk is not a declared dependency of the package. |
| FT-06 | Acceptance matrix CV-01..CV-15 executed | SV:492-512 | t | CAS future/p13/settlement/ ; CAS future/p13/settlement/*.test.ts | - | Y Y Y - | audit | - |
| FT-07 | SPEC acceptance P13-A01..A11 all covered at fixture level | SPEC:97-111, IMPL:67-77 | i | IMPL:65-77 ; - | - | Y - Y - | contract-change | A03 is plan-level only (CA-02). |
| FT-08 | Browser storage qualification wired into CI | DEV:78-79 | n | - ; - | - | - - - - | none | test:browser is not in CI. |

### RF Real FHE qualification (11)

| ID | Requirement | Source | Main | Evidence on main (source; tests) | Open PR | I T M R | Blocker | Notes |
|---|---|---|---|---|---|---|---|---|
| RF-01 | P13-07-A01: real SDK, WASM and artifacts against the pinned approved network configuration | Q07:17, Q07:139-141 | n | - ; - | - | - - - - | external-infra, owner-decision, audit | - |
| RF-02 | P13-07-A02: authority, intent, persistence, abort, recovery and evidence integrated with real authorization and effects | Q07:18 | i | CAS qualification/authority.ts; CAS qualification/composition.ts ; (fakes only) | - | Y - Y - | external-infra, owner-decision | IMPLEMENTED_UNQUALIFIED (partial). |
| RF-03 | P13-07-A04: stress, real-operation negatives, native browser QA, resource budgets | Q07:20 | i | CAQ tfhe-runner.mjs; CAQ tfhe-browser.mjs ; (local only) | - | Y - Y - | external-infra | No real-operation negatives against relayer or KMS. |
| RF-04 | P13-07-A05: whole-feature audit repaired and independently re-reviewed | Q07:21, Q07:154 | n | - ; - | - | - - - - | audit | - |
| RF-05 | Sepolia deployment of the pinned router and token; manifest GhostPay entries filled | DEV:6, SV:199-200, Q07:166-167 | n | - ; - | - | - - - - | owner-decision, external-infra, audit | - |
| RF-06 | Live signer counts, thresholds, KMSVerifier and extraData versions, gateway contracts reviewed against the chain (B5) | Q09:56-57, Q09:93, SV:483, DEV:313-322 | n | - ; - | - | - - - - | external-infra | - |
| RF-07 | Network CRS (capacity 2048) proof cost and about 50 MB key download measured in a browser | Q07:82, HY:268-269, PM:146 | n | - ; - | - | - - - - | external-infra | - |
| RF-08 | Local real-TFHE encrypt, prove, verify, expand and decrypt with mandatory negatives (including padded proof) | Q07:76-88, Q07:186-195 | t | CAQ tfhe-runner.mjs; CAQ tfhe-provenance.mjs ; EVD tfhe-local-20261208.md; CAQ tfhe-runner.test.mjs | - | Y Y Y - | audit | - |
| RF-09 | Uninterrupted 2-hour sustained soak | Q07:210-215 | i | EVD tfhe-sustained-assessment-20261208.md (partial, 499.9 s slices) ; - | #936 i: S936:3-7: resumable 245/245 rounds passed, 8037 s cumulative; uninterrupted single-process still 'partial' (590 s host ceiling) | Y - Y - | external-infra | - |
| RF-10 | Relayer-side idempotency and actual transport request counts measured (Q-REQ-1) | Q07:122-130 | n | - ; - | - | - - - - | external-infra | - |
| RF-11 | Real SDK step order observed live under the fence and lazy init (Q-FENCE-1, Q-INIT-1) | Q07:104-108, Q07:115-121 | i | CAS backends/zama-sdk.ts; CAS qualification/composition.ts ; (fakes only) | - | Y - Y - | external-infra | - |

### FU Fuzz (9)

| ID | Requirement | Source | Main | Evidence on main (source; tests) | Open PR | I T M R | Blocker | Notes |
|---|---|---|---|---|---|---|---|---|
| FU-01 | Property/fuzz ledger: 19 critical properties x 100,000 executed cases | Q09:72, DEV:400-409 | t | packages/confidential-amounts/scripts/p13-qual-fuzz.mjs ; EVD fuzz-ledger-20261209.md; CAS qual.ct1.test.ts; CAS future/p13/qual.claims.test.ts | - | Y Y Y - | audit | Measured at 9e225cbd9, before #901. |
| FU-02 | TFHE fuzzing: 100,000 malformed inputs, 1,000 receipt corruptions, 100 real negatives, 0 failures post-fix | Q07:192-195 | t | CAQ tfhe-fuzz.mjs ; EVD tfhe-fuzz-20261208.md; CAQ tfhe-fuzz.test.mjs | - | Y Y Y - | audit | - |
| FU-03 | Stateful fuzz suites: store model, authority model, composition, artifacts, he-params | DEV:209-237 | t | CAS ; CAS future/p13/store.model-fuzz.test.ts; CAS qualification/authority.model-fuzz.test.ts; CAS qualification/composition.fuzz.test.ts; CAS backends/zama-artifacts.fuzz.test.ts | - | Y Y Y - | audit | - |
| FU-04 | Settlement fuzz and property suites (input proof, registry model, statement and fee-term properties) | SV:501-510 | t | CAS future/p13/settlement/ ; CAS future/p13/settlement/input-proof.fuzz.test.ts; CAS future/p13/settlement/registry.model-fuzz.test.ts; CAS future/p13/settlement/statement.property.test.ts | - | Y Y Y - | audit | - |
| FU-05 | Audit fuzz campaign (23 properties, 12,000,016 cases) passes after fixes | AUD922:61-79 | n | - ; - | #922 i: post-fix rerun 500,866 cases: 5 of 6 concurrency properties pass; salt-removal-race fails at case 866 | Y - - - | owner-decision | - |
| FU-06 | Contract seeded fuzz: 1000 payments, 11 boundaries, 4 x 40-step conservation sequences | CDEV:26 | t | CC test/fuzz.test.ts ; CC test/fuzz.test.ts:30-42 | - | Y Y Y - | audit | - |
| FU-07 | Contract invariant campaign beyond seeded tests (Echidna or Foundry) | CDEV:26, CDEV:29 | i | CC echidna/EchidnaConfidentialRouter.sol ; - | - | Y - Y - | external-infra | Echidna cannot deploy the router (chain id 1) and has no fhEVM host contracts. |
| FU-08 | Mutation testing: 291 mutants, 283 killed, 8 declared equivalent, 0 undeclared | Q09:73, DEV:410-415 | t | packages/confidential-amounts/scripts/mutate-security.mjs ; EVD mutation-20261209.md; CAS security.mutants.test.ts | - | Y Y Y - | audit | - |
| FU-09 | Mutation re-run after the #901 merge and the #922 fixes | AUD922:98 | n | - ; - | - | - - - - | none | - |

### ST Stress (6)

| ID | Requirement | Source | Main | Evidence on main (source; tests) | Open PR | I T M R | Blocker | Notes |
|---|---|---|---|---|---|---|---|---|
| ST-01 | Session authority seeded stress (20,000 requests; peak active 1; 500 lock/unlock cycles) | Q07:67-70 | t | CAS qualification/authority.ts ; CAS qualification/authority.test.ts | - | Y Y Y - | audit | - |
| ST-02 | TFHE interrupt/recovery 50/50, concurrency 1/2/4/8, 100 resumable real rounds | Q07:203-209 | t | CAQ tfhe-stress.mjs ; EVD tfhe-interrupt-recovery-20261208.md; EVD tfhe-concurrency-20261208.md; EVD tfhe-stress-100rounds-20261208.md | - | Y Y Y - | audit | - |
| ST-03 | Browser storage stress (300 plans by default) | Q09:74 | t | packages/confidential-amounts/browser/run.mjs ; Q09:74 (PASS on Chromium) | #922 t: 2,000 plans after paged export (AUD922:87-88) | Y Y Y - | audit | - |
| ST-04 | Settlement registry stress: 2,048 entries, worst-case seal 948,342 bytes, CAS races | SV:463-468 | t | CAS future/p13/settlement/registry.ts ; CAS future/p13/settlement/stress.test.ts | - | Y Y Y - | audit | - |
| ST-05 | Two-tab compare-and-set races in Chromium (25/25) | Q07:201-202 | t | packages/confidential-amounts/browser/harness.ts ; Q07:201-202 | - | Y Y Y - | audit | - |
| ST-06 | Security stress suites for recovery, composition and SDK port | MISSION | t | CAS ; CAS future/p13/recovery.security-stress.test.ts; CAS qualification/composition.security-stress.test.ts; CAS backends/zama-sdk.security-stress.test.ts | - | Y Y Y - | audit | - |

### BQ Browser QA (7)

| ID | Requirement | Source | Main | Evidence on main (source; tests) | Open PR | I T M R | Blocker | Notes |
|---|---|---|---|---|---|---|---|---|
| BQ-01 | Chromium storage qualification: exact key classes, key store holds only the record key, no tx-hash leak | Q09:74, DEV:416-419 | t | packages/confidential-amounts/browser/harness.ts ; packages/confidential-amounts/browser/run.mjs:83-99 | - | Y Y Y - | audit | Not in CI. |
| BQ-02 | Firefox and WebKit real TFHE WASM local runs | Q07:196-200 | t | CAQ tfhe-browser.mjs ; EVD tfhe-local-firefox-20261208.json; EVD tfhe-local-webkit-20261208.json | - | Y Y Y - | audit | - |
| BQ-03 | Firefox and WebKit qualification of the P13 storage/record harness (gate 9) | ADR30:121, Q09:83, DEV:78-79 | n | - ; - | - | - - - - | none | - |
| BQ-04 | Mobile browser qualification (time and memory) | ADR30:121, SPEC:79, IMPL:90 | n | - ; - | - | - - - - | external-infra | - |
| BQ-05 | Tor Browser qualification | Q07:202, Q07:214 | n | - ; - | - | - - - - | external-infra | Explicitly unqualified. |
| BQ-06 | Planted-leak negative control for the browser leak check (P13-52 residual, QA-03) | Q09:77, DEV:419, AUD922:43 | n | - ; - | - | - - - - | none | - |
| BQ-07 | Browser QA of the actual app build on testnet | Q07:20 | n | - ; - | - | - - - - | owner-decision, external-infra | - |

### SR Security remediation (16)

| ID | Requirement | Source | Main | Evidence on main (source; tests) | Open PR | I T M R | Blocker | Notes |
|---|---|---|---|---|---|---|---|---|
| SR-01 | 2026-11-25 QA audit: 22 issues, 21 fixed with regressions, 1 accepted | IMPL:125-128 | t | docs/audits/P13_CONFIDENTIAL_AMOUNTS_QA_20261125.md ; CAS future/p13/audit.test.ts | - | Y Y Y - | audit | AI-assisted, not independent. |
| SR-02 | Review fixes from #840/#844/#853 and main 3d233bc0 (P13-13, P13-14, P13-20, P13-21, P13-29) | DEV:93-145, DEV:198-207 | t | DEV:93-207 ; CAS future/p13/store.recovery-integrity.test.ts; CAS backends/zama-artifacts.test.ts | - | Y Y Y - | audit | - |
| SR-03 | SA-01: bufferWei type and uint256 bound before encryption | AUD922:29 | n | - ; - | #922 t: regression.audit-SA-01.test.ts | Y Y - - | none | - |
| SR-04 | SA-03: deep-frozen chain lists, manifest and key-pin origins | AUD922:31 | n | - ; - | #922 t: regression.audit-SA-03.test.ts | Y Y - - | none | - |
| SR-05 | SA-05: refuse unpinned SDK WASM module versions | AUD922:33 | n | - ; - | #922 t: regression.audit-SA-05.test.ts | Y Y - - | none | - |
| SR-06 | SB-01: records with no possible effect cannot claim a tx hash | AUD922:37 | n | - ; - | #922 t: regression.audit-SB-01.test.ts | Y Y - - | none | - |
| SR-07 | SB-03: mutation harness refuses any target inside a git main working tree | AUD922:39 | n | - ; - | #922 t: regression.audit-SB-03.test.ts | Y Y - - | none | - |
| SR-08 | QA-02: paged export and import; browser stress bounded to 1..10,000 | AUD922:42 | n | - ; - | #922 t: browser run with P13_BROWSER_STRESS=2000 | Y Y - - | none | - |
| SR-09 | QA-04..QA-06: error-code table, dead code, lazy-import comment, decideOperation code | AUD922:44-46 | n | - ; - | - | - - - - | none | - |
| SR-10 | QA-07: contract tests for the exact flush boundary, multi-token epochs and reentrancy into flushFees | AUD922:47 | n | - ; - | - | - - - - | none | - |
| SR-11 | Router return-bomb fix cd544529 on main | IMPL:17 | t | CC contracts/GhostPayConfidentialRouter.sol ; CC test/router.test.ts:159 | - | Y Y Y - | audit | - |
| SR-12 | Independent professional cryptographic review (ADR-0030 gate 1) | ADR30:113, Q09:89-90 | n | - ; - | - | - - - - | audit, owner-decision | - |
| SR-13 | Independent contract audit of GhostPayConfidentialRouter and OZ Confidential Contracts 0.5.3 (gate 2) | ADR30:114, Q09:91 | n | - ; - | - | - - - - | audit | - |
| SR-14 | D8 audit scope decision | IMPL:120 | n | - ; - | #866 n: OD866:20 (one review) vs OD866R:25 (full automated qualification plus professional audits) | - - - - | owner-decision | - |
| SR-15 | Q-NET-2: SDK relayer redirects and unbounded JSON parsing | Q07:111-114 | i | Q07:111-114 (disclosed as notProvided) ; - | - | Y - Y - | external-infra | No SDK hook; disclosed, not enforced. |
| SR-16 | Upstream tfhe 1.5.3 trailing-byte acceptance reported to the production owners | Q07:186-188, DEV:252-256 | t | docs/handoffs/P13_TFHE_QA_20261208.md ; EVD tfhe-fuzz-padded-proof-finding-20261208.md | - | Y Y Y - | external-infra | Upstream fix not available; see CI-06. |

### PF Performance (7)

| ID | Requirement | Source | Main | Evidence on main (source; tests) | Open PR | I T M R | Blocker | Notes |
|---|---|---|---|---|---|---|---|---|
| PF-01 | Local cryptographic execution measured (Node and Chromium encrypt+prove, verify+decrypt, sizes, RSS) | SPEC:118, Q07:83-87 | t | CAQ tfhe-local.mjs ; EVD tfhe-local-20261208.md; EVD tfhe-concurrency-20261208.md | - | Y Y Y - | audit | - |
| PF-02 | Desktop and constrained mobile memory benchmarked before any support claim | SPEC:79 | i | EVD tfhe-concurrency-20261208.md (container only) ; - | - | Y - Y - | external-infra | No mobile device measurements. |
| PF-03 | Progress and cancel respond within 250 ms during cryptographic work | SPEC:81 | n | - ; - | - | - - - - | none | Proposed acceptance; not measured. |
| PF-04 | Resource caps: metadata 64 KiB, envelopes 1 MiB, proof 64 KiB, input proof 4096 B, logs 1024, one worker per session | SPEC:79, SV:463-468, Q07:38 | t | CAS calldata.ts:45; CAS future/p13/settlement/input-proof.ts:71; CAS qualification/authority.ts:91 ; CAS calldata.test.ts; CAS future/p13/settlement/input-proof.test.ts; CAS qualification/authority.test.ts | - | Y Y Y - | audit | - |
| PF-05 | Gas and HCU measured; Sepolia HCU margin closed (CT-C-9) | CDEV:28, CDEV:31 | i | CDEV:28 (mock executor figures) ; - | - | Y - Y - | external-infra | - |
| PF-06 | FZ-05: create scans the whole namespace (quadratic fill) | AUD922:52 | n | - ; - | - | - - - - | none | - |
| PF-07 | Native real-TFHE arithmetic cost measured (scalar div by 400, one payment) | MISSION | n | - ; - | #944 t: TA README.md:48-49 at ced25ca3 (scalar division by 400 about 10.5 s, one payment about 23 s, 4 cores); /home/user/research/tfhe-arith/measure-v2/measure.jsonl (scalar_div_400 7188.9 ms, 1 rep, 2048-bit CRS) | Y Y - - | none | Single-host, few repetitions; not a browser figure. |

### MI Main integration (11)

| ID | Requirement | Source | Main | Evidence on main (source; tests) | Open PR | I T M R | Blocker | Notes |
|---|---|---|---|---|---|---|---|---|
| MI-01 | Dormant P13 client core on main, not exported, no app import | IMPL:3-5, DEV:63-65 | t | CAS index.ts; packages/confidential-amounts/package.json exports '.' only ; CAS future/p13/boundary.test.ts; CAS qualification/boundary.test.ts | - | Y Y Y - | audit | - |
| MI-02 | #905 port of the phase C-F fixes merged (P13-33..P13-52) | Q09:1-36 | t | DEV:273-419 ; Q09:38-46 | - | Y Y Y - | audit | - |
| MI-03 | #888 TFHE qualification hardening merged | Q07:174-215 | t | CAQ ; CAQ *.test.mjs | - | Y Y Y - | audit | - |
| MI-04 | #901 settlement verification merged (27b2acd0, merge commit time 2026-12-09T14:37:09Z) | SV:1-20 | t | CAS future/p13/settlement/ ; CAS future/p13/settlement/*.test.ts | - | Y Y Y - | audit | The mission brief listed #901 as open; it merged during this task. |
| MI-05 | #922 audit fixes integrated without DEVIATIONS number collision | AUD922:57, DEV:420 | n | - ; - | #922 t: AUD922:83-90 package suite 1,140 tests pass on the fix branch | Y Y - - | none | #922 adds P13-53..P13-55; main already uses P13-53 for #901. |
| MI-06 | #902 SDK boundary qualification integrated and re-measured on current main | H902:3, H902:143 | n | - ; - | #902 t: BLOCKED verdict receipt | Y Y - - | none | - |
| MI-07 | #936 soak evidence integrated | S936:1-9 | n | - ; - | #936 t: 245/245 rounds | Y Y - - | none | - |
| MI-08 | #866 owner decisions integrated as one consistent record | OD866:3, OD866R:3-12 | n | - ; - | #866 n: head 225c0688 conflicts with reconciled snapshot 0223feb4 | - - - - | owner-decision | - |
| MI-09 | Stale statements on main corrected (#888 called open; IMPLEMENTATION and ADR-0030 do not mention the merged #901 verifiers; fee copy vs D5) | ADR30:147, DEV:276-277, IMPL:82-91 | n | - ; - | #882 i: 16-line IMPLEMENTATION.md sync | Y - - - | none | - |
| MI-10 | This mission branch (#944) integrated | MISSION | n | - ; - | #944 i: branch nodata/eager-maxwell-ysloxr@ced25ca3 | Y - - - | none | - |
| MI-11 | THIRD_PARTY.md generated tables current | IMPL:97-98 | n | - ; [E] docs/tools/third-party-table.mjs --check on an origin/main 27b2acd0 extraction: exit 1 (out of date) | - | - - - - | none | Repository-wide, not P13-specific. |

### RA Release activation readiness (7)

| ID | Requirement | Source | Main | Evidence on main (source; tests) | Open PR | I T M R | Blocker | Notes |
|---|---|---|---|---|---|---|---|---|
| RA-01 | Default-off gate; settlement refused in every configuration (P13_SETTLEMENT_DISABLED) | IMPL:57-60, DEV:74-75 | t | CAS future/p13/gate.ts:40; CAS future/p13/gate.ts:68-73 ; CAS future/p13/policy.test.ts; CAS future/p13/plan.test.ts | - | Y Y Y - | none | Containment requirement; met. |
| RA-02 | Separately authorized testnet phase per the P13-07 runbook (approvals, pins, egress, test-asset authorization, run, re-review) | Q07:156-172, SPEC:119, IMPL:91 | n | - ; - | - | - - - - | owner-decision, external-infra, audit | - |
| RA-03 | All ADR-0030 activation gates 1-12 met and a separate owner activation decision | ADR30:106-124 | n | - ; - | - | - - - - | owner-decision, audit, external-infra, ceremony | - |
| RA-04 | No mainnet: mainnet chain ids refused in code (gate 10) | ADR30:122, DEV:13 | t | CAS manifest.ts; CAS calldata.ts ; CAS zama.test.ts; CAS calldata.test.ts; CC test/chainGuard.test.ts | - | Y Y Y - | none | Standing guard. |
| RA-05 | Rollback: disabling preparation keeps inspect, export and recover | SPEC:131-133, ADRP866R:81-82 | t | CAS future/p13/gate.ts:71 ; CAS future/p13/policy.test.ts:109-110; CAS future/p13/outage.recovery.test.ts:126 | - | Y Y Y - | none | - |
| RA-06 | Stop-work compliance: no activation, no hosted dependency, no app import | STOP:22, STOP:41, ADR30:33-35 | t | scripts/pages/verify-pages-site.mjs:51 ; CAS future/p13/boundary.test.ts; apps/web/scripts/localBuildProfile.test.mjs:242 | - | Y Y Y - | none | - |
| RA-07 | i18n and accessibility of consent and disclosure copy | IMPL:90, DEV:14 | n | - ; - | - | - - - - | owner-decision | English only. |

## 6. UNVERIFIED items and limits

- Whether the #902 SDK-boundary harness refuses all 188 malformed adapter outputs on current main: not re-run (needs #902's harness on a main checkout).
- Coverage figures on 27b2acd0: not measured here; the last recorded figures (Q09:75) predate #901.
- The one failing node qualification test in the scratch run expects a commit SHA from real repository history; it was not re-run in a real checkout, to avoid writing in the repository.
- CI results for 27b2acd0 itself: queued when read; the cited successes are for c263d247 (same P13 tree).
- The native tfhe-arith campaign (v2 smoke and full) and the fee-policy TFHE section: no finished output at read time; harness v2 is on an unpushed local commit.
- Independence of the OpenZeppelin audits listed on #944: the reports are the vendor's own.
- Live facts (signer sets, thresholds, KMS versions, network CRS, relayer behaviour): never observed; no network route was used.
