GP-RAILGUN-01 verifier report. Head 6867d3e1. Read-only git and gh only. Only the 4 owned docs were edited; W6 pass 2 is not described.

Files edited:
- /home/user/ghostpay/docs/qualification/gp-railgun-01/EVIDENCE.md
- /home/user/ghostpay/docs/qualification/gp-railgun-01/PRIVACY.md
- /home/user/ghostpay/docs/qualification/gp-railgun-01/INFRASTRUCTURE.md
- /home/user/ghostpay/docs/qualification/gp-railgun-01/OWNER_DECISIONS.md

Saved CI logs (scratch): /tmp/claude-0/s/075276588083/scratchpad/verif-ci/{rest1,rest2,web,tscheck}.log

## 1. Claims checked (all held unless listed in part 2)

- **Commit timeline.** All 18 commit times match `git log`. Diff facts hold: `9aeaccc9..48938cc4` touches 21 files, only ui-model and apps/web. `0d2ce3a2..48938cc4 -- tools/` is empty. `.github/` is unchanged. The lockfile, npm-audit.json, licences.json and localBuildProfile are unchanged since 96f099b3.
- **Harness lockfile.** sha256 4c32e6a5…, 859 entries, 0 non-registry, 0 without sha512. All 16 versions, licences and integrity prefixes in the tables match. Committed once, in 533f94a0. Browser lockfile: ddb2e9cd…, 40 entries, esbuild 0.28.2 and level-js 6.1.0, committed in cc9fc499.
- **licences.json.** byLicence counts all match. flagged=142. 110 packages have no licence file (100/4/2/2/1/1). GPL list is 15, LGPL is 21. installScripts=10, names match. Five prebuild directories confirmed.
- **npm-audit.json.** 95 total = 21 low / 29 moderate / 42 high / 3 critical. Criticals: form-data, request, tar. The three axios GHSA ids exist.
- **Evidence JSON.**
  - local-e2e, run1, run2: proofs, gas, metrics, RSS, environment, 16 negatives all match.
  - port-e2e and recovery-e2e: all run timestamps, summaries, check ids, timings and restores match.
  - provenance-sepolia: 5-build table and links match.
  - sev: every row in §2.3 matches. egress.rpc, poi keys and liveness.counts are 25/29/22/18 over a 50,000-block span.
  - bev: all browser, CSP, bundle and notTested keys exist; values match.
- **Harness logs.** R1-D counts: 22/22, 33 (30 pass, 3 skipped), 75 (74 pass, 1 todo) twice, 61/61 twice, 167 (166 pass, 1 todo), 55/55. M1 logs: sp 164/164, rg 354/354, web 121/121, plus coverage.
- **Fuzz numRuns.** sp 29,100 and rg 23,300 are configured counts, not executed; line cites correct.
- **W6 JSON.** 43 findings (9/12/12/10 by lens). Finder 10/21/12, verifier 4/20/19, verdicts 36/7. Baseline 165/165 (11 files) and 117/117 (13 files). 120,042 and 4,000 case counts. W6S-01 ABI comparison (14 items, only Action differs). Every verdict and severity tag across the 4 docs matches.
- **Repo cites.** About 400 repo `path:line` cites checked, including all rg-dev/sp-dev/h-dev row ids and rg/rec README lines. ci.yml :89 :114 :128 :166-169. verify.mjs provenance at :71-90.
- **Upstream cites.**
  - wallet, engine, shared-models, waku 10.0.1 tarball, snarkjs 0.7.6 and nested ffjavascript 0.3.1, fx at 36bcf5ed (Globals, RailgunLogic, Verifier, RailgunSmartWallet): all match.
  - The engine BIP39 comments match the npm tarball.
- **Live GitHub, read 11:51:11Z and 11:55:58Z.**
  - PR #1013: draft, open, not merged, head 6867d3e1.
  - PR #1008: open, head ce366af8.
  - CI on 6867d3e1: 49 runs = 45 success / 3 skipped / 1 neutral / 0 failure, last completed 11:35:59Z. Run on merge ref bc9244a; d428dffc is an ancestor of 6867d3e1.
    - rest-1: settlement-provider 15 files, 164/164.
    - rest-2: settlement-railgun 17 files, 354/354; real-snarkjs test passed in 587 ms.
    - web: 380 files passed + 1 skipped; 5064 tests passed + 1 skipped; nocov run 7 files / 20 tests. RAILGUN folder 17+13+6 = 36.
    - ts-check: `npm run build` built both packages and apps/web (vite); `npm audit --omit=dev --audit-level=high` printed "found 0 vulnerabilities".
    - The harness does not appear in any of these CI logs.
- **Contradictions with RESEARCH.md / BN254.md.** The 100-bit statement is consistent: OD Appendix B item 4 already notes the RESEARCH:135 vs BN254:27 gap. Provenance text is consistent.

## 2. Corrections (before -> after, source)

**EVIDENCE.md**
1. §1.3: `RESEARCH.md:33` -> `RESEARCH.md:31` (curve25519 0.1.5, 2023-07-10 is on line 31).
2. §8.1 LGPL source: `RESEARCH.md:35` (that line is quickstart) -> `licences.json rows`, plus `RESEARCH.md:33` (fork deps web3 ^1.6) and `NOTICE.md:32-33`.
3. §4 row 15: `OWNER_DECISIONS.md:560` (that line is OD-14) -> the OD-18 heading, plus `recovery/README.md:97-99`.
4. §4 row 4: `port:f.ii.proofByteRefused` -> `port:f.ii.proofByteRefused(chain gas estimate rejects)`, the exact id in port-e2e.json.
5. §2.2: "16.9 GB RAM" (rounded) -> totalMem 16,868,511,744 bytes.
6. §3.3 times, rounded report values -> exact `real` from fixd logs: 3.061 / 3.387 / 21.567 / 21.098 / 14.674 / 14.168 / 24.609 / 10.918 s; 2m34.593s and 2m11.068s.
7. §2.3 liveness: "Whether every event signature is the same … [UNVERIFIED]" contradicted PRIVACY's "do match". Now: all 4 topics have non-zero counts, and `liveness.note` says an unemitted signature would count 0; W6S-01 verifier ABI comparison cited (14 items, Action only, 665a08e also matches); behaviour differences flagged as not covered.
8. §3.1: "not proven on 6867d3e1 until CI completes" -> CI done on bc9244a (same tree as 6867d3e1, inference): 164/164 and 354/354. Added the CI real-snarkjs result and replaced the vague "11:2xZ" check time with a re-check at 11:59:29Z.
9. §3.6 row 6867d3e1: "48 runs, 34 success, in progress" -> 49 / 45 / 3 / 1 / 0, completed, merge ref bc9244a. Added a per-job CI table. "No completed CI run covers R1 code" -> the run on 6867d3e1 does; the harness is not in it; Release gates was skipped.
10. §3.2 W6 baseline: added "13 files" and the w1-sdk caveat on 165.
11. §3.3: the harness is not in CI (no CI log mentions it).
12. Timeline "CI green" (x3) -> exact counts 45/3/1/0. Added CI to the 6867d3e1 row.
13. §3.7 production build row: added the CI `ts-check` build of both packages and apps/web (vite).
14. §6.1 dormant UI row: added the CI 17+13+6 result.
15. §8.1 flagged: added "the other 32 flagged are LGPL 21 + GPL 11, with licence files". NOTICE "142 … no licence file" corrected to 110.
16. §8.3: "95 total" -> 95 vulnerable packages (package counts, not advisories; the file holds 85 advisory entries). axios: 34 advisories (14 high / 19 moderate / 1 low), not just the 3 GHSA listed. fixAvailable split 33 / 5 / 1 / 56.
17. §8.3: "root audit on 6867d3e1 [UNVERIFIED until CI completes]" -> ts-check audit "found 0 vulnerabilities" at 11:23:46Z.
18. Appendix 1: CF quote corrected to "9 medium (after verification: 4 medium, 20 low, 19 info…)"; the post-verification counts match, the finder 9 vs 10 does not.
19. Appendix items 2 and 4: updated for the completed CI.

**PRIVACY.md**
20. "16 on-chain negatives were rejected" -> 16 local 31337 negatives, state unchanged in all: 14 contract reverts (eth_call, mined status 0) and 2 node refusals (d3 "invalid chain id for signer", b1 "nonce too low"). Source: local-e2e.json negatives[].
21. Event-topic sentence: added the counts 29/22/18/25, liveness.note, and the W6S-01 [CONFIRMED, low] ABI comparison. Signature equality does not mean equal behaviour.
22. How-to-read: "No test run on 6867d3e1 … recorded" -> CI on bc9244a results; harness results at 6867d3e1 stay [UNVERIFIED].
23. §11: "No run on the merged head 6867d3e1 is recorded" -> M1 runs (attributed to 48938cc4) plus the CI 6867d3e1 results; the harness was not re-run.
24. Verdict tags missing the verifier verdict (the doc's own rule) are now filled in: W6S-07 [info] (twice, incl. §10 table) -> CONFIRMED, info; W6-CRYPTO-02, W6-09, W6-08, W6-01 [low] -> CONFIRMED, low; W6-03 [medium] -> CONFIRMED, medium; W6-10 [low] -> PLAUSIBLE, low; W6-CRYPTO-06 [info] -> CONFIRMED, info.
25. "froze the page for about 2.5 s" -> maxHeartbeatGapMs 2527 / 2389 / 2609.

**INFRASTRUCTURE.md**
26. Basis "No test run on 6867d3e1 itself is recorded" -> the CI results on bc9244a; the harness was not run.
27. §6 last bullet: same update; Release gates skipped.
28. C3 "local mirror": added the cite `tools/railgun-qualification/browser/README.md:6`.

**OWNER_DECISIONS.md**
29. Baseline: "PR at 0bec6764 (CF) … whether 6867d3e1 is pushed [UNVERIFIED]" -> PR head is 6867d3e1 per gh api at 11:51:11Z and 11:55:58Z, so it is pushed.
30. Baseline: "No test run on 6867d3e1 itself is recorded" -> CI 49/45/3/1/0 with 164/164, 354/354 and the web suite; M1 runs attributed to 48938cc4; harness not run.
31. OD-23: "head 0bec6764 … CI for later commits not recorded [UNVERIFIED]" -> head 6867d3e1; CI for 45470b92, 0bec6764, 01d001b3 and 6867d3e1 is each 45/3/1/0; Release gates skipped. Added a post-merge runs bullet. Option A now says the CI covers the packages and web, but not the harness.
32. OD-18 check ids (now exact):
    - `5.depositWithoutHash.confirmedByShieldEvent` -> `…(RG-REC-06)`
    - `8.unreconcilableIntentStaysUnresolved` -> `…(RG-REC-06)`
    - `8.gate.plainBackupObjectRefused` -> `…(BACKUP_UNCONFIRMED, RG-REC-03)`
33. OD-16: "4beb117f fee cap not re-read [UNVERIFIED]" -> read in the session-local provenance cache build-4beb117. Its RailgunSmartWallet.sol sha256 9f5a6dda… equals `ev:provenance-sepolia.json builds[0].railgunSmartWalletSolSha256`. The 50% caps are at RailgunLogic.sol:138-139, setVerificationKey at Verifier.sol:35, the live fee at :327. Other files of that tree have no committed hash.
34. OD-19: "about 4.4 MB per circuit shape" -> 4,429,517 B, measured for the 01x02 shape only.
35. OD-22: "95 advisories" -> 95 vulnerable packages (package counts); "Many fixes downgrade" -> 33 of 95 entries suggest wallet 10.0.5. Added the CI root audit result (0 vulnerabilities).
36. OD-11 option B: "about 2.5 s / about 17 s" -> 2527 / 2389 / 2609 ms (3 samples) and 17,112 ms (1 sample at 6x).
37. OD-12 option B: "about 1,240 local blocks" -> recovery E2E chain head block 1250 (`activity.head`).
38. OD-06: added the code cite `verify.mjs:71-90` for PROVENANCE_MISMATCH.
39. Appendix B item 1: CF quote corrected (as in 18). New item 11: NOTICE.md:72 calls 95 packages "advisories". New item 12: NOTICE.md:36-37 says 142 have no licence file; the real count is 110.

## 3. Remaining [UNVERIFIED]
- **Harness on the merged head.** Port, recovery and local E2E were never run on 48938cc4 or 6867d3e1. CI does not run the harness. Release gates was skipped on every head.
- **CI tree.** "bc9244a has the 6867d3e1 tree" is an inference from ancestry. bc9244a is not in the local clone.
- **M1 log tree state.** Not recorded in the logs; attributed to 48938cc4 by timestamp only. m1-web command not recorded; m1-build exit codes not recorded.
- **Pre-R1 CI lists.** Non-success check names for 45470b92, 0bec6764 and 01d001b3 were taken from the earlier reads; this verifier re-read only 6867d3e1 and 48938cc4.
- **W6 finder-only checks.** 855 signatures, 92 attestations, SLSA provenance, and installed tree = lockfile were not re-run.
- **POI on Sepolia.** The POI-required path end to end (R1-W1c-D1) is unverified. So are live POI node, indexer, Waku and broadcaster behaviour, Sepolia POI and broadcaster liveness, which aggregator the docs name, and operator identity for rootedinprivacy.com and ipfs-lb.com.
- **Engine fallbacks.** Indexer-outage RPC fallback, indexer data checked against roots, gateway or indexer outage behaviour, and gas-estimate request contents.
- **Native prebuilds.** Whether keccak, secp256k1 and utf-8-validate load prebuilds or JS fallbacks in a full E2E.
- **Circuits.** Licence statement; RelayAdapt bytecode parity.
- **SDK source.** No public source commit is matched to the wallet 11.3.5 / engine 9.9.1 tarballs.
- **4beb117 behaviour.** Behaviour differences between 4beb117 and 36bcf5ed (blocklist location, Shield emit) are not exercised by any E2E.
- **Other gaps.**
  - The exact "about 100 bits" literal (RESEARCH.md:135 vs BN254.md:27).
  - The Groth16 cost mapping of that 100-bit estimate.
  - Mobile worker throttling.
  - Tor Browser behaviour.
  - Sepolia testnet funding source.
  - Repo-level Dependabot alert settings.
  - Whether R1-INT-RG-PRIV-02 really needs the public address.
- **Not fixed (outside the four owned files).** NOTICE.md:36-37 ("142 … no licence file") and NOTICE.md:72 ("95 advisories") misstate their units. Both are recorded in OD Appendix B items 11 and 12.