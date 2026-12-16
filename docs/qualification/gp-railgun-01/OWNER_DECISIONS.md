# GP-RAILGUN-01 owner decisions

Status: decision register for the owner. Nothing in this file approves, activates or merges anything. RAILGUN stays
dormant, disabled by default and synthetic/testnet only until the owner decides the items below.
Date: 2026-12-16.

## Baseline and how to read this

- Code described here is the integration head `6867d3e1` on `nodata/quirky-franklin-vz6apa` in `/home/user/ghostpay`.
  It contains remediation round 1 (R1), merged in `48938cc4`. R1 worker commits: `83af3d8a` (A, settlement-provider),
  `55d08397` and `84e02a62` (B, adapter), `cdf1ddb9` and `8d714535` (C, recovery), `92b54bb8` and `9aeaccc9`
  (integration), `10ae1934` (F, UI), `0d2ce3a2` (D, harness). `6867d3e1` corrects the Sepolia provenance text
  (`git log --oneline 96f099b3..6867d3e1`). The previous version of this file described the pre-R1 head `96f099b3`.
- Draft PR #1013 on GitHub is open, draft and not merged, with head `6867d3e1167b8e2a9f3965164c68c03cd0ba22a9`
  (`gh api repos/{owner}/{repo}/pulls/1013`, read-only, at 2026-12-16T11:51:11Z and 11:55:58Z). So `6867d3e1` is
  pushed. CF recorded the earlier head `0bec6764`. This clone still has no remote-tracking ref for the branch.
- Status words for findings:
  - **FIXED**: changed in code; the commit and the test file that names the finding are given (Appendix A).
  - **ACCEPTED-RESIDUAL**: a remaining gap that R1 recorded under an `R1-*` id. It needs owner confirmation.
  - **OWNER DECISION**: R1 chose a conservative default and recorded it as an open owner question.
  - **open**: none of these.
- Each status comes from the R1 worker reports and was then checked against the code at `6867d3e1`. Where a report and
  the code differ, this file follows the code and says so.
- Test counts are those of a named run on a named commit. Worker runs are on each worker's commit (`PRIVACY.md`
  section 11, "Limits of the evidence"). The only runs that cover `6867d3e1` itself are CI on its GitHub merge ref
  `bc9244a` (49 check runs: 45 success, 3 skipped, 1 neutral, 0 failure; settlement-provider 164/164, settlement-railgun
  354/354, apps/web unit tests passed; `EVIDENCE.md` section 3.6). The harness was not run on `6867d3e1`. Post-merge
  local runs (M1) are attributed to `48938cc4` (`EVIDENCE.md` section 3.1). A further independent review of the R1
  code is not reflected here.
- Each decision lists: the question, the facts, the default that is implemented now (marked **current**), the options
  and their consequences, the R1 decisions it must ratify, and what it blocks (activation, Sepolia testing, merge, or
  nothing). Appendix C maps every `R1-*` decision id to a decision here.

Source shorthand:

| Key | Source |
|---|---|
| repo `path:line` | file at `6867d3e1` |
| `sp:` / `rg:` | `packages/settlement-provider/src/` / `packages/settlement-railgun/src/` |
| `sp-dev:n` / `rg-dev:n` / `h-dev:n` | line n of `packages/settlement-provider/DEVIATIONS.md` / `packages/settlement-railgun/DEVIATIONS.md` / `tools/railgun-qualification/DEVIATIONS.md` |
| `rg-readme:n` / `rec-readme:n` | line n of `packages/settlement-railgun/README.md` / `packages/settlement-railgun/src/recovery/README.md` |
| `ev:` / `sev` / `bev` | `tools/railgun-qualification/evidence/` / `tools/railgun-qualification/sepolia/evidence/sepolia-verification.json` / `tools/railgun-qualification/browser/evidence/browser-perf.json`, with the JSON key |
| `REV3 Dn` | GP-CS-001 rev3, `git show 0799da94:docs/ai/GP-CS-001-OWNER-DECISIONS-REV3.md` (D1 line 7, D2 8, D4 10, D5 11, D6 12, D7 13, D8 14, closing line 19) |
| `SCOPE-1215:n` | owner scope note 2026-12-15, open PR #1008 head `ce366af8`, `docs/ai/OWNER_SCOPE_20261215_PPV2_HOLD.md` line n (read with `gh api`) |
| `MISSION §n` | owner mission 2026-12-16, `owner mission prompt 2026-12-16 (not committed; quoted where used)` |
| `W6 <id>` | W6 independent review finding and verifier verdict, `docs/qualification/gp-railgun-01/sources/w6/w6-result.json`. Verifier severity is used. |
| `W1`, `W1a`, `W1b`, `W1c`, `W2`, `W3`, `W4`, `W5`, `CF` | worker reports in `docs/qualification/gp-railgun-01/sources/reports/`: phase1-1 (W1 research), phase1-3 (W1a SDK), phase1-4 (W1b Sepolia/BN254), phase2b-1 (W1c port E2E), phase1-2 (W2), phase2a-2 (W3), phase2a-1 (W4), phase2a-3 (W5), coordinator-facts (CF). Session scratch. |
| `R1` | remediation brief `docs/qualification/gp-railgun-01/sources/REMEDIATION.md` (the plan) |
| `rep:<file>` | R1 worker reports in `docs/qualification/gp-railgun-01/sources/reports/`: `r1-a.md`, `r1-b.md`, `r1-c.md`, `r1b-integ.md`, `r1b-f.md`, `r1b-d.md` (what was implemented) |

Scratch files can be cleared; repo citations are the durable ones.

## Summary

| ID | Decision | Blocks | Current default |
|---|---|---|---|
| OD-01 | Scope conflict: 2026-12-16 mission vs #1008 "RAILGUN is deferred" | merge, Sepolia testing, activation | dormant, unmerged draft |
| OD-02 | GP-CS-001 D1 BN254: accept, wait or reject; D1 wording | activation | wait (activation blocked) |
| OD-03 | D7 licences (GPL-3.0 prover and engine circomlibjs, LGPL web3, UNLICENSED contracts, unlicensed circuits) | activation | SDK isolated in harness; W6S-09 kept as a blocker |
| OD-04 | Audit and trusted-setup evidence required | activation | no audit claim |
| OD-05 | D5 GhostPay service fee in RAILGUN flows | activation | disclosed as exact 0, not applied |
| OD-06 | Sepolia deployment approval, contract provenance, permission to send testnet transactions | Sepolia testing, activation | candidate pinned as `testnet-candidate` (cannot activate), read-only |
| OD-07 | POI node choice and POI trust residual | Sepolia testing, activation | no node; engine-asserted status checked against pinned list keys and a 600 s refresh |
| OD-08 | Approved test asset (Sepolia USDC candidate; synthetic 18-decimal token locally) | Sepolia testing, activation | none approved |
| OD-09 | ADR-0004 exception for poseidon-lite 0.3.0 and @scure/base 1.2.6; THIRD_PARTY.md drift (#1011) | merge | deps present, disclosed; exception not recorded |
| OD-10 | Production CSP: `'wasm-unsafe-eval'` and `worker-src blob:` | activation | CSP unchanged; port watchdog and active runtime probe in code |
| OD-11 | ADR: witness and circuit inputs posted to Web Workers | activation | no in-product prover |
| OD-12 | Engine plaintext-at-rest storage and local data protection | activation | no product storage adapter; plaintext at rest disclosed (`atRest`); harness memdown only |
| OD-13 | Approval-record authentication key and scheme | Sepolia testing, activation | bound record plus injected verifier required off 31337; no scheme, no record issued |
| OD-14 | Abandon path; unbroadcast signed tx has no deadline | activation | evidence-gated abandon, intent stays watched |
| OD-15 | Delivery semantics: `confirmed` means included, not delivered | activation | included at depth; memo empty |
| OD-16 | Upstream fee governance window | activation | pre-sign fee pin, re-quote at authorize, fee as of a block, reconcile flags discrepancies |
| OD-17 | External services and submission modes | Sepolia testing, activation | self-submission only; no external call in `authorize` before consent |
| OD-18 | Recovery policy and finality depth | activation | inventory outside backups; spend blocked after loss; 12 confirmations off 31337 |
| OD-19 | Upstream SDK provenance and supply-chain posture for a shipped client | activation | SDK only in harness; artifact digests port-attested |
| OD-20 | Browser support matrix and Tor Browser posture | activation | Chromium headless only tested |
| OD-21 | Lean-build guard edit owned by PRs #929/#906 | nothing now; activation | own-folder guard test added; lean-build guard not edited |
| OD-22 | Harness npm audit and Dependabot policy | merge | `npm ci` documented; no audit policy |
| OD-23 | Merge authorization for PR #1013 | merge | draft, not merged |

---

## OD-01 Which owner instruction governs RAILGUN work

Question: Does the 2026-12-16 mission to implement and qualify RAILGUN as a dormant alternative override the
2026-12-15 scope note that says RAILGUN is deferred?

Facts:
- SCOPE-1215:5: Privacy Pools v2 is the selected candidate; do not "select another protocol without approval";
  "RAILGUN is deferred"; no activation, deployment, mainnet or new contracts. SCOPE-1215:7 allows
  "protocol-independent work ... dormant and without claims of confidential settlement". SCOPE-1215:9 says it
  "supersedes conflicting earlier confidential-settlement development instructions". PR #1008 is open, not merged.
- MISSION §1 asks to "implement, test and independently qualify RAILGUN as an alternative confidential settlement
  provider"; MISSION §5 forbids production activation without explicit owner approval.
- REV3 D1: "Evaluate RAILGUN; block activation pending independently verified BN254 security resolution." and
  "RAILGUN is not yet an approved settlement protocol."
- CF records the conflict as an owner decision to ratify.

Current: all RAILGUN work is disabled by default (`sp:activation.ts:45`), the app does not import it (`git grep -l -E
"settlement-|railgun" 6867d3e1 -- apps/web/src` returns only files under `src/features/future/railgun-settlement`), and
PR #1013 is a draft (CF).

| Option | Consequence |
|---|---|
| A. Ratify the mission: RAILGUN continues as a dormant alternative next to Privacy Pools v2 | #1008 needs a carve-out; OD-02 to OD-23 proceed |
| B. #1008 governs: stop at this checkpoint, keep branch and evidence (SCOPE-1215:9) | #1013 stays unmerged; the other decisions are parked |
| C. Split: merge only the protocol-neutral `@ghostpay/settlement-provider` (no `dependencies` field in `packages/settlement-provider/package.json`) as protocol-independent work; park `settlement-railgun`, harness and UI | needs a separate PR; RAILGUN code stays on the branch |

Blocks: merge, Sepolia testing, activation.

## OD-02 GP-CS-001 D1 BN254

Question: Accept the BN254 security level, wait for upstream, or reject RAILGUN? If accept, how is D1 reworded?

Facts:
- The whole stack is Groth16 over BN254: on-chain verifier precompiles, all 54 transaction verification keys and both
  PPOI keys (`docs/qualification/gp-railgun-01/BN254.md:17-23`; `sev` `verifierParity.summary.curvesInVkeys` =
  `["bn128"]`, `verifierParity.summary.matched` = 54, pinned block 12349130).
- The CFRG draft at commit `8187083d` estimates BN254 at "approximately 100 bits" (BN254.md:27, draft lines 70 and 943).
  `RESEARCH.md:135` still marks that literal figure [UNVERIFIED]; BN254.md located it later.
- How the 100-bit target-group estimate maps to forgery or privacy-break cost is [UNVERIFIED] (BN254.md:30).
- No upstream curve migration found; V3 changes contract layout, not the curve (BN254.md:34-42).
- GhostPay cannot close the gate locally without new contracts, circuits or custom cryptography (BN254.md:44-46).
- R1 did not touch the curve question; it changed adapter checks only (`git log --oneline 96f099b3..6867d3e1`).

Current: option B in effect. Activation is blocked; the Sepolia candidate pins the official BN254 artifacts
(`rg:deployment.ts:151`).

| Option | Consequence |
|---|---|
| A. Accept BN254 risk, testnet and synthetic first | Does not meet the literal D1 text ("independently verified BN254 security resolution"); D1 must be amended (BN254.md:64). OD-03, OD-04, OD-07 stay open |
| B. Wait for upstream migration (**current**) | No activation; timing outside GhostPay control. Re-check triggers in BN254.md:65 |
| C. Reject RAILGUN; Privacy Pools v2 stays selected | Archive dormant work (see OD-01 C, OD-23 D); most other decisions become moot |

Wording amendment (only with option A). Draft for the owner to edit, not approved: "D1 (amended): Evaluate RAILGUN.
Testnet activation may use BN254 (alt_bn128) Groth16, accepting the CFRG draft estimate of about 100-bit security
(draft-irtf-cfrg-pairing-friendly-curves @8187083d) as an explicit owner risk. Mainnet activation stays blocked
pending [an upstream migration to a curve of at least 128-bit security | an independent security argument for the
value at stake]." The rest of D1 ("Audit GhostPay's own proof systems for exposure", REV3 D1) is unchanged.

Blocks: activation. Does not block dormant code or local tests.

## OD-03 D7 licences

Question: May any GhostPay-shipped client contain or load the GPL-3.0 and LGPL-3.0 code the RAILGUN SDK needs, and how
are the UNLICENSED contracts and unlicensed circuits treated?

Facts:
- Proof generation needs a GPL-3.0 stack: snarkjs 0.7.6, ffjavascript 0.2.63/0.3.0/0.3.1, wasmcurves 0.2.2,
  wasmbuilder, fastfile, r1csfile, @iden3/* (`tools/railgun-qualification/NOTICE.md:26-31`;
  `ev:licences.json` `byLicence["GPL-3.0"]` = 15).
- Engine 9.9.1 requires `@railgun-community/circomlibjs` 0.0.8 (GPL-3.0, no licence file) for key derivation and
  hashing, so any client that runs the engine conveys GPL code (W6 W6S-09; NOTICE.md:26-28).
- web3 1.10.4 and 20 sub-packages are LGPL-3.0, pulled in through that circomlibjs (NOTICE.md:32-33;
  `ev:licences.json` `byLicence["LGPL-3.0"]` = 21).
- The harness also depends directly on `circomlibjs` 0.1.7 (GPL-3.0) for local Poseidon bytecode
  (`ev:licences.json` `direct`).
- Upstream contracts: `UNLICENSED`, no LICENSE file (NOTICE.md:41-45; `RESEARCH.md:68`). Circuits: "No License is
  provided for any party under any circumstances" (`RESEARCH.md:69-70`). Artifact licence not found [UNVERIFIED]
  (NOTICE.md:46-48).
- A measured browser bundle contains snarkjs, ffjavascript and the circomlibjs fork (W5 finding 6;
  `bev` `build.sdkBundleTotal.brotliBytes` = 2,910,142).
- GhostPay packages are `private` and `UNLICENSED` (`packages/settlement-railgun/package.json:4-5`).
- No GPL module is a dependency of the packages (W6 W6S-09). Since R1 the settlement-railgun real-snarkjs test
  imports snarkjs 0.7.6 (GPL) from the root lockfile or the harness at test time and runs by default; snarkjs is still
  not a dependency of the package (`rg-dev:43`, R1-W6S-05; `84e02a62`).
- W6S-09 status after R1: ACCEPTED-RESIDUAL, kept as a BLOCKER for an owner decision (`rep:r1b-d.md` status table and
  BLOCKERS; NOTICE.md:31).
- REV3 D7: "Prefer commercially permissive dependencies; verify exact licences and audit scope."
  `docs/qualification/gp-cs-01/PROTOCOL.md:25` asks for counsel and owner review before adoption.

Current: SDK only in the isolated harness `tools/railgun-qualification/` (own lockfile, not a workspace, never
shipped; W6 W6S-08); packages declare no GPL dependency (W6 W6S-09).

| Option | Consequence |
|---|---|
| A. Keep harness-only isolation (**current**) | RAILGUN can never run in the shipped app |
| B. Ship the SDK as a separately licensed, user-loaded component after counsel review (W6 W6S-09 remediation) | Legal review needed; GPL obligations apply to that component (not legal advice); separate loading and integrity path; interacts with OD-10 and OD-19 |
| C. Release GhostPay, or the relevant part, under a GPL-compatible licence | Licensing change beyond RAILGUN |
| D. Reject (with OD-02 C) | No licence exposure |

Sub-decisions: (i) local anvil deployment of unmodified UNLICENSED contracts for tests is "outside any grant"
(`RESEARCH.md:204`): accept for tests, or stop; (ii) circuit artifacts: runtime fetch from upstream IPFS versus any
GhostPay redistribution, which has no licence grant (`RESEARCH.md:203`); (iii) R1-W6S-05: confirm that the
package's test-time snarkjs import is inside the D7 gate, or move that test to the harness lane (`rg-dev:43`).

R1 decisions to ratify: R1-W6S-05 (`rg-dev:43`). W6S-09 stays a blocker (`rep:r1b-d.md`).

Blocks: activation.

## OD-04 Audit and trusted-setup evidence

Question: What audit and setup evidence must exist before activation?

Facts:
- No audit report, advisory list or bounty page could be retrieved (`RESEARCH.md:184-194`).
- The trusted-setup transcript link exists; participants and independent verification are [UNVERIFIED]
  (`RESEARCH.md:116`). Setup is a separate gate from BN254 (BN254.md:32).
- The Sepolia implementation matches upstream commits `4beb117f`/`665a08e` (OD-06), so an audit must cover that code.
- W6 was an internal review. MISSION §6 says not to approve the integration only because upstream is audited.
- R1 was implemented by workers of the same session; a further independent review of the R1 code is not reflected
  in this file.
- REV3 D8: "Preserve all security, testing, professional audit and activation gates."

Current: no "audited" claim; every provider guarantee says "no independent audit is implied" (`rg:disclosures.ts:59`).

| Option | Consequence |
|---|---|
| A. Require a professional audit report matched to the deployed commit plus a verified setup transcript (**current posture**) | Activation waits for documents that were not found |
| B. Accept upstream statements without retrieved reports | Conflicts with REV3 D8 |
| C. Commission an independent external review of the GhostPay adapter as well | Cost; covers GhostPay code, not upstream |

Blocks: activation.

## OD-05 D5 GhostPay service fee

Question: Does GhostPay charge its service fee on RAILGUN settlements, and by what mechanism?

Facts:
- REV3 D5 keeps 100-20000 ppm, locked authorization and an atomic confidential fee; basis, rounding and dust are open.
  SCOPE-1215:9 preserves "existing approved fee policy".
- The adapter discloses the `ghostpay-service` component as an exact 0 (`rg:provider.ts:459`) with
  `ghostpayServiceFee: 'not applied (D5 open)'` in the quote data (`rg:provider.ts:480`; `rg-readme:218`;
  `rg:disclosures.ts:21`). Every disclosure must carry that component (`sp:fees.ts:12`).
- A fee recipient may enter only through the deployment manifest (`docs/adr/ADR-LOG.md:25-26`, ADR-0007).
- RAILGUN's own fees: 25 bps shield and unshield on Sepolia (`sev` `deployment.proxy.viaProxy.shieldFee`,
  `.unshieldFee`, pinned block 12349130), none on private transfers (`rg-dev:14`, W3-D8).

Current: option A.

| Option | Consequence |
|---|---|
| A. No GhostPay fee during testnet evaluation (**current**) | Disclosure stays accurate; the RAILGUN fee mechanism stays undecided |
| B. Extra private output note to a GhostPay 0zk address in the same transaction, like the broadcaster fee note (`RESEARCH.md:155`) | Not designed or tested [UNVERIFIED]; GhostPay, as note recipient, could decrypt each fee note and learn its amount and timing (inference from trial decryption, `RESEARCH.md:181`); recipient address must come from the manifest; client-side only, so a modified client can omit it (inference) |
| C. Public fee transfer at shield or unshield | Visible on chain and links GhostPay to deposits or withdrawals; not designed [UNVERIFIED] |
| D. No GhostPay fee for RAILGUN | No revenue from this provider |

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
  evidence, else `PROVENANCE_MISMATCH` (`tools/railgun-qualification/sepolia/verify.mjs:71-90`; `rep:r1b-d.md`
  W6S-01 row, `0d2ce3a2`), and the stale text was corrected in
  `6867d3e1` (`rg:deployment.ts:133-140`, `rg-readme:312-315`, `BN254.md:4`, `:42`). Remaining text gap: the provider
  descriptor's provenance list still names only `Railgun-Privacy/contract @36bcf5ed` after the deployment's own
  provenance lines (`rg:provider.ts:357`); the deployment lines it includes do name `@4beb117f`
  (`rg:deployment.ts:159`).
- All local E2E evidence used `36bcf5ed` (`bev` `upstream.commit`; W1a). The R1 harness runs used the same local
  fixture contracts (`rep:r1b-d.md`; `PRIVACY.md` "How to read this document", `fx`).
- Governance: proxy admin is a contract `0x3d1171cc…f1ae`; `owner()` is `0x90E1A007…C62d`
  (`sev` `deployment.proxy.admin`, `deployment.proxy.viaProxy.owner`, pinned block 12349130). See OD-16.
- 54/54 on-chain verification keys equal the official artifacts (`sev` `verifierParity.summary.matched`). Activity in
  blocks 12299131 to 12349130: 25 Nullified, 29 Shield, 22 Transact, 18 Unshield events (`sev` `liveness.counts`,
  `liveness.fromBlock`, `liveness.toBlock`).
- No Sepolia transaction was ever sent (`rg-readme:312-315`). The read-only Sepolia runs are listed in
  `INFRASTRUCTURE.md` section 6: W1b (block 12347890), the provenance read (block 12348244), R1 worker D run 1
  (block 12349112, incomplete liveness) and run 2 (block 12349130, the committed `sev`), and one accidental read-only
  run of the old `verify.mjs` (block 12348980; its POI probe was refused by the session egress proxy; evidence set
  aside to session scratch) (`rep:r1b-d.md` EVIDENCE and FINDINGS). REV3 closing line and SCOPE-1215:5 authorize no
  live testnet deployment or activation; the coordinator brief allows read-only Sepolia calls.
- Base Sepolia (84532) is on the settlement-provider allowlist (`sp:network.ts:8`) but has no RAILGUN entry in
  shared-models 8.2.3 (`RESEARCH.md:78-88`; `rec-readme:261-263`).

Current: candidate pinned as `testnet-candidate`, not approved, cannot activate, read-only access only.

| Option | Consequence |
|---|---|
| A. Approve the candidate as pinned and accept the W6S-01 equivalence argument | Fastest; needs status `owner-approved` and an approval naming the new digest (OD-13); code paths that differ (token blocklist, Shield emit) are not exercised by E2E |
| B. Re-run harness E2E and fixture capture against `4beb117f`/`665a08e` first (W6 W6S-01 remediation) | More work; evidence then matches deployed code |
| C. No Sepolia; local 31337 only (**current**) | No real POI or network data; OD-07 and OD-08 wait |

Also decide: permission to send Sepolia transactions with synthetic keys and testnet funds (funding source not
evaluated [UNVERIFIED]); keep Base Sepolia excluded.

Blocks: Sepolia testing, activation.

## OD-07 POI node choice and POI trust residual

Question: Which Private POI node is used, and is "POI status as asserted by the local wallet engine" acceptable?

Facts:
- The SDK has no default POI node (`sev` `poi.poiNodeUrlDefaultsInSdk`). Docs name `https://ppoi.fdi.network` as a
  community aggregator example (answered HTTP 200 on 2026-12-16, `RESEARCH.md:145`) and
  `https://ppoi-agg.horsewithsixlegs.xyz` as a test aggregator "not for production"
  (`sev` `poi.documentedPublicAggregator`).
- The aggregator probe is opt-in since R1 (`--poi-probe`, `tools/railgun-qualification/sepolia/verify.mjs:9-11`, `:35`,
  `:132`) and was not run for the committed file (`sev` `poi.documentedPublicAggregator.probe.run` = false). Earlier
  probes were refused by the session egress proxy ("CONNECT tunnel failed, response 502"; `git show
  96f099b3:tools/railgun-qualification/sepolia/evidence/sepolia-verification.json` `poi.documentedPublicAggregator.probe`;
  `rep:r1b-d.md` FINDINGS for the accidental run), so the aggregator was never reached. Its liveness is [UNVERIFIED].
- POI is required on Sepolia from block 5944700 (`rg:deployment.ts:153`; `RESEARCH.md:148`). The required list is
  "Chainalysis OFAC Sanctions API" (`RESEARCH.md:143`); its list key is pinned (`rg:deployment.ts:154`, `:162`).
- The node sees IP, timing and the wallet's blinded commitments; an operator correlating by IP and timing can link
  sender to recipient and deposit to withdrawal (W6 RG-PRIV-01, medium). FIXED in `55d08397` and `10ae1934`: the
  structured disclosure now lists IP address, timing, sender public address, deposit-withdrawal link and
  sender-recipient link for the eligibility service (`rg:disclosures.ts:53`), with matching text (`rg:disclosures.ts:12`).
- Residual R1-W1c-D1 (ACCEPTED-RESIDUAL, `rg-dev:29`): POI status still comes from the engine's balance buckets
  ("as asserted by the RAILGUN engine", `rg:provider.ts:517`). R1 adds checks before that: the engine must report
  exactly the pinned list keys, refreshed within 600 s, else eligibility is `unavailable` (`rg:provider.ts:499-509`).
  A lying port is still not detectable (`ev:port-e2e.json` `residuals[0]`, severity medium; label
  `node-test-2026-12-16T11:04:30.706Z`, committed in `0d2ce3a2`). The POI-required path cannot run on 31337, so it
  is not exercised end to end [UNVERIFIED] (`h-dev:43`, P5; `rg-readme:309-311`). The contract does not enforce POI
  (W1c). An honest engine filters to Spendable when POI is required (W6 W6-05 verdict).
- W6-05 / W1c D1b FIXED in `55d08397`: the factory re-runs `validateDeployment` (`rg:provider.ts:320`), which
  requires `poiRequired: true` and pinned list keys on public testnets (`rg:deployment.ts:83`, `:95`).
- REV3 D4 permits external providers "with independent verification". R1 decided not to verify POI proofs in the
  adapter, because that would mean reimplementing the POI protocol (`rg-dev:29`).
- Freshness windows: eligibility 300 s (`rg:provider.ts:327`), POI list refresh 600 s (`rg:provider.ts:117-118`,
  `:328`).

Current: no node configured; on Sepolia eligibility is `unavailable` unless the port reports a reachable node and the
pinned, fresh POI lists (`rg:provider.ts:499-509`).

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

R1 decisions to ratify: R1-W1c-D1 (`rg-dev:29`); harness P5 (`h-dev:43`).

Blocks: Sepolia testing (spends), activation.

## OD-08 Approved test asset

Question: Which asset may RAILGUN use on Sepolia, and is the local synthetic token acceptable?

Facts:
- REV3 D2: one approved stablecoin on Ethereum testnet; exact token unapproved.
- No RAILGUN-documented Sepolia stablecoin (`RESEARCH.md:104`; `sev` `tokens.docsStablecoinForSepolia`).
- Read on Sepolia, both marked "NOT APPROVED": Circle USDC `0x1c7D…7238` (6 decimals, a proxy, RAILGUN blocklist
  false) and WETH `0xfFf9…6B14` (18 decimals) (`sev` `tokens.candidates[*]`).
- Off 31337 an asset needs status `owner-approved` (`sp:network.ts:152`). Since R1 the adapter also refuses an asset
  whose on-chain decimals differ from the policy (`TOKEN_DECIMALS_MISMATCH`, `rg:deployment.ts:208`; `rep:r1-b.md`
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

Blocks: Sepolia testing, activation (local sub-decision: nothing).

## OD-09 ADR-0004 exception and THIRD_PARTY.md drift

Question: Approve `poseidon-lite` 0.3.0 and `@scure/base` 1.2.6 as runtime dependencies of `settlement-railgun`? Who
regenerates THIRD_PARTY.md, and when?

Facts:
- `packages/settlement-railgun/package.json:27-28` adds both. ADR-0004 says "No other crypto library" beyond noble
  and viem (`docs/adr/ADR-LOG.md:14-15`).
- Both were already locked at main `d428dffc`, MIT, no new tarballs; `poseidon-lite` ships no LICENSE file; pool-sdk
  and pool-circuits already use `poseidon-lite` without an exception (W6 W6S-03, W6-CRYPTO-05; both low).
- Known-answer vectors and a field guard refuse r, r+1 and -1 (W6 W6-CRYPTO-05 verdict); `assertPoseidonVectors()`
  runs before any provider exists (`rg-readme:272-275`).
- The coordinator brief forbade new runtime deps in `packages/*`; the stated D7 reason is not triggered (both MIT).
- THIRD_PARTY.md consumer lists omit `settlement-railgun` (`THIRD_PARTY.md:138`, `:243`; unchanged since `96f099b3`).
  Its `--check` already fails on main `d428dffc` (CF; W6 W6S-03). Draft PR #1011 owns the drift gate and regeneration.
- R1 status: W6-CRYPTO-05 and W6S-03 are ACCEPTED-RESIDUAL under R1-W6-CRYPTO-05 / W6S-03. The ADR-0004 exception and
  the regeneration are coordinator documents and were not changed in R1 (`rg-dev:45`; `rep:r1-b.md`).

Current: dependencies present and disclosed as an owner decision (`rg-dev:10`, W3-D4; `rg-readme:267-282`);
THIRD_PARTY.md not regenerated here; no ADR-0004 exception recorded.

| Option | Consequence |
|---|---|
| A. Approve the exception (exact pins, vectors) | ADR-0004 amended for this package |
| B. Move commitment recomputation behind the injected port | Adapter would no longer recompute commitments; its refusal of recipient swaps and commitment edits (`ev:port-e2e.json` `f.cases["i.recipientSwap"]`, `["iii.commitment"]`, both `RECIPIENT_MISMATCH`) would rest on the port (inference) |
| C. Reuse the pool-sdk Poseidon wrapper | Couples RAILGUN to a Privacy Pools package (MISSION §7 independence) |
| THIRD_PARTY A. Merge #1011 first, then regenerate in #1013 (**current plan**, CF) | Sequencing dependency on #1011 |
| THIRD_PARTY B. Regenerate inside #1013 | Conflicts with #1011 |

R1 decisions to ratify: R1-W6-CRYPTO-05 / W6S-03 (`rg-dev:45`).

Blocks: merge.

## OD-10 Production CSP

Question: Change the production Content Security Policy so the RAILGUN SDK can run?

Facts:
- Production CSP has `script-src 'self'` and `worker-src 'self'` (`apps/web/index.html:13`;
  `apps/web/public/_headers:5`; `_headers` does not apply on GitHub Pages, `_headers:1`). Both files are unchanged
  since `96f099b3`.
- Exact production CSP: engine start fails on WebAssembly compilation (`bev` `summary.ghostpayCsp.failures[0]`).
- Adding `'wasm-unsafe-eval'` only: both proof modes hang to the 90 s timeout with no error
  (`bev` `summary.ghostpayCspWasm.failures`).
- Adding `'wasm-unsafe-eval'` and `worker-src 'self' blob:`: proofs succeed, main 1264 ms, worker 1461 ms
  (`bev` `summary.ghostpayCspWasmBlob.proofMain`, `.proofWorker`).
- W5 hang: FIXED in `55d08397`. Every port call has a watchdog (call 30 s, sync 15 min, prove 10 min, verify 2 min;
  `rg:provider.ts:82`); on timeout the signal is aborted, the journal goes to `failed` and the error is `PORT_TIMEOUT`
  (`rg-dev:42`, R1-W5). The harness port checks the abort signal, but the SDK call itself keeps running in the
  background (ACCEPTED-RESIDUAL, `h-dev:41`, P3). Whether the engine stops its worker depends on the port
  (`rg-readme:319-320`).
- W5 CSP false positive: FIXED as a new API in `83af3d8a`. `detectRuntimeAsync` compiles and instantiates an empty
  WebAssembly module and can start a blob worker (`sp:runtime.ts:191-206`); a `strict-csp-like` profile pins the case
  (`sp:runtime.ts:244-250`). The synchronous `detectRuntime` still reports WebAssembly as available under such a CSP
  and is documented as a hint (ACCEPTED-RESIDUAL, `sp-dev:42`, R1-W5). The UI counts WebAssembly and workers as
  supported only after the active probe (`rg:ui-model.ts:19-20`, R1-F-RUNTIME). Real browser CSP behaviour of the
  probe is [UNVERIFIED] (`sp-dev:42`).

Current: CSP unchanged, so the SDK cannot run in the production build.

| Option | Consequence |
|---|---|
| A. Keep the CSP (**current**) | No in-browser RAILGUN |
| B. Add both directives site-wide | Any same-origin script may compile WebAssembly and start blob: workers (inference); weakens the whole app's policy |
| C. Separate HTML entry or origin for RAILGUN with its own CSP | Meta CSP is per document; feasibility on static hosting [UNVERIFIED] |
| D. `'wasm-unsafe-eval'` only plus single-thread proving | UI freeze (OD-11); W5 reads snarkjs 0.7.6 verify as always multi-threaded, so this may still hang (source reading, not instrumented [UNVERIFIED]); the R1 watchdog would then end the attempt as `failed` |

Also decide: the watchdog defaults (configurable 1 ms to 1 h, `rg-dev:42`).

R1 decisions to ratify: R1-W5 (both: `rg-dev:42`, `sp-dev:42`); R1-F-RUNTIME (`rg:ui-model.ts:19-20`); harness P3
(`h-dev:41`).

Blocks: activation.

## OD-11 ADR: witness data in Web Workers

Question: May secret-derived proving data (witness, circuit inputs) be posted to Web Workers?

Facts:
- snarkjs 0.7.6 `src/groth16_prove.js:85-97` passes the full witness to `multiExpAffine`; its own nested ffjavascript
  0.3.1 (`snarkjs/package.json` dependencies; `snarkjs/node_modules/ffjavascript/src/threadman.js:186`) posts that
  work to Web Workers unless `singleThread` is set (W5 finding 3; W6-CRYPTO-08; `PRIVACY.md` section 1). W5 cited the
  top-level ffjavascript 0.2.63 (`threadman.js:179`), which belongs to circomlibjs 0.1.7, not to snarkjs.
- GhostPay invariant: secrets are never posted "to a worker beyond the documented scan hand-off"
  (`.claude/skills/ghostpay-security-invariants/SKILL.md:22-23`).
- Measured 01x02 proof medians: main thread 1169 ms, own worker 1236 ms, single-thread 2776 ms with page freezes of
  2527/2389/2609 ms; at 6x CPU emulation single-thread 18,805 ms with a 17,112 ms freeze
  (`bev` `summary.baseline.proofMain`, `.proofWorker`, `.proofMainSingleThread`,
  `summary.throttle6Mobile.proofMainSingleThread`). Mobile is emulation only (`notTested.physicalMobile`).
- R1 did not change proving or worker use (no R1 commit touches `tools/railgun-qualification/browser`;
  `git diff --stat 96f099b3 6867d3e1 -- tools/railgun-qualification/browser` is empty).

Current: no in-product prover; measurement in the harness only.

| Option | Consequence |
|---|---|
| A. ADR allowing same-origin workers to receive witness data | Amends the invariant; workers join the secret boundary |
| B. Single-thread only | UI blocked during each proof: longest heartbeat gaps 2,527, 2,389 and 2,609 ms in 3 desktop samples, and 17,112 ms in the single 6x-emulation sample (`bev` `summary.baseline.proofMainSingleThread.maxHeartbeatGapMs`, `summary.throttle6Mobile.proofMainSingleThread.maxHeartbeatGapMs`) |
| C. Own module worker with `singleThread` inside | Not measured [UNVERIFIED] |

Blocks: activation.

## OD-12 Engine plaintext-at-rest storage

Question: How is local RAILGUN data protected at rest?

Facts:
- Engine 9.9.1 encrypts only the wallet record; decrypted notes (value, random, counterparties, memo, nullifier, POI
  data) are stored as plain msgpack (`RESEARCH.md:178`; `rec-readme:239-244`; `rg:recovery/requirements.ts:39-42`).
- W6 RG-PRIV-02 (low) after R1: ACCEPTED-RESIDUAL R1-RG-PRIV-02. Every guarantee carries the at-rest text
  (`rg:disclosures.ts:25`, `:61`) and a structured `atRest` list per operation (`rg:disclosures.ts:29-44`;
  R1-INT-RG-PRIV-02, `rg-dev:58`, `sp-dev:52`). The port contract requires an encrypting or in-memory store
  (`rg-dev:40`). The UI shows `atRest` as its own "kept on this device" section with its own acknowledgement
  (`rg:ui-model.ts:12-15`, R1-F-OBSERVER, R1-F-DEVICE-ACK; `10ae1934`). Whether the engine stores the shield sender's
  public address is [UNVERIFIED]; it is listed to fail closed (`rg-dev:58`).
- The settlement-provider `Observer` type was not widened; `atRest` is a separate field. Widening it is an open owner
  decision (`sp-dev:52`, R1-INT-RG-PRIV-02).
- Harness: the engine store must be `memdown` (FIXED in `0d2ce3a2`; `h-dev:39`, P1; `ev:port-e2e.json` `engineDb`).
  The browser measurement harness still uses level-js (`tools/railgun-qualification/browser/src/entry.mjs:8`, `:186`).
- EP-VAULT-1 (MUST): notes and secrets only through `@ghostpay/secret-box` (`docs/remote/privacy-specs/external-pools.md:234`).
- Journal sealing is caller-supplied (`rg-dev:19`, W3-D13). Since R1 `seal`/`open` receive a context (intent digest,
  version, state) to bind as associated data (`rg:provider.ts:41-48`, `:94-96`; W6 RG-INFO-01 FIXED in `55d08397`).
  The harness test sealer binds that context but is NOT encryption (`h-dev:44`, P6; `ev:port-e2e.json`
  `journalSeal`). Production needs a real authenticated-encryption sealer (`rep:r1b-d.md` OWNER DECISIONS 4).
- The restore session key can be recognised from a public 0zk address (`rec-readme:280-281`; W6 RG-PRIV-03, info).
  ACCEPTED-RESIDUAL R1-RG-PRIV-03: a keyed fingerprint needs a vault-derived secret in the recovery API, left to the
  owner (`rec-readme:294-295`).
- Error views never show or copy the error message (`rg:ui-model.ts:23`, R1-F-ERRORS); recovery messages are fixed
  text (W6 RG-PRIV-04 FIXED in `cdf1ddb9`; `rep:r1-c.md`).
- level-js 6.1.0 is deprecated upstream; the engine needs its abstract-leveldown 7 API (W5 finding 8).

Current: no product storage adapter; plaintext storage is disclosed, not prevented.

| Option | Consequence |
|---|---|
| A. Require an encrypting storage wrapper keyed through `@ghostpay/secret-box` | New construction around WebCrypto AES-GCM that needs review (inference); performance [UNVERIFIED] |
| B. In-memory engine DB with full rescan after every unlock | Nothing at rest; Sepolia-size scan time unmeasured (the recovery E2E chain head was block 1250, `ev:recovery-e2e.json` `activity.head`) |
| C. Accept plaintext with disclosure | Needs an EP-VAULT-1 exception; anyone with profile access reads payment history |

Also decide: journal seal key source and the production sealer; session-store encryption and a keyed session
fingerprint (R1-RG-PRIV-03); widen `Observer` or keep `atRest` separate (R1-INT-RG-PRIV-02); level-js versus
browser-level.

R1 decisions to ratify: R1-RG-PRIV-02 (`rg-dev:40`); R1-INT-RG-PRIV-02 (`rg-dev:58`, `sp-dev:52`); R1-RG-PRIV-03
(`rec-readme:294-295`); R1-F-OBSERVER, R1-F-DEVICE-ACK, R1-F-ERRORS (`rg:ui-model.ts:12-15`, `:23`); harness P1 and P6
(`h-dev:39`, `:44`).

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
- The adapter uses the bound check (`rg:provider.ts:598-602`) and computes the digest with `railgunDeploymentDigest`
  (`rg:provider.ts:347`). The digest covers deployment id, chain, addresses, code hashes, fee caps, POI fields, list
  keys, `minConfirmations`, status and artifact pins (`rg:deployment.ts:126-130`). It does not cover the RPC, POI node
  URLs or broadcaster policy, which `sp-dev:37` names as possible digest content (OWNER DECISION R1-W6-07).
- ACCEPTED-RESIDUAL R1-W6S-10: the legacy `evaluateActivation`/`assertActivated` stay unbound and unauthenticated
  for read-only UI status and compatibility (`sp:activation.ts:95-111`; `sp-dev:38`).
- Provider version is `0.2.0` (`rg:provider.ts:35`); approvals for 0.1.0 no longer activate (`rg-dev:44`,
  R1-VERSION).
- Off 31337 the UI offers a provider only when `activation.authenticated === true` (`rg:ui-model.ts:18`, R1-F-AUTH).
- The repo has a manifest signature module whose `RELEASE_KEY` is deliberately `undefined` until an offline key is
  generated (`packages/chain-adapters/src/deploymentsSignature.ts:14-19`).
- Web invariant: payment stays disabled without an authenticated manifest (`SKILL.md:24`).

Current: no record and no verifier exist, so the provider is disabled everywhere (`sp:activation.ts:45`); off 31337
bound activation is refused without a verifier (`sp:activation.ts:175-176`).

| Option | Consequence |
|---|---|
| A. Build-time constant in a committed, reviewed release config | Approval equals code review plus release; off 31337 a verifier is still required, so it would check against the committed constant (inference) |
| B. Signed record checked by an injected `ApprovalVerifier` against the pinned release key | Owner must first generate the offline release key and choose the scheme |
| C. No scheme (**current effect**) | Off-31337 activation impossible |

Also decide: who may sign; the maximum validity (90 days today); what goes into the deployment digest (R1-W6-07);
when the legacy unbound API is removed (R1-W6S-10).

R1 decisions to ratify: R1-W6-07 (`sp-dev:37`); R1-W6S-10 (`sp-dev:38`); R1-VERSION (`rg-dev:44`); R1-F-AUTH
(`rg:ui-model.ts:18`).

Blocks: Sepolia testing through the adapter, activation.

## OD-14 Abandon path and the no-deadline residual

Question: How does an intent leave `submitted` when its transaction never lands, and is the residual acceptable?

Facts:
- Write-ahead rule: `submitted` is saved before anything leaves the device; afterwards the state changes only on
  chain evidence and never becomes `expired` (`sp:lifecycle.ts:17-24`).
- W6-04 (medium) is FIXED with residuals. `submitted -> abandoned` is legal only with chain evidence
  (`sp:lifecycle.ts:32`; `validateAbandonEvidence` `sp:lifecycle.ts:312-336`): no receipt (or, for a spend, its own
  bound reverted receipt), at least `minConfirmations` blocks since submission (at least 12 off 31337, `:325`), spend
  nullifiers unspent, and the user's acknowledgement that a signed transaction may still land. An intent abandoned
  after submission stays watched; chain evidence can still move it to `included` or `failed`
  (`sp:lifecycle.ts:21-22`, `:37`). Adapter: `abandon` (`rg:provider.ts:968-1010`; `rg-readme:160-174`). Restore
  reports it as `abandoned-watched`; it does not block spends, but the UI must keep watching (`rec-readme:303-304`);
  the UI shows an abandoned record with unknown `everSubmitted` as still watched (`rg:ui-model.ts:21`). Commits:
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
  `submitted` (`rg:provider.ts:630-637`).
- Duplicate guard (W6-09): `intentContentKey` (HMAC-SHA-256 with a wallet secret) and exclusive acquire
  (`sp:journal.ts:21`, `:31`, `:36`; FIXED in `83af3d8a`, passed by the adapter `rg:provider.ts:102-103`).
  ACCEPTED-RESIDUAL R1-W6-09: atomic only as far as the journal port is linearizable; of two racing tabs at most one
  proceeds and both may refuse; a Web Lock would be stricter (`sp-dev:36`). A "different" payment (other amount or
  recipient) from the same notes is not blocked by the content key (`rg-dev:57`).
- A spend whose own transaction reverted and whose nullifiers stay unspent is `unresolved` for restore until it is
  abandoned (`rec-readme:296-298`); an `unresolved` intent blocks spends with no time limit (`rec-readme:276-278`).
  `rec-readme:296-298` was written before R1-INT-W6-04 and says "until an owner-approved abandon rule exists".
- Relayed submission is not enabled (OD-17), so no relayed timeout exists.

Current: evidence-gated abandon; the record stays watched; retries of spends must share a nullifier.

| Option | Consequence |
|---|---|
| A. Evidence-gated abandon plus disclosure of the residual (**current**, R1-W6-04) | A signed or broadcaster-held transaction can still land after abandon; reconcile must catch it; a deposit retry can pay twice |
| B. Stricter: no retry at all while the old proof or signed transaction could land (user-side invalidation first: a confirmed same-nonce replacement, or re-spending the same notes) | Not implemented; leaves notes locked until the user spends them another way (`rg-dev:57`, `sp-dev:53`); re-spend path not tested (inference from nullifier design) |
| C. No exit (pre-R1 behaviour) | One stuck intent blocks all RAILGUN spends |

Also decide: a user-acknowledged timeout for relayed submission if C2 is ever enabled (W6 W6-04 remediation); whether a
Web Lock is required around authorization (R1-W6-09); a dropped-transaction rule for intents that stay `unresolved`
(`rec-readme:276-278`).

R1 decisions to ratify: R1-W6-04 (`sp-dev:34`; `rec-readme:303-304`); R1-W6-04-DEPOSIT, R1-W6-04-RETRY (`rg-dev:30`,
`:32`); R1-INT-W6-04 (`sp-dev:53`, `rg-dev:57`); R1-INT-RETRY-TREE (`rg-dev:59`); R1-W6-09 (`sp-dev:36`); R1-F-WATCHED
(`rg:ui-model.ts:21`).

Blocks: activation.

## OD-15 Delivery semantics

Question: Is `confirmed` (included at depth) enough, or must the payee confirm receipt before anything says "paid"?

Facts:
- `confirmed` means included and at the pinned depth, not delivered (`rg:provider.ts:151-152`); every guarantee says
  so (`rg:disclosures.ts:24`, `:61`). `reconcile` sets it only for a receipt bound to the intent at the deployment's
  depth (`rg:provider.ts:910-963`, `:947`; binding `:859-864`).
- W6-CRYPTO-01 (low) is FIXED in `55d08397` and `10ae1934`: the note memo must be empty and `annotationData` exactly
  62 bytes, else `CALLDATA_INVALID` (`rg:calldata.ts:129-138`); the UI label is "Confirmed on chain" with an
  "included, not delivered" explanation (`rep:r1b-f.md` W6-CRYPTO-01 row).
- Whether the recipient can decrypt is still not checked: that needs the payee's viewing key or EC arithmetic, which
  the package must not implement (`rg-readme:304-308`). Only the prover can bind a wrong ciphertext (W6 PoC:
  third-party edit fails verification).
- ACCEPTED-RESIDUAL R1-W6-CRYPTO-01: no payee acknowledgement is implemented; a payee-side scan acknowledgement is an
  owner/product decision (`rg-dev:33`).

Current: chain-evidence meaning; dormant, no "paid" text.

| Option | Consequence |
|---|---|
| A. Accept "included" semantics; UI never says paid or delivered for private transfers (**current**, R1-W6-CRYPTO-01) | Merchant may not see a payment the payer's journal shows as confirmed, if the payer's engine misbehaves |
| B. Require payee-side acknowledgement (payee scan finds the note) | Payee must scan; with no GhostPay backend the acknowledgement channel is undesigned [UNVERIFIED] |
| C. Allow only shield and unshield, no third-party private transfers | Removes the main RAILGUN use |

R1 decisions to ratify: R1-W6-CRYPTO-01 (`rg-dev:33`).

Blocks: activation.

## OD-16 Upstream fee governance window

Question: Is upstream governance control over fees, keys and code between quote and inclusion acceptable?

Facts:
- The upstream owner can raise shield or unshield fees to 50% (`RailgunLogic.sol:141-144` at `36bcf5ed`), set
  verification keys (`Verifier.sol:35-39`) and upgrade or pause the proxy; execution uses the live fee
  (`RailgunLogic.sol:328`) (W6 W6-CRYPTO-04, low). `rep:r1b-f.md` (UNVERIFIED) did not re-read the deployed
  `4beb117f` source. This verifier read the harness provenance cache for that build,
  `/home/user/wt/w1-sdk/tools/railgun-qualification/.cache/provenance/build-4beb117/src` (session-local, not
  committed). Its `RailgunSmartWallet.sol` sha256 `9f5a6dda…f10c` equals `ev:provenance-sepolia.json`
  `builds[0].railgunSmartWalletSolSha256`. In that cache the same 50% caps are at `RailgunLogic.sol:138-139`,
  `setVerificationKey` at `Verifier.sol:35` and the live unshield fee at `RailgunLogic.sol:327`. Other files of that
  tree have no committed hash.
- Before signing, the adapter reads both fees and refuses any above the pin (`FEE_ABOVE_PIN`, `rg:deployment.ts:205-207`).
  `authorize` re-quotes after the user's review and refuses if a fee or another bound term changed (`QUOTE_CHANGED`,
  `rg:provider.ts:724-725`, `:622-628`; bound keys `:228`; W6-08 FIXED in `83af3d8a`, `55d08397`).
- W6-CRYPTO-04 FIXED in `55d08397` and `10ae1934`: the quote carries `feeAsOfBlock` and a governance caveat
  (`rg:provider.ts:476-482`; text `rg:disclosures.ts:26`), and `reconcile` compares the included fee and net amount
  and reports `fee-discrepancy` (`rg:provider.ts:153`, `:883-894`, `:917`, `:947-948`). Without a valid fee block the
  UI says "when quoted"; the caveat is shown either way (`rg:ui-model.ts:22`, R1-F-FEE-BLOCK).
- Flag from the code: `feeAsOfBlock` is the block number read after the two fee reads (`rg:deployment.ts:205-209`),
  not a block the fee reads were pinned to.
- ACCEPTED-RESIDUAL R1-W6-CRYPTO-04: a discrepancy is flagged, not prevented; the contract has no max-fee field
  (`rg-dev:36`). Fee arithmetic matches upstream in 120,042 cases (W6 W6-CRYPTO-04).
- Transactions carry no deadline (OD-14). Sepolia governance addresses: OD-06.

| Option | Consequence |
|---|---|
| A. Accept governance trust, disclose it, flag fee mismatches at reconcile (**current**, R1-W6-CRYPTO-04) | Users can pay more than shown if governance acts between the last read and inclusion |
| B. Re-read right before each signature (**current**, re-quote in `authorize`) | Narrows, does not close, the window |
| C. Treat upstream governance as unacceptable | Reject (OD-02 C) |

Current: pre-sign pin and re-quote; disclosure states the fee as of a block with the governance caveat.

R1 decisions to ratify: R1-W6-CRYPTO-04 (`rg-dev:36`); R1-F-FEE-BLOCK (`rg:ui-model.ts:22`).

Blocks: activation.

## OD-17 External services and submission modes

Question: Which third-party services may RAILGUN depend on, and is relayed submission allowed?

Facts:
- Services: the user's RPC; a POI node (OD-07); a hard-coded quick-sync indexer (`rail-squid.squids.live`,
  `RESEARCH.md:179`); a hard-coded IPFS gateway `ipfs-lb.com` (`RESEARCH.md:180`); for relayed mode, Waku service nodes
  and third-party broadcasters (`RESEARCH.md:125`, `:157`). Who sees what: `RESEARCH.md:163-174`, `PRIVACY.md`
  section 9.
- Self-submission makes the public wallet `msg.sender`, linking it to the transaction and, for unshields, to the
  recipient (`RESEARCH.md:158`; `rg:disclosures.ts:11`).
- RG-PRIV-01 FIXED in `55d08397`: off 31337, spends name the eligibility service, indexer and artifact host
  (`rg:disclosures.ts:47`, `:52-55`).
- W6-02 FIXED for `authorize` in `55d08397`: no port, RPC or broadcaster call before activation, consent and the
  reviewed quote (`rg:provider.ts:710-717`). OWNER DECISION R1-W6-02: `prepare*`, `availability` and
  `checkEligibility` still make read-only RPC, engine and POI-node status calls without consent, and a relayed quote
  reads the broadcaster fee cache only (`rg-dev:38`).
- The UI consent names the union of the capability's external services and every external party in the guarantees,
  the RPC provider included (`rg:ui-model.ts:16-17`, R1-F-CONSENT).
- Flag from the code: the structured RPC entry lists IP address, timing, scan range and, for self-submission, the
  sender public address (`rg:disclosures.ts:51`). It does not name the pre-submission reads that R1 added, such as
  `eth_estimateGas` from the submitting address (`rg:provider.ts:640-646`); the free text says the RPC sees "the
  transactions you read or send" (`rg:disclosures.ts:17`).
- MISSION §5: new trust assumptions and external services must be disclosed and approved before becoming mandatory.
  REV3 D4 permits disclosed non-custodial external providers. No configuration needs a GhostPay backend or relayer
  (`RESEARCH.md:167`).

Current: self-submission only unless an integrator injects a broadcaster client; never relayed on 31337
(`rg:provider.ts:350`); relayed needs consent and is never a fallback (`rg:provider.ts:110`;
`ev:port-e2e.json` `g["relayed.noBroadcaster"]` = `CAPABILITY_UNSUPPORTED`). No broadcaster client exists in the repo
or the harness (`PRIVACY.md` configuration C2).

| Option | Consequence |
|---|---|
| A. Self-submission only (**current**) | User needs gas ETH in a public wallet that becomes linked |
| B. Also allow upstream Waku broadcasters with consent | New third parties; Sepolia broadcaster coverage and Tor behaviour [UNVERIFIED] |
| Indexer: allow quick-sync, or full RPC log scan only | Quick-sync discloses scan scope and IP to the indexer; RPC-only scan time on Sepolia unmeasured |
| Artifacts: allow `ipfs-lb.com`, or a user-chosen gateway | Gateway sees IP and timing; integrity rests on hashes and the vkey pin (OD-19) |

Also decide: whether read-only probes before consent are acceptable (R1-W6-02).

R1 decisions to ratify: R1-W6-02 (`rg-dev:38`); R1-F-CONSENT (`rg:ui-model.ts:16-17`).

Blocks: Sepolia testing, activation.

## OD-18 Recovery policy and finality depth

Question: Do RAILGUN recovery records enter the shipped backup format, and which recovery and finality defaults apply?

Facts:
- The inventory is not in the shipped backup format; adding it needs owner approval and #931/#1007 review
  (`rec-readme:97-99`). Without it, restore uses `journalCoverage: 'lost'` (`rec-readme:99`), which always blocks
  spend (`rec-readme:65`, `:274-275`).
- The mnemonic (and optional password) is the root backup (`RESEARCH.md:181`). Exiting through another RAILGUN client
  is outside GhostPay and untested [UNVERIFIED].
- Spend-gate staleness defaults: 32 blocks and 600 s (`rg:recovery/safeguards.ts:26-27`).
- W6-10 FIXED in `55d08397`, `cdf1ddb9` and `9aeaccc9`: confirmation depth is one deployment field, 1 on 31337 and at
  least 12 elsewhere (`rg:deployment.ts:96-101`; Sepolia candidate 12, `:155`); success and revert become final at
  the same depth; restore takes the deployment's value per chain, default 12 (`rec-readme:108-110`); abandon evidence
  off 31337 needs at least `MIN_PUBLIC_TESTNET_CONFIRMATIONS` = 12 (`sp:lifecycle.ts:44`, `:325`). The provider
  option `minConfirmations` was removed (`rg-dev:39`).
- The two recovery defects of W1c are FIXED: a creation block between first and last activity is flagged and the scan
  starts from the deployment block (`cdf1ddb9`; `ev:recovery-e2e.json` check
  `7b.creationBetweenFirstAndLastActivity.flaggedAndAllNotesRecovered(W1c-D2)`); a deposit is not confirmed from an
  unrelated receipt (`5b.restoreDoesNotConfirmDepositFromApproveReceipt(W1c-D3)`). Recovery E2E: 60/60 checks,
  `defects` = [] (`ev:recovery-e2e.json` `summary`; label `node-test-2026-12-16T11:04:34.974Z`, committed in
  `0d2ce3a2`).
- RG-REC-01 FIXED in `cdf1ddb9` (`not-sent` needs the live journal) with ACCEPTED-RESIDUAL R1-RG-REC-01: a rollback to
  an older inventory is detected only while the restore session store survives, and an empty journal next to an
  all-final inventory only through `journalRecordCount` (`rec-readme:288-292`).
- RG-REC-02 FIXED in `55d08397` and `9aeaccc9`: the spend gate runs before the write-ahead record and sees every
  journal record (`rg-dev:41`, `:55`). Deposits are not gated by the inventory but are refused while another intent
  may be on chain (`rg-dev:41`).
- RG-REC-03 FIXED in `cdf1ddb9`: only a branded backup confirmation counts (`ev:recovery-e2e.json` check
  `8.gate.plainBackupObjectRefused(BACKUP_UNCONFIRMED, RG-REC-03)`). Default R1-RG-REC-03: confirmations have no maximum age (`rec-readme:293`).
- RG-REC-06 FIXED in `55d08397` and `cdf1ddb9`: a deposit without a hash reconciles from its Shield log, and an
  unreconcilable intent stays `unresolved` while spend stays blocked (`ev:recovery-e2e.json` checks
  `5.depositWithoutHash.confirmedByShieldEvent(RG-REC-06)`, `8.unreconcilableIntentStaysUnresolved(RG-REC-06)`).
- W6-03 (medium) FIXED in `55d08397`, `cdf1ddb9` and `9aeaccc9`: the provider counts a receipt only if the transaction
  went to the proxy with the recorded calldata and, for self-submission, from the submitter (`rg:provider.ts:859-864`).
  ACCEPTED-RESIDUAL R1-W6-03: restore binds by target, calldata digest and effect, not by sender, so a third party
  replaying the same calldata is reported as this intent's inclusion (`rec-readme:299-302`). Default R1-W6-03: a
  deposit's own reverted receipt is final (`failed`) at depth; a spend's is not (`rec-readme:296-298`; see OD-14).
- R1-INT-WIRING and R1-INT-BINDINGS: the gate gets the journal view and record count; `recoveryBindings()` exports
  `txKeccak`, deposit `npk`, nullifiers and per-chain depth; no recovery check was relaxed (`rg-dev:55-56`).
- REV3 D6: independent recovery, encrypted backups, reconcile chain state before retry.

Current: inventory stored as opaque bytes through existing encrypted ports, not in backups; spend blocked after
storage loss; 12 confirmations off 31337.

| Option | Consequence |
|---|---|
| A. Add inventory v1 to the shipped backup format (migration, #931/#1007 review) | Restore can reach a spendable state after storage loss |
| B. Keep it out (**current**) | After storage loss GhostPay blocks RAILGUN spends until an override exists |
| C. Define a reviewed `lost` override (full rescan from the deployment block) | Needs UX and policy |

Also ratify: staleness defaults; the finality floor of 12 (R1-floor); a maximum backup-confirmation age; whether a
remote or user-held counter should close the rollback residual (R1-RG-REC-01).

R1 decisions to ratify: R1-W6-10 (`rg-dev:39`); R1-floor (`sp-dev:43`); R1-RG-REC-02 (`rg-dev:41`); R1-RG-REC-01 both
parts, R1-RG-REC-03, R1-W6-03 both parts (`rec-readme:288-302`); R1-INT-WIRING, R1-INT-BINDINGS (`rg-dev:55-56`).

Blocks: activation.

## OD-19 Upstream SDK provenance and supply chain

Question: On what basis would GhostPay trust the RAILGUN SDK in a shipped client?

Facts:
- npm wallet 11.3.5, engine 9.9.1, shared-models 8.2.3 and waku client 10.0.1 cannot be matched to public git
  commits; public default branches lag (`RESEARCH.md:14`).
- The wallet pins axios 1.7.2, its artifact downloader, with known advisories (W1a;
  `tools/railgun-qualification/NOTICE.md:72-74`).
- Harness tree: 859 lock entries, all from registry.npmjs.org with integrity hashes (W6 W6S-08 verdict). The finder
  also reports 855 verified registry signatures and 92 attestations from `npm audit signatures` (W6S-08 finder
  evidence); the W6 verifier did not re-run that check, so those two counts are finder-reported only. The harness
  lockfile is unchanged since `96f099b3` (`git diff --stat 96f099b3 6867d3e1 --
  tools/railgun-qualification/package-lock.json` is empty).
- Artifacts: the wallet hashes zkey and wasm only at download, never vkey, never cached files (`RESEARCH.md:113`;
  W6 W6S-06). The adapter pins the vkey and compares it with the on-chain key (`rg-dev:11`, W3-D5). In the package
  the zkey and wasm digests stay port-attested (ACCEPTED-RESIDUAL R1-W6S-06, `rg-dev:37`; `rg-readme:317-318`). The
  harness port now hashes the exact bytes the prover loads, cache hits included (FIXED in `0d2ce3a2`; `h-dev:40`, P2):
  a tampered cached file is refused with `ARTIFACT_MISMATCH` and the restored cache passes (`ev:port-e2e.json`
  `f.cases["vi.tamperedCachedArtifact"]`, `["vi.afterCacheRestored"]`).
- The verifier stays an injected trust root. The factory runs a known-answer test under the watchdog
  (`rg:provider.ts:346`; `rg:verifier-kat.ts:70-86`; W6-CRYPTO-03 FIXED in `55d08397`); a verifier that special-cases
  the test inputs is not detectable (ACCEPTED-RESIDUAL R1-W6-CRYPTO-03, `rg-dev:35`).
- Native prebuilt binaries load in the harness despite `--ignore-scripts`; NOTICE now says so (W6S-04 FIXED as
  documentation in `0d2ce3a2`; `NOTICE.md:57-66`). Whether keccak, secp256k1 and utf-8-validate load prebuilds or JS
  fallbacks in a full E2E is [UNVERIFIED] (`NOTICE.md:65-66`).
- Bundle: 2,910,142 B brotli (`bev` `build.sdkBundleTotal.brotliBytes`), plus the circuit files per shape. Only the
  01x02 shape was measured: 4,429,517 B served (`bev` `summary.baseline.artifactBytesServed`; W5).

Current: SDK only in the harness; adapter treats port output as untrusted (W3); artifact digests port-attested.

| Option | Consequence |
|---|---|
| A. Accept the npm tarball (integrity hash) as the audit unit, add app-level controls: re-hash artifact bytes on every load (as the harness port now does), keep the vkey pin, lazy-load the SDK | Engineering work; trust rests on the npm publisher |
| B. Override vulnerable transitive deps (e.g. axios) | Departs from the tested upstream tree; needs re-qualification |
| C. Wait for upstream tags or provenance matching npm | Timing outside GhostPay control |

R1 decisions to ratify: R1-W6S-06 (`rg-dev:37`); R1-W6-CRYPTO-03 (`rg-dev:35`); harness P2 (`h-dev:40`).

Blocks: activation.

## OD-20 Browser support and Tor Browser posture

Question: Which browsers must be qualified before activation, and what is the Tor Browser policy?

Facts:
- Only headless Chromium 158 was tested; Firefox, Safari/WebKit, Tor Browser, physical mobile and headed Chromium were
  not (`bev` `notTested`). Mobile figures are emulation; workers were likely not throttled [UNVERIFIED]
  (W5 finding 7). R1 ran no browser measurement (OD-11).
- With WebAssembly off, engine start fails and the SDK has no JavaScript fallback (`bev` `summary.wasmDisabled.failures`).
- Tor Browser security-level handling of WebAssembly is cited in W5 from Tor Project pages; which release does what is
  [UNVERIFIED]; the `tor-browser-safer-like` runtime profile is a simulation, not a measurement (`sp:runtime.ts:231-238`).
  Tor changes the network path only; on-chain data stays public (`RESEARCH.md:126`). Tor compatibility is not
  transaction confidentiality.
- The dormant UI is English only; i18n is not wired (W5). W5 lists this as an owner decision: whether i18n is
  required before activation.
- Since R1 the UI treats the synchronous runtime report as a hint and marks WebAssembly and workers as supported only
  after the active probe (`rg:ui-model.ts:19-20`, R1-F-RUNTIME; `sp:runtime.ts:191-206`).

| Option | Consequence |
|---|---|
| A. Desktop Chromium-family only for a testnet pilot | Narrow audience |
| B. Require Firefox, Safari and physical-mobile runs before activation | More qualification work |
| C. Tor Browser: unsupported at Safer/Safest (fail closed with explanation), or test at Standard | Must not be described as transaction confidentiality |

Current: nothing activated; the runtime check fails closed when WebAssembly is missing, and the active probe removes
the CSP false positive for callers that use it (OD-10).

R1 decisions to ratify: R1-F-RUNTIME (`rg:ui-model.ts:19-20`), shared with OD-10.

Blocks: activation.

## OD-21 Lean-build guard (owned by PRs #929 and #906)

Question: Who adds the RAILGUN settlement packages to the lean-build guard, and when?

Facts:
- The guard regex (`apps/web/scripts/localBuildProfile.mjs:123`) and the stopped-products table do not name
  `settlement-provider` or `settlement-railgun` (W6 W6S-07, info). The file is unchanged since `96f099b3`.
- R1 added an own-folder guard instead: `apps/web/src/features/future/railgun-settlement/dormant.test.ts:80-136` checks
  that `apps/web/package.json` declares no `@ghostpay/settlement-*` or `@railgun-community/*` package and that the
  app does not reach them (W6S-07 FIXED for that part in `10ae1934`; `rep:r1b-f.md`). The `localBuildProfile` entry
  stays open (`rep:r1b-f.md` BLOCKERS).
- Nothing reaches the bundle today (W6 W6S-07 evidence). `settlement-railgun` depends on `external-pools-railgun`
  (`packages/settlement-railgun/package.json:25`), which the regex covers; `settlement-provider` alone would pass.
- Draft PR #929 and open PR #906 touch that file, so it was not edited here (CF).

| Option | Consequence |
|---|---|
| A. The owner of #929 adds `settlement-[^/]+` or a stopped-product entry, with a test | Clean ownership; timing depends on #929 |
| B. Add it in #1013 | Merge-conflict risk with #929/#906 |
| C. Accept the gap until any app import, with the own-folder test as the only guard (**current**) | Defense-in-depth gap in the build guard only |

Blocks: nothing today; required before any app wiring (activation); recommended before merge.

## OD-22 Harness npm audit and Dependabot policy

Question: How are advisories in the harness lockfile handled once it is on main?

Facts:
- `npm audit`: 95 vulnerable packages, 3 critical, 42 high, 29 moderate, 21 low (`ev:npm-audit.json`
  `metadata.vulnerabilities`; 95 `packages` entries). These are package counts; `NOTICE.md:72` calls them
  "advisories". 33 of the 95 entries suggest downgrading the wallet to 10.0.5, a semver-major change
  (`packages.*.fixAvailable`). The audit file is unchanged since `96f099b3` (`git diff --stat 96f099b3 6867d3e1 --
  tools/railgun-qualification/evidence/npm-audit.json` is empty).
- CI audits only the root workspace: on `6867d3e1` the `ts-check` step `npm audit --omit=dev --audit-level=high`
  printed "found 0 vulnerabilities" (`EVIDENCE.md` section 8.3).
- The harness is not a workspace; CI does not audit it; Pages ships only `apps/web/dist` (W6 W6S-08).
- Dependabot watches npm at `/` only (`.github/dependabot.yml:15-16`). W6S-08 install part FIXED as documentation in
  `0d2ce3a2`: the harness README now uses `npm ci --ignore-scripts --no-audit --no-fund`
  (`tools/railgun-qualification/README.md:43`; NOTICE.md:54).
- Exposure is availability and proxy-credential handling; artifact integrity is unaffected (W6 W6S-08).

| Option | Consequence |
|---|---|
| A. No Dependabot for the harness; manual triage at each re-qualification; written policy | Cheapest; alerts may still appear depending on repo settings [UNVERIFIED] |
| B. Dependabot entry for `/tools/railgun-qualification` with ignores for the pinned RAILGUN packages | PR noise; updates can invalidate the pinned evidence |
| C. Overrides for specific packages (e.g. axios) and re-run E2E | Departs from the authentic upstream tree |

Current: exact lockfile install documented; no audit policy.

Blocks: merge.

## OD-23 Merge authorization for PR #1013

Question: May PR #1013 be merged, and in what form?

Facts:
- Draft, open, not merged, head `6867d3e1` (`gh api repos/{owner}/{repo}/pulls/1013`, read-only, at
  2026-12-16T11:51:11Z and 11:55:58Z; CF recorded the earlier head `0bec6764`). No merge authorization (CF).
- CI check runs (`EVIDENCE.md` section 3.6): `45470b92`, `0bec6764` and `01d001b3` each 49 runs, 45 success, 3
  skipped, 1 neutral, 0 failure (pre-R1 code). `6867d3e1` (R1 code, run on merge ref `bc9244a`): 49 runs, 45 success,
  3 skipped, 1 neutral, 0 failure, last completed at 11:35:59Z. On every one of these heads the skipped checks
  include "Release gates (typecheck, lint, unit, mocked lean browser suite)"; a skip is not a pass.
- R1 is merged locally (`48938cc4`, then `6867d3e1`). Appendix A gives each W6 finding's status (FIXED,
  ACCEPTED-RESIDUAL, OWNER DECISION, or a mix); every ACCEPTED-RESIDUAL and OWNER DECISION waits for the owner, and
  W6S-09 is kept as a blocker (`rep:r1b-d.md`).
- Worker test runs, each on its worker commit: settlement-provider 164/164 and settlement-railgun 311/311
  (`REQUIRE_SNARKJS=1`) in the integration worktree with `92b54bb8` and `9aeaccc9` (`rep:r1b-integ.md`);
  settlement-railgun 354/354 and the web folder 36/36 at `10ae1934` (`rep:r1b-f.md`); harness port E2E 73/73 checks,
  recovery E2E 60/60, local E2E 55/55 at `0d2ce3a2` (`ev:port-e2e.json`, `ev:recovery-e2e.json`, `ev:local-e2e.json`
  `summary`; `rep:r1b-d.md`). The full `apps/web` suite was not run by an R1 worker (`rep:r1b-f.md`). Details:
  `PRIVACY.md` section 11.
- Runs after the R1 merge: local M1 runs attributed to `48938cc4` (settlement-provider 164/164, settlement-railgun
  354/354, apps/web dormant UI and invariants 121/121; `EVIDENCE.md` section 3.1). CI on `6867d3e1`: settlement-provider
  164/164 (`ts-test (rest-1)`), settlement-railgun 354/354 with the real-snarkjs test passing (`ts-test (rest-2)`), and
  the apps/web unit suite, 5,064 tests passed and 1 skipped, including the RAILGUN folder's 36 tests
  (`ts-test (web)`) (`EVIDENCE.md` section 3.6). The harness (port, recovery and local E2E) was not re-run on
  `48938cc4` or `6867d3e1`.
- A further independent review of the R1 code is not reflected in this file.
- MISSION §14: merge only when authorized and independently qualified.

| Option | Consequence |
|---|---|
| A. Keep draft until OD-01, OD-09, OD-22, owner ratification of the R1 decisions (Appendix C), a recorded run on the merged head and the re-review are done (**current**). The CI run on `6867d3e1` covers the two packages and the apps/web unit suite; it does not cover the harness, and "Release gates" was skipped | No main-branch impact |
| B. Merge the dormant, disabled-by-default code after those | Code on main; still no activation |
| C. Merge only `settlement-provider` (OD-01 C) | Split PR needed |
| D. Close and archive, keep evidence (OD-02 C) | Work preserved on the branch |

R1 decisions to ratify here (no other decision covers them; Appendix C): R1-W6-CRYPTO-02, R1-W6-13, R1-RG-REC-05,
R1-W6-08, R1-W3, R1-INT-JOURNAL, R1-INT-TESTKIT, R1-RG-INFO-01, harness P4, P7, P8, P9.

Blocks: merge.

---

## Appendix A: W6 findings and where they stand

Severity is the verifier's (`w6-result.json` `verdicts[].severity`): 4 medium, 20 low, 19 info. R1 work packages:
A settlement-provider, B settlement-railgun, C recovery, D harness, E docs, F UI; integration commits `92b54bb8`
(settlement-provider) and `9aeaccc9` (settlement-railgun). Status sources: `rep:r1-a.md`, `rep:r1-b.md`, `rep:r1-c.md`,
`rep:r1b-integ.md`, `rep:r1b-f.md`, `rep:r1b-d.md`, each checked against the cited code at `6867d3e1`. Tests named
after the finding are in `sp:remediation-r1.test.ts`, `sp:integration-r1.test.ts`, `rg:remediation-r1.test.ts`,
`rg:integration-r1.test.ts`, `rg:recovery/remediation-r1.test.ts`, `rg:ui-model-r1.test.ts`,
`apps/web/src/features/future/railgun-settlement/railgunSettlementR1.test.tsx` and
`tools/railgun-qualification/test/*.mjs` (found by `grep -l <id>` at `6867d3e1`).

| W6 id | Severity | Decision | R1 package | Status at `6867d3e1` |
|---|---|---|---|---|
| W6-CRYPTO-01 | low | OD-15 | B, F | FIXED `55d08397`, `10ae1934` (memo empty, annotationData 62 bytes, `rg:calldata.ts:137-138`; included-not-delivered wording) + ACCEPTED-RESIDUAL R1-W6-CRYPTO-01 (no payee acknowledgement) |
| W6-CRYPTO-02 | low | engineering (wallet pin) | B | FIXED `55d08397` (`expectedWallet`, `rg:provider.ts:97-101`, `:338-344`; `ENGINE_MISMATCH`); default R1-W6-CRYPTO-02 |
| W6-CRYPTO-03 | info | engineering (verifier known-answer test) | B | FIXED `55d08397` (`rg:provider.ts:346`) + ACCEPTED-RESIDUAL R1-W6-CRYPTO-03 |
| W6-CRYPTO-04 | low | OD-16 | B, F | FIXED `55d08397`, `10ae1934` (fee as of block, governance caveat, `fee-discrepancy`) + ACCEPTED-RESIDUAL R1-W6-CRYPTO-04 |
| W6-CRYPTO-05 | low | OD-09 | B, E | ACCEPTED-RESIDUAL R1-W6-CRYPTO-05 / W6S-03 (coordinator documents not changed) |
| W6-CRYPTO-06 | info | OD-19 | B | package: ACCEPTED-RESIDUAL R1-W6S-06 (port-attested digests); harness port: FIXED `0d2ce3a2` (P2) |
| W6-CRYPTO-07 | info | engineering (E2E labels) | D | FIXED `0d2ce3a2` (local E2E a1 expects "Snark: Invalid negation", d2 relabelled; `ev:local-e2e.json` 55/55, label `r1-fix-d`) |
| W6-CRYPTO-08 | info | engineering (proof-point checks) | B | FIXED `55d08397` (documentation plus pinning test) |
| W6-CRYPTO-09 | info | engineering (real-snarkjs test skips in CI) | B, D | FIXED `55d08397`, `84e02a62` (test runs by default; `REQUIRE_SNARKJS=1` fails instead of skipping), `0d2ce3a2` (harness verifier passes the known-answer test) |
| W6-03 | medium | engineering (receipt-to-intent binding) | B, C | FIXED `55d08397`, `cdf1ddb9`, `9aeaccc9` (`rg:provider.ts:859-864`) + ACCEPTED-RESIDUAL R1-W6-03 (restore does not bind the sender) |
| W6-04 | medium | OD-14 | A, B | FIXED `83af3d8a`, `55d08397`, `cdf1ddb9`, `92b54bb8`/`9aeaccc9`, `10ae1934` + ACCEPTED-RESIDUAL R1-W6-04, R1-W6-04-DEPOSIT, R1-W6-04-RETRY, R1-INT-W6-04 |
| W6-08 | low | engineering (quote binding) | B | FIXED `83af3d8a`, `55d08397` (`QUOTE_CHANGED`, `rg:provider.ts:622-628`) |
| W6-06 | low | engineering (EIP-55 checksum) | B | FIXED `55d08397` (`RECIPIENT_INVALID`) |
| W6-09 | low | engineering (spend gate in authorize) | A | FIXED `83af3d8a` (opt-in content key), used by the adapter `55d08397` + ACCEPTED-RESIDUAL R1-W6-09 |
| W6-01 | low | OD-14 | B | FIXED `55d08397` (re-check before `submitted`, `rg:provider.ts:630-637`); upstream no-deadline design stays (R1-W6-04) |
| W6-10 | low | OD-18 | B, C | FIXED `55d08397`, `cdf1ddb9`, `9aeaccc9` (one depth per deployment); defaults R1-W6-10, R1-floor |
| W6-05 | info | OD-07 | B | FIXED `55d08397` (factory re-validates, `rg:provider.ts:320`) |
| W6-02 | info | OD-17 | B | FIXED for `authorize` `55d08397` + OWNER DECISION R1-W6-02 (read-only probes before consent) |
| W6-07 | info | OD-13 | A | FIXED (bound API) `83af3d8a`, digest `55d08397` + OWNER DECISION R1-W6-07 (digest content) |
| W6-12 | info | engineering (validator re-reads) | B | FIXED `55d08397` |
| W6-13 | info | engineering (journal invariants) | A | FIXED `83af3d8a`, UI `10ae1934` |
| RG-REC-01 | low | OD-18 | C | FIXED `cdf1ddb9` (+ journal view `92b54bb8`/`9aeaccc9`) + ACCEPTED-RESIDUAL R1-RG-REC-01 |
| RG-REC-02 | medium | engineering (spend gate in authorize) | B | FIXED `55d08397`, `9aeaccc9` (R1-RG-REC-02, R1-INT-WIRING) |
| RG-PRIV-01 | medium | OD-07, OD-17 | B, F | FIXED `55d08397` (`rg:disclosures.ts:47`, `:53`), `10ae1934` |
| RG-PRIV-02 | low | OD-12 | B, E | ACCEPTED-RESIDUAL R1-RG-PRIV-02 / R1-INT-RG-PRIV-02 (disclosed, `atRest`); harness memdown FIXED `0d2ce3a2`; RESEARCH.md part fixed in `96f099b3` |
| RG-REC-03 | info | engineering (identity checks) | C | FIXED `cdf1ddb9`, wired `9aeaccc9`; default R1-RG-REC-03 (no maximum age) |
| RG-REC-04 | low | OD-18 | C | FIXED `cdf1ddb9` (`scannedFromBlock`) |
| RG-REC-05 | low | engineering (recommended-state transitions) | A, C | FIXED `83af3d8a`, `cdf1ddb9` |
| RG-REC-06 | low | OD-18 | B, C | FIXED `55d08397` (Shield log by `npk`), `cdf1ddb9` (unreconcilable intent stays unresolved) |
| RG-PRIV-03 | info | OD-12 | C | ACCEPTED-RESIDUAL R1-RG-PRIV-03 |
| RG-DOC-01 | low | fixed in `RESEARCH.md` | E | FIXED `96f099b3`; open-question line struck in `01d001b3` (`RESEARCH.md:230`) |
| RG-PRIV-04 | info | engineering (block numbers in errors) | C | FIXED `cdf1ddb9` (fixed-text messages) |
| RG-INFO-01 | info | engineering (seal context, encoder cap) | B, C | FIXED `55d08397` (seal context, `rg:provider.ts:41-48`), `cdf1ddb9` (encoder size cap) |
| W6S-01 | low | OD-06 | D | FIXED `0d2ce3a2` (provenance check), `6867d3e1` (text); remaining text gap `rg:provider.ts:357` |
| W6S-02 | low | evidence correction (Appendix B) | D | FIXED `0d2ce3a2` (`sev` `verifierParity.summary.artifactHashChecksRun` = 6, passed `true`) |
| W6S-03 | low | OD-09 | B, E | ACCEPTED-RESIDUAL (with R1-W6-CRYPTO-05) |
| W6S-04 | info | OD-19 | D | FIXED as documentation `0d2ce3a2` (`NOTICE.md:57-66`); full-E2E loading of three prebuilds [UNVERIFIED] |
| W6S-05 | low | engineering (hard-coded harness path) | B, D | FIXED `55d08397` (package), `0d2ce3a2` (harness) |
| W6S-06 | low | OD-19 | B | package: ACCEPTED-RESIDUAL R1-W6S-06; harness port: FIXED `0d2ce3a2` |
| W6S-07 | info | OD-21 | E, F | FIXED for the own-folder guard `10ae1934`; `localBuildProfile` entry open (OD-21) |
| W6S-08 | info | OD-22 | D, E | FIXED as documentation `0d2ce3a2` (`npm ci`); audit policy open (OD-22) |
| W6S-09 | info | OD-03 | D, E | ACCEPTED-RESIDUAL, kept as a BLOCKER for the owner (`rep:r1b-d.md`) |
| W6S-10 | info | OD-13 | A | FIXED (bound API) `83af3d8a`, UI `10ae1934` + ACCEPTED-RESIDUAL R1-W6S-10 (legacy unbound API) + OWNER DECISION (scheme, key) |

Other findings this file mentions:

| Finding | Status at `6867d3e1` |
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
2. Provenance text: corrected in `6867d3e1` (`rg:deployment.ts:133-140`, `rg-readme:312-315`, `BN254.md:4`, `:42`). One
   gap remains: the provider descriptor's provenance list names only `Railgun-Privacy/contract @36bcf5ed` as the
   contract source (`rg:provider.ts:357`), although the deployment lines in the same list name `@4beb117f` (OD-06).
3. `sev` `verifierParity.summary.artifactHashChecksPassed`: fixed. The file was regenerated by the script in
   `0d2ce3a2`; `artifactHashChecksRun` = 6 and passed is `true` (W6 W6S-02; `rep:r1b-d.md`).
4. `RESEARCH.md:135` marks the literal "about 100 bits" [UNVERIFIED]; `BN254.md:27` later cites draft lines 70 and 943.
5. JavaScript-fallback statement in NOTICE.md: fixed in `0d2ce3a2` (`NOTICE.md:57-66`, W6S-04).
6. `feeAsOfBlock` is the block number read after the fee reads, not a block the reads were pinned to
   (`rg:deployment.ts:205-209`; OD-16).
7. The structured RPC disclosure does not name the pre-submission reads R1 added (`rg:disclosures.ts:51`;
   `rg:provider.ts:640-646`; OD-17).
8. `ev:port-e2e.json` keeps the earlier 57-check runs in `runs[]` next to the latest 73-check run; the `summary` is the
   latest run (label `node-test-2026-12-16T11:04:30.706Z`). The harness runner counts 75 node tests (74 pass, 1 todo),
   a different unit from the 73 evidence checks (`rep:r1b-d.md`).
9. The worker F decisions R1-F-* are recorded only in a source comment (`rg:ui-model.ts:10-23`, "to be copied into
   DEVIATIONS.md by the owner of that file"), not in any DEVIATIONS.md.
10. `rec-readme:296-298` (R1-W6-03) predates R1-INT-W6-04 and says a reverted, unspent spend stays unresolved "until an
    owner-approved abandon rule exists"; `rg-readme:168-174` and `rg-dev:57` now describe that abandon rule. Read them
    together (OD-14).
11. `NOTICE.md:72` says `npm audit` "reports 95 advisories". The 95 is the number of vulnerable packages
    (`ev:npm-audit.json` `metadata.vulnerabilities.total`, 95 `packages` entries); the file lists 85 advisory entries
    (OD-22).
12. `NOTICE.md:36-37` heads "No licence file shipped: 142 packages are flagged". In `ev:licences.json` 110 packages
    ship no licence file; the other 32 flagged packages ship one and are LGPL-3.0 (21) or GPL-3.0 (11)
    (`EVIDENCE.md` section 8.1).

## Appendix C: R1 decision ids and where the owner decides them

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
| R1-W6-08 | `sp-dev:40` | none (adapter duty, done: `rg:provider.ts:622-628`) | OD-23 |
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
| R1-W6-CRYPTO-05 / W6S-03 | `rg-dev:45` | ACCEPTED-RESIDUAL (coordinator) | OD-09 |
| R1-INT-WIRING | `rg-dev:55` | none (no check relaxed) | OD-18 |
| R1-INT-BINDINGS | `rg-dev:56` | none | OD-18 |
| R1-INT-RETRY-TREE | `rg-dev:59` | default (stricter retry rule) | OD-14 |
| R1-INT-TESTKIT | `rg-dev:60` | none (test-only) | OD-23 |
| R1-RG-REC-01 (residual) | `rec-readme:288-290` | ACCEPTED-RESIDUAL | OD-18 |
| R1-RG-REC-01 (gate F1b) | `rec-readme:291-292` | ACCEPTED-RESIDUAL | OD-18 |
| R1-RG-REC-03 | `rec-readme:293` | default | OD-18 |
| R1-RG-PRIV-03 | `rec-readme:294-295` | ACCEPTED-RESIDUAL | OD-12 |
| R1-W6-03 | `rec-readme:296-298` | default | OD-18 (abandon: OD-14) |
| R1-W6-03 (residual) | `rec-readme:299-302` | ACCEPTED-RESIDUAL | OD-18 |
| R1-W6-04 (restore) | `rec-readme:303-304` | default | OD-14 |
| R1-RG-INFO-01 | `rec-readme:305` | none (seal context moved to the provider, FIXED) | OD-23 |
| R1-F-OBSERVER | `rg:ui-model.ts:12-13` | default | OD-12 |
| R1-F-DEVICE-ACK | `rg:ui-model.ts:14-15` | default | OD-12 |
| R1-F-CONSENT | `rg:ui-model.ts:16-17` | default | OD-17 |
| R1-F-AUTH | `rg:ui-model.ts:18` | default | OD-13 |
| R1-F-RUNTIME | `rg:ui-model.ts:19-20` | default | OD-10, OD-20 |
| R1-F-WATCHED | `rg:ui-model.ts:21` | default | OD-14 |
| R1-F-FEE-BLOCK | `rg:ui-model.ts:22` | default | OD-16 |
| R1-F-ERRORS | `rg:ui-model.ts:23` | default | OD-12 |
| Harness P1 (memdown only) | `h-dev:39` | default | OD-12 |
| Harness P2 (hash loaded artifact bytes) | `h-dev:40` | default | OD-19 |
| Harness P3 (abort cannot cancel the SDK call) | `h-dev:41` | ACCEPTED-RESIDUAL | OD-10 |
| Harness P4 (gas estimate reused within 5 minutes) | `h-dev:42` | none | OD-23 |
| Harness P5 (`poiLists` refuses on Hardhat) | `h-dev:43` | default | OD-07 |
| Harness P6 (test sealer is not encryption) | `h-dev:44` | default | OD-12 |
| Harness P7 to P9 (runner and expectation changes) | `h-dev:45-47` | none | OD-23 |

Recovery limitations that are owner decisions without an R1 id: `journalCoverage: 'lost'` always blocks spend
(`rec-readme:274-275`, OD-18); an `unresolved` or `journal-missing` intent blocks spend with no time limit
(`rec-readme:276-278`, OD-14 and OD-18); the inventory is not in the shipped backup format (`rec-readme:97-99`, OD-18).
Decisions from the harness report without an R1 id: `--poi-probe` egress (OD-07) and a production sealer (OD-12)
(`rep:r1b-d.md` OWNER DECISIONS 3 and 4).
