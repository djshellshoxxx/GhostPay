# GP-RAILGUN-01 owner decisions

Status: decision register for the owner. Nothing in this file approves, activates or merges anything. RAILGUN stays
dormant, disabled by default and synthetic/testnet only until the owner decides the items below.
Date: 2026-12-16.

## Baseline and how to read this

- Code described here is the integration head `96f099b3` on `nodata/quirky-franklin-vz6apa` in `/home/user/ghostpay`.
  Draft PR #1013 on GitHub is at `0bec6764`; the only difference is a `RESEARCH.md` fix (`git diff --stat 0bec6764 96f099b3`).
- A remediation round (R1) is changing `packages/settlement-provider`, `packages/settlement-railgun` and its
  `src/recovery` in other worktrees right now. R1 results are not in `96f099b3`. Where this file says "R1 plans", that
  is the remediation brief's intended default, not implemented code. Every W6 finding is open at `96f099b3` unless
  Appendix A says otherwise.
- Each decision lists: the question, the options, the conservative default that is implemented now (marked
  **current**), the consequence of each option, evidence, and what it blocks (activation, Sepolia testing, merge,
  or nothing).

Source shorthand:

| Key | Source |
|---|---|
| repo `path:line` | file at `96f099b3` |
| `REV3 Dn` | GP-CS-001 rev3, `git show 0799da94:docs/ai/GP-CS-001-OWNER-DECISIONS-REV3.md` (D1 line 7, D2 8, D4 10, D5 11, D6 12, D7 13, D8 14, closing line 19) |
| `SCOPE-1215:n` | owner scope note 2026-12-15, open PR #1008 head `ce366af8`, `docs/ai/OWNER_SCOPE_20261215_PPV2_HOLD.md` line n (read with `gh api`) |
| `MISSION §n` | owner mission 2026-12-16, `/tmp/claude-0/s/075276588083/scratchpad/mission-original.md` (session scratch) |
| `W6 <id>` | W6 independent review finding and verifier verdict, `/tmp/claude-0/s/075276588083/scratchpad/w6/w6-result.json` (session scratch). Verifier severity is used. |
| `W1`, `W1a`, `W1b`, `W1c`, `W2`, `W3`, `W4`, `W5`, `CF` | worker reports in `/tmp/claude-0/s/075276588083/scratchpad/reports/`: phase1-1 (W1 research), phase1-3 (W1a SDK), phase1-4 (W1b Sepolia/BN254), phase2b-1 (W1c port E2E), phase1-2 (W2), phase2a-2 (W3), phase2a-1 (W4), phase2a-3 (W5), coordinator-facts (CF). Session scratch. |
| `R1` | remediation brief `/tmp/claude-0/s/075276588083/scratchpad/REMEDIATION.md` (session scratch; planned, not implemented) |
| `<file> key` | harness evidence under `tools/railgun-qualification/`, with the JSON key |

Scratch files can be cleared; repo citations are the durable ones.

## Summary

| ID | Decision | Blocks | Current default |
|---|---|---|---|
| OD-01 | Scope conflict: 2026-12-16 mission vs #1008 "RAILGUN is deferred" | merge, Sepolia testing, activation | dormant, unmerged draft |
| OD-02 | GP-CS-001 D1 BN254: accept, wait or reject; D1 wording | activation | wait (activation blocked) |
| OD-03 | D7 licences (GPL-3.0 prover and engine circomlibjs, LGPL web3, UNLICENSED contracts, unlicensed circuits) | activation | SDK isolated in harness |
| OD-04 | Audit and trusted-setup evidence required | activation | no audit claim |
| OD-05 | D5 GhostPay service fee in RAILGUN flows | activation | disclosed as exact 0, not applied |
| OD-06 | Sepolia deployment approval, contract provenance, permission to send testnet transactions | Sepolia testing, activation | candidate pinned, read-only |
| OD-07 | POI node choice and POI trust residual | Sepolia testing, activation | no node; engine-asserted status |
| OD-08 | Approved test asset (Sepolia USDC candidate; synthetic 18-decimal token locally) | Sepolia testing, activation | none approved |
| OD-09 | ADR-0004 exception for poseidon-lite 0.3.0 and @scure/base 1.2.6; THIRD_PARTY.md drift (#1011) | merge | deps present, disclosed |
| OD-10 | Production CSP: `'wasm-unsafe-eval'` and `worker-src blob:` | activation | CSP unchanged (SDK cannot run) |
| OD-11 | ADR: witness and circuit inputs posted to Web Workers | activation | no in-product prover |
| OD-12 | Engine plaintext-at-rest storage and local data protection | activation | no product storage adapter |
| OD-13 | Approval-record authentication key and scheme | Sepolia testing, activation | plain unauthenticated record; none issued |
| OD-14 | Abandon path; unbroadcast signed tx has no deadline | activation | no exit from `submitted` |
| OD-15 | Delivery semantics: `confirmed` means included, not delivered | activation | chain-evidence meaning |
| OD-16 | Upstream fee governance window | activation | pre-sign fee pin, fee shown as exact |
| OD-17 | External services and submission modes | Sepolia testing, activation | self-submission only |
| OD-18 | Recovery policy and finality depth | activation | inventory outside backups; spend blocked after loss |
| OD-19 | Upstream SDK provenance and supply-chain posture for a shipped client | activation | SDK only in harness |
| OD-20 | Browser support matrix and Tor Browser posture | activation | Chromium headless only tested |
| OD-21 | Lean-build guard edit owned by PRs #929/#906 | nothing now; activation | not edited here |
| OD-22 | Harness npm audit and Dependabot policy | merge | no policy |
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

Current: all RAILGUN work is disabled by default (`packages/settlement-provider/src/activation.ts:31`), the app does
not import it (`git grep` for `settlement-`/`railgun` in `apps/web/src` outside `src/features/future/railgun-settlement`
returns nothing), and PR #1013 is a draft (CF).

| Option | Consequence |
|---|---|
| A. Ratify the mission: RAILGUN continues as a dormant alternative next to Privacy Pools v2 | #1008 needs a carve-out; OD-02 to OD-23 proceed |
| B. #1008 governs: stop at this checkpoint, keep branch and evidence (SCOPE-1215:9) | #1013 stays unmerged; the other decisions are parked |
| C. Split: merge only the protocol-neutral `@ghostpay/settlement-provider` (no runtime dependencies, `packages/settlement-provider/package.json`) as protocol-independent work; park `settlement-railgun`, harness and UI | needs a separate PR; RAILGUN code stays on the branch |

Blocks: merge, Sepolia testing, activation.

## OD-02 GP-CS-001 D1 BN254

Question: Accept the BN254 security level, wait for upstream, or reject RAILGUN? If accept, how is D1 reworded?

Facts:
- The whole stack is Groth16 over BN254: on-chain verifier precompiles, all 54 transaction verification keys and both
  PPOI keys (`docs/qualification/gp-railgun-01/BN254.md:17-23`; `sepolia/evidence/sepolia-verification.json`
  `verifierParity.summary.curvesInVkeys` = `["bn128"]`).
- The CFRG draft at commit `8187083d` estimates BN254 at "approximately 100 bits" (BN254.md:27, draft lines 70 and 943).
  `RESEARCH.md:135` still marks that literal figure [UNVERIFIED]; BN254.md located it later.
- How the 100-bit target-group estimate maps to forgery or privacy-break cost is [UNVERIFIED] (BN254.md:30).
- No upstream curve migration found; V3 changes contract layout, not the curve (BN254.md:34-42).
- GhostPay cannot close the gate locally without new contracts, circuits or custom cryptography (BN254.md:44-46).

Current: option B in effect. Activation is blocked; the Sepolia candidate pins the official BN254 artifacts
(`packages/settlement-railgun/src/deployment.ts:107`).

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
  `evidence/licences.json` `byLicence["GPL-3.0"]` = 15).
- Engine 9.9.1 requires `@railgun-community/circomlibjs` 0.0.8 (GPL-3.0, no licence file) for key derivation and
  hashing, so any client that runs the engine conveys GPL code (W6 W6S-09; NOTICE.md:26-28).
- web3 1.10.4 and 20 sub-packages are LGPL-3.0, pulled in through that circomlibjs (NOTICE.md:32-33;
  `evidence/licences.json` `byLicence["LGPL-3.0"]` = 21).
- The harness also depends directly on `circomlibjs` 0.1.7 (GPL-3.0) for local Poseidon bytecode
  (`evidence/licences.json` `direct`).
- Upstream contracts: `UNLICENSED`, no LICENSE file (NOTICE.md:41-45; `RESEARCH.md:68`). Circuits: "No License is
  provided for any party under any circumstances" (`RESEARCH.md:69-70`). Artifact licence not found [UNVERIFIED]
  (NOTICE.md:46-48).
- A measured browser bundle contains snarkjs, ffjavascript and the circomlibjs fork (W5 finding 6;
  `browser/evidence/browser-perf.json` `build.sdkBundleTotal.brotliBytes` = 2,910,142).
- GhostPay packages are `private` and `UNLICENSED` (`packages/settlement-railgun/package.json:4-5`).
- Today nothing GPL is committed or bundled (W6 W6S-09).
- REV3 D7: "Prefer commercially permissive dependencies; verify exact licences and audit scope."
  `docs/qualification/gp-cs-01/PROTOCOL.md:25` asks for counsel and owner review before adoption.

Current: SDK only in the isolated harness `tools/railgun-qualification/` (own lockfile, not a workspace, never
shipped; W6 W6S-08); packages import no GPL module (W6 W6S-09).

| Option | Consequence |
|---|---|
| A. Keep harness-only isolation (**current**) | RAILGUN can never run in the shipped app |
| B. Ship the SDK as a separately licensed, user-loaded component after counsel review (W6 W6S-09 remediation) | Legal review needed; GPL obligations apply to that component (not legal advice); separate loading and integrity path; interacts with OD-10 and OD-19 |
| C. Release GhostPay, or the relevant part, under a GPL-compatible licence | Licensing change beyond RAILGUN |
| D. Reject (with OD-02 C) | No licence exposure |

Sub-decisions: (i) local anvil deployment of unmodified UNLICENSED contracts for tests is "outside any grant"
(`RESEARCH.md:204`): accept for tests, or stop; (ii) circuit artifacts: runtime fetch from upstream IPFS versus any
GhostPay redistribution, which has no licence grant (`RESEARCH.md:203`).

Blocks: activation.

## OD-04 Audit and trusted-setup evidence

Question: What audit and setup evidence must exist before activation?

Facts:
- No audit report, advisory list or bounty page could be retrieved (`RESEARCH.md:184-194`).
- The trusted-setup transcript link exists; participants and independent verification are [UNVERIFIED]
  (`RESEARCH.md:116`). Setup is a separate gate from BN254 (BN254.md:32).
- The Sepolia implementation matches upstream commits `4beb117f`/`665a08e` (OD-06), so an audit must cover that code.
- W6 was an internal review. MISSION §6 says not to approve the integration only because upstream is audited.
- REV3 D8: "Preserve all security, testing, professional audit and activation gates."

Current: no "audited" claim; provider assumptions say "no independent audit is implied"
(`packages/settlement-railgun/src/provider.ts:127`).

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
- The adapter discloses the `ghostpay-service` component as an exact 0, "not applied (D5 open)"
  (`packages/settlement-railgun/src/provider.ts:113`, `:302`, `:321`; `packages/settlement-railgun/README.md:128`).
  Every disclosure must carry that component (`packages/settlement-provider/src/fees.ts:11`).
- A fee recipient may enter only through the deployment manifest (`docs/adr/ADR-LOG.md:25-26`, ADR-0007).
- RAILGUN's own fees: 25 bps shield and unshield on Sepolia (`sepolia/evidence/sepolia-verification.json`
  `deployment.proxy.viaProxy.shieldFee`), none on private transfers (`packages/settlement-railgun/DEVIATIONS.md` W3-D8).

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
- Candidate pins (proxy, implementation, both code hashes, fee caps 25 bps, POI from block 5944700), status
  `testnet-candidate`, unusable without an approval record (`packages/settlement-railgun/src/deployment.ts:91-116`).
- The Sepolia implementation matches upstream `4beb117f` (2024-04-15) and `665a08e` (2025-06-05) "MATCH MODULO
  LINKS+METADATA"; it does not match the harness pin `36bcf5ed` (`evidence/provenance-sepolia.json` `verdict`,
  `matchingCommit`, `builds`). W6 W6S-01 confirms and adds: every selector and event the adapter uses is the same in
  both builds; only the `Action` event differs, and the adapter does not use it.
- All local E2E evidence used `36bcf5ed` (`browser/evidence/browser-perf.json` `upstream.commit`; W1a).
- Stale text at `96f099b3`: `deployment.ts:94-96`, `provider.ts:213`, `packages/settlement-railgun/README.md:204-206`
  and `BN254.md:42` still describe only the `36bcf5ed` mismatch (W6 W6S-01, open; R1 round 2 pending).
- Governance: proxy admin is a contract `0x3d1171cc…f1ae`; `owner()` is `0x90E1A007…C62d`
  (`sepolia-verification.json` `deployment.proxy.admin`, `deployment.proxy.viaProxy.owner`). See OD-16.
- 54/54 on-chain verification keys equal the official artifacts (`verifierParity.summary`). Activity: 29 Shield,
  22 Transact, 18 Unshield events in the 50,000 blocks to 12347890 (`liveness.counts`).
- No Sepolia transaction was ever sent (W1b; `packages/settlement-railgun/README.md:204-206`). REV3 closing line and
  SCOPE-1215:5 authorize no live testnet deployment or activation; the coordinator brief allows read-only Sepolia calls.
- Base Sepolia (84532) is on the settlement-provider allowlist (`packages/settlement-provider/src/network.ts:8`) but
  has no RAILGUN entry in shared-models 8.2.3 (`RESEARCH.md:78-88`; `packages/settlement-railgun/src/recovery/README.md:187-189`).

Current: candidate pinned, not approved, read-only access only.

| Option | Consequence |
|---|---|
| A. Approve the candidate as pinned and accept the W6S-01 equivalence argument | Fastest; code paths that differ (token blocklist, Shield emit) are not exercised by E2E |
| B. Re-run harness E2E and fixture capture against `4beb117f`/`665a08e` first (W6 W6S-01 remediation) | More work; evidence then matches deployed code |
| C. No Sepolia; local 31337 only (**current**) | No real POI or network data; OD-07 and OD-08 wait |

Also decide: permission to send Sepolia transactions with synthetic keys and testnet funds (funding source not
evaluated [UNVERIFIED]); keep Base Sepolia excluded.

Blocks: Sepolia testing, activation.

## OD-07 POI node choice and POI trust residual

Question: Which Private POI node is used, and is "POI status as asserted by the local wallet engine" acceptable?

Facts:
- The SDK has no default POI node (`sepolia-verification.json` `poi.poiNodeUrlDefaultsInSdk`). Docs name
  `https://ppoi.fdi.network` as a community aggregator example (answered HTTP 200 on 2026-12-16, `RESEARCH.md:145`) and
  `https://ppoi-agg.horsewithsixlegs.xyz` as a test aggregator "not for production"; its probe failed at the proxy,
  so liveness is [UNVERIFIED] (`poi.documentedPublicAggregator`).
- POI is required on Sepolia from block 5944700 (`deployment.ts:108-109`; `RESEARCH.md:148`). The required list is
  "Chainalysis OFAC Sanctions API" (`RESEARCH.md:143`).
- The node sees IP, timing and the wallet's blinded commitments; an operator correlating by IP and timing can link
  sender to recipient and deposit to withdrawal (W6 RG-PRIV-01, medium). Current text says only IP and timing
  (`provider.ts:108`, `:123`), which understates this (open; R1 pending).
- Residual: the adapter takes POI status from the engine's balance buckets (`provider.ts:340-350`; DEVIATIONS.md
  W3-D11). A lying port is accepted (`evidence/port-e2e.json` `defects[0].id` = `f.v.poiLieNotDetectable`;
  `f.cases["v.poiLie"].refused` = false). The contract does not enforce POI (W1c). An honest engine filters to
  Spendable when POI is required (W6 W6-05 verdict).
- The factory does not re-run `validateDeployment` (`provider.ts:192-194`; W1c D1b; W6 W6-05), although
  `validateDeployment` requires `poiRequired: true` on public testnets (`deployment.ts:71`). Open; R1 pending.
- REV3 D4 permits external providers "with independent verification". The R1 brief states the adapter cannot verify
  POI independently without trusting the wallet engine, because blinded commitments derive from engine-held note data
  (R1, POI item). No independent POI check exists in the code at `96f099b3` (W3-D11 above).
- Eligibility freshness window defaults to 300 s (`provider.ts:201`).

Current: no node configured; on Sepolia eligibility is `unavailable` unless the port reports a reachable node
(`provider.ts:339`).

| Option (node) | Consequence |
|---|---|
| A. No default; user supplies a node (**current**) | Sepolia spends unusable until the user knows a node |
| B. GhostPay pins a disclosed default list | GhostPay steers every user's blinded commitments and IP to a named third party; availability depends on it |
| C. User runs an own node | Impractical for most users (inference) |

| Option (residual) | Consequence |
|---|---|
| A. Accept and disclose "asserted by the local wallet engine"; pin POI list keys (R1 plan) | Conflicts with the "independent verification" wording of REV3 D4 unless D4 is read to allow it |
| B. Require independent POI evidence | No method found within mission limits; blocks activation indefinitely |

Also decide the freshness window (300 s default).

Blocks: Sepolia testing (spends), activation.

## OD-08 Approved test asset

Question: Which asset may RAILGUN use on Sepolia, and is the local synthetic token acceptable?

Facts:
- REV3 D2: one approved stablecoin on Ethereum testnet; exact token unapproved.
- No RAILGUN-documented Sepolia stablecoin (`RESEARCH.md:104`; `sepolia-verification.json`
  `tokens.docsStablecoinForSepolia`).
- Read on Sepolia, both marked "NOT APPROVED": Circle USDC `0x1c7D…7238` (6 decimals, a proxy, RAILGUN blocklist
  false) and WETH `0xfFf9…6B14` (18 decimals) (`tokens.candidates[*]`).
- Off 31337 an asset needs status `owner-approved` (`packages/settlement-provider/src/network.ts:138`).
- Local tests use a synthetic 18-decimal token; a 6-decimal token would need a new contract
  (`evidence/port-e2e.json` `token.note`).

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
- Known-answer vectors and a field guard refuse r, r+1 and -1 (W6 W6-CRYPTO-05 verdict;
  `packages/settlement-railgun/README.md:169-172`).
- The coordinator brief forbade new runtime deps in `packages/*`; the stated D7 reason is not triggered (both MIT).
- THIRD_PARTY.md consumer lists omit `settlement-railgun` (`THIRD_PARTY.md:138`, `:243`). Its `--check` already fails
  on main `d428dffc` (CF; W6 W6S-03). Draft PR #1011 owns the drift gate and regeneration.

Current: dependencies present and disclosed as an owner decision (DEVIATIONS.md W3-D4; `packages/settlement-railgun/README.md:164-178`);
THIRD_PARTY.md not regenerated here.

| Option | Consequence |
|---|---|
| A. Approve the exception (exact pins, vectors) | ADR-0004 amended for this package |
| B. Move commitment recomputation behind the injected port | Adapter would no longer recompute commitments; its refusal of recipient swaps and commitment edits (`evidence/port-e2e.json` `f.cases["i.recipientSwap"]`, `["iii.commitment"]`) would rest on the port (inference) |
| C. Reuse the pool-sdk Poseidon wrapper | Couples RAILGUN to a Privacy Pools package (MISSION §7 independence) |
| THIRD_PARTY A. Merge #1011 first, then regenerate in #1013 (**current plan**, CF) | Sequencing dependency on #1011 |
| THIRD_PARTY B. Regenerate inside #1013 | Conflicts with #1011 |

Blocks: merge.

## OD-10 Production CSP

Question: Change the production Content Security Policy so the RAILGUN SDK can run?

Facts:
- Production CSP has `script-src 'self'` and `worker-src 'self'` (`apps/web/index.html:13`;
  `apps/web/public/_headers:5`; `_headers` does not apply on GitHub Pages, `_headers:1`).
- Exact production CSP: engine start fails on WebAssembly compilation (`browser/evidence/browser-perf.json`
  `summary.ghostpayCsp.failures[0]`).
- Adding `'wasm-unsafe-eval'` only: both proof modes hang to the 90 s timeout with no error
  (`summary.ghostpayCspWasm.failures`). A watchdog is needed (W5 finding 2; R1 pending).
- Adding `'wasm-unsafe-eval'` and `worker-src 'self' blob:`: proofs succeed, main 1264 ms, worker 1461 ms
  (`summary.ghostpayCspWasmBlob.proofMain`, `.proofWorker`).
- `detectRuntime` reports WebAssembly as available while CSP blocks it (W5 finding 4; open, R1 pending).

Current: CSP unchanged, so the SDK cannot run in the production build.

| Option | Consequence |
|---|---|
| A. Keep the CSP (**current**) | No in-browser RAILGUN |
| B. Add both directives site-wide | Any same-origin script may compile WebAssembly and start blob: workers (inference); weakens the whole app's policy |
| C. Separate HTML entry or origin for RAILGUN with its own CSP | Meta CSP is per document; feasibility on static hosting [UNVERIFIED] |
| D. `'wasm-unsafe-eval'` only plus single-thread proving | UI freeze (OD-11); W5 reads snarkjs 0.7.6 verify as always multi-threaded, so this may still hang (source reading, not instrumented [UNVERIFIED]) |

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
  (`browser-perf.json` `summary.baseline.proofMain`, `.proofWorker`, `.proofMainSingleThread`,
  `summary.throttle6Mobile.proofMainSingleThread`). Mobile is emulation only (`notTested.physicalMobile`).

Current: no in-product prover; measurement in the harness only.

| Option | Consequence |
|---|---|
| A. ADR allowing same-origin workers to receive witness data | Amends the invariant; workers join the secret boundary |
| B. Single-thread only | UI frozen about 2.5 s per proof on desktop, about 17 s at 6x emulation |
| C. Own module worker with `singleThread` inside | Not measured [UNVERIFIED] |

Blocks: activation.

## OD-12 Engine plaintext-at-rest storage

Question: How is local RAILGUN data protected at rest?

Facts:
- Engine 9.9.1 encrypts only the wallet record; decrypted notes (value, random, counterparties, memo, nullifier, POI
  data) are stored as plain msgpack (`RESEARCH.md:178`; `packages/settlement-railgun/src/recovery/README.md:165-170`;
  `src/recovery/requirements.ts:41-42`). W6 RG-PRIV-02 (low, plausible): upstream fact confirmed; not reachable today
  because no browser adapter exists and the harness uses memdown.
- EP-VAULT-1 (MUST): notes and secrets only through `@ghostpay/secret-box` (`docs/remote/privacy-specs/external-pools.md:234`).
- Journal payload sealing is caller-supplied; tests use a non-encrypting seal (DEVIATIONS.md W3-D13;
  `evidence/port-e2e.json` `journalSeal`).
- The restore session key can be recognised from a public 0zk address (`src/recovery/README.md:205-206`; W6 RG-PRIV-03, info).
- level-js 6.1.0 is deprecated upstream; the engine needs its abstract-leveldown 7 API (W5 finding 8).
- Provider guarantees lack a local-device statement (W6 RG-PRIV-02; open, R1 pending).

Current: no product storage adapter.

| Option | Consequence |
|---|---|
| A. Require an encrypting storage wrapper keyed through `@ghostpay/secret-box` | New construction around WebCrypto AES-GCM that needs review (inference); performance [UNVERIFIED] |
| B. In-memory engine DB with full rescan after every unlock | Nothing at rest; Sepolia-size scan time unmeasured (only about 1,240 local blocks tested, W1c) |
| C. Accept plaintext with disclosure | Needs an EP-VAULT-1 exception; anyone with profile access reads payment history |

Also decide: journal seal key source, session-store encryption, level-js versus browser-level.

Blocks: activation.

## OD-13 Approval-record authentication

Question: What key and scheme authenticate the owner approval that enables a provider?

Facts:
- The record is `{approvalId, scope, chainIds, expiresAt}`, plain data, no `issuedAt`, no deployment binding,
  valid up to 90 days from "now" (`packages/settlement-provider/src/activation.ts:6-18`, `:28-29`, `:52`;
  W6 W6-07 info, W6S-10 info).
- The repo has a manifest signature module whose `RELEASE_KEY` is deliberately `undefined` until an offline key is
  generated (`packages/chain-adapters/src/deploymentsSignature.ts:14-19`).
- Web invariant: payment stays disabled without an authenticated manifest (`SKILL.md:24`).
- R1 plans `issuedAt`, deployment-digest binding, status enforcement and an injectable verifier required off 31337
  (pending).

Current: no record exists, so the provider is disabled everywhere (`activation.ts:31`).

| Option | Consequence |
|---|---|
| A. Build-time constant in a committed, reviewed release config | Approval equals code review plus release; no runtime key |
| B. Signed record checked against the pinned release key | Owner must first generate the offline release key |
| C. No scheme (**current effect**) | Off-31337 activation impossible |

Also decide who may sign and the maximum validity (90 days today).

Blocks: Sepolia testing through the adapter, activation.

## OD-14 Abandon path and the no-deadline residual

Question: How does an intent leave `submitted` when its transaction never lands, and is the residual acceptable?

Facts:
- Write-ahead rule: `submitted` is saved before anything leaves the device; afterwards only chain evidence changes it,
  and it can never become `expired` or `abandoned` (`packages/settlement-provider/src/lifecycle.ts:18-20`, `:29`).
- A wallet reject, tab crash, same-nonce cancel or broadcaster refusal leaves a record with no exit; the W4 spend gate
  then blocks every later spend, and a deposit without a hash can block restore (W6 W6-04, medium; W1c;
  `src/recovery/README.md:202-203`).
- RAILGUN `shield()` and `transact()` have no deadline (W6 W6-01 verdict; `RailgunSmartWallet.sol:21`, `:97` at
  `36bcf5ed`), and older Merkle roots stay valid (W1a), so a signed or proved transaction can be mined much later.
- R1 plans an evidence-gated `submitted -> abandoned` (no transaction at finality depth and, for spends, nullifiers
  unspent; nonce evidence), with late inclusion still detected (pending).

Current: no exit; spends stay blocked.

| Option | Consequence |
|---|---|
| A. Evidence-gated abandon (R1 plan) plus disclosure of the residual | A signed or broadcaster-held transaction can still land after abandon; reconcile must catch it |
| B. Require user-side invalidation first: a confirmed same-nonce replacement (self-submission) or re-spending the same notes (relayed) | Costs gas; stronger. Re-spend path not tested (inference from nullifier design) |
| C. Keep no exit (**current**) | One stuck intent blocks all RAILGUN spends |

Also decide a user-acknowledged timeout for relayed submission (W6 W6-04 remediation).

Blocks: activation.

## OD-15 Delivery semantics

Question: Is `confirmed` (included at depth) enough, or must the payee confirm receipt before anything says "paid"?

Facts:
- `reconcile` sets `confirmed` on a matching receipt plus confirmations (`provider.ts:564-569`).
- The adapter checks only the ciphertext count; whether the recipient can decrypt is not checked; memo and
  annotation data are unconstrained (`packages/settlement-railgun/src/calldata.ts:197`; W6 W6-CRYPTO-01, low;
  `packages/settlement-railgun/README.md:198-200`). Only the prover can bind a wrong ciphertext (W6 PoC: third-party edit fails verification).
- settlement-provider defines `confirmed` as chain evidence; no merchant-facing "paid" mapping exists (W6
  W6-CRYPTO-01 verdict).
- R1 plans wording "included at finality, not delivered", an empty memo and bounded annotation data (pending).

Current: chain-evidence meaning; dormant, no "paid" text.

| Option | Consequence |
|---|---|
| A. Accept "included" semantics; UI never says paid or delivered for private transfers (**current direction**) | Merchant may not see a payment the payer's journal shows as confirmed, if the payer's engine misbehaves |
| B. Require payee-side acknowledgement (payee scan finds the note) | Payee must scan; with no GhostPay backend the acknowledgement channel is undesigned [UNVERIFIED] |
| C. Allow only shield and unshield, no third-party private transfers | Removes the main RAILGUN use |

Blocks: activation.

## OD-16 Upstream fee governance window

Question: Is upstream governance control over fees, keys and code between quote and inclusion acceptable?

Facts:
- The upstream owner can raise shield or unshield fees to 50% (`RailgunLogic.sol:141-144` at `36bcf5ed`), set
  verification keys (`Verifier.sol:35-39`) and upgrade or pause the proxy; execution uses the live fee
  (`RailgunLogic.sol:328`) (W6 W6-CRYPTO-04, low).
- The adapter checks fees against the pin before signing (`deployment.ts:155-157`) and shows the fee as `exact` from an
  on-chain read (`provider.ts:292-295`). Fee arithmetic matches upstream in 120,042 cases (W6 W6-CRYPTO-04).
- Transactions carry no deadline (OD-14). Sepolia governance addresses: OD-06.
- R1 plans "as of block N" wording with the 50% caveat, and a reconcile check of the on-chain fee (pending).

| Option | Consequence |
|---|---|
| A. Accept governance trust, disclose it, flag fee mismatches at reconcile (R1 plan) | Users can pay more than shown if governance acts in the window |
| B. Add a re-read right before each signature | Narrows, does not close, the window |
| C. Treat upstream governance as unacceptable | Reject (OD-02 C) |

Current: pre-sign pin; disclosure says `exact`.

Blocks: activation.

## OD-17 External services and submission modes

Question: Which third-party services may RAILGUN depend on, and is relayed submission allowed?

Facts:
- Services: the user's RPC; a POI node (OD-07); a hard-coded quick-sync indexer (`rail-squid.squids.live`,
  `RESEARCH.md:179`); a hard-coded IPFS gateway `ipfs-lb.com` (`RESEARCH.md:180`); for relayed mode, Waku service nodes
  and third-party broadcasters (`RESEARCH.md:125`, `:157`). Who sees what: `RESEARCH.md:163-174`.
- Self-submission makes the public wallet `msg.sender`, linking it to the transaction and, for unshields, to the
  recipient (`RESEARCH.md:158`; `provider.ts:107`).
- Disclosures omit the indexer and artifact host, balance reads report no external service, and a relayed
  `authorize` contacts the broadcaster before the consent check (W6 RG-PRIV-01 medium, W6-02 info; open, R1 pending).
- MISSION §5: new trust assumptions and external services must be disclosed and approved before becoming mandatory.
  REV3 D4 permits disclosed non-custodial external providers. No configuration needs a GhostPay backend or relayer
  (`RESEARCH.md:167`).

Current: self-submission only unless an integrator injects a broadcaster client; never relayed on 31337
(`provider.ts:206`, `:218`); relayed needs consent and is never a fallback (`provider.ts:110`;
`evidence/port-e2e.json` `g["relayed.noBroadcaster"]`).

| Option | Consequence |
|---|---|
| A. Self-submission only (**current**) | User needs gas ETH in a public wallet that becomes linked |
| B. Also allow upstream Waku broadcasters with consent | New third parties; Sepolia broadcaster coverage and Tor behaviour [UNVERIFIED] |
| Indexer: allow quick-sync, or full RPC log scan only | Quick-sync discloses scan scope and IP to the indexer; RPC-only scan time on Sepolia unmeasured |
| Artifacts: allow `ipfs-lb.com`, or a user-chosen gateway | Gateway sees IP and timing; integrity rests on hashes and the vkey pin (OD-19) |

Blocks: Sepolia testing, activation.

## OD-18 Recovery policy and finality depth

Question: Do RAILGUN recovery records enter the shipped backup format, and which recovery and finality defaults apply?

Facts:
- The inventory is not in the shipped backup format; adding it needs owner approval and #931/#1007 review
  (`src/recovery/README.md:73-83`). Without it, restore uses `journalCoverage: 'lost'` (README.md:83), which always
  blocks spend (README.md:62, :200-201).
- The mnemonic (and optional password) is the root backup (`RESEARCH.md:181`). Exiting through another RAILGUN client
  is outside GhostPay and untested [UNVERIFIED].
- Spend-gate staleness defaults: 600 s, 32 blocks (`src/recovery/safeguards.ts:31`).
- Finality differs: provider confirms after 2 blocks off 31337 (`provider.ts:202`), restore uses 12
  (`src/recovery/restore.ts:314`); a reverted receipt fails at depth 1 in the provider (W6 W6-10, low). R1 plans one
  `minConfirmations` per deployment, 12 on public chains (pending).
- Open defects: a creation block between first and last activity goes undetected
  (`evidence/recovery-e2e.json` `defects[0]`); restore confirms a deposit from an unrelated receipt (`defects[1]`);
  restore can mark a sent intent `not-sent` (W6 RG-REC-01, low). R1 pending.
- REV3 D6: independent recovery, encrypted backups, reconcile chain state before retry.

Current: inventory stored as opaque bytes through existing encrypted ports, not in backups.

| Option | Consequence |
|---|---|
| A. Add inventory v1 to the shipped backup format (migration, #931/#1007 review) | Restore can reach a spendable state after storage loss |
| B. Keep it out (**current**) | After storage loss GhostPay blocks RAILGUN spends until an override exists |
| C. Define a reviewed `lost` override (full rescan from the deployment block) | Needs UX and policy |

Also ratify: staleness defaults; finality depth; for the creation-block defect, record a first-activity block or always
scan from the deployment block (W1c).

Blocks: activation.

## OD-19 Upstream SDK provenance and supply chain

Question: On what basis would GhostPay trust the RAILGUN SDK in a shipped client?

Facts:
- npm wallet 11.3.5, engine 9.9.1, shared-models 8.2.3 and waku client 10.0.1 cannot be matched to public git
  commits; public default branches lag (`RESEARCH.md:14`).
- The wallet pins axios 1.7.2, its artifact downloader, with known advisories (W1a; `tools/railgun-qualification/NOTICE.md:61-63`).
- Harness tree: 859 lock entries, all from registry.npmjs.org with integrity hashes (W6 W6S-08 verdict). The finder
  also reports 855 verified registry signatures and 92 attestations from `npm audit signatures` (W6S-08 finder
  evidence); the W6 verifier did not re-run that check, so those two counts are finder-reported only.
- The wallet hashes zkey and wasm only at download, never vkey, never cached files (`RESEARCH.md:113`; W6 W6S-06).
  The adapter pins the vkey and compares it with the on-chain key (DEVIATIONS.md W3-D5), but zkey and wasm digests
  are reported by the port itself (`packages/settlement-railgun/src/verify.ts:33`; W6 W6S-06, low, open).
- Native prebuilt binaries load in the harness despite `--ignore-scripts` (W6 W6S-04, info, open).
- Bundle: 2,910,142 B brotli plus about 4.4 MB per circuit shape (`browser-perf.json` `build.sdkBundleTotal`; W5).

Current: SDK only in the harness; adapter treats port output as untrusted (W3).

| Option | Consequence |
|---|---|
| A. Accept the npm tarball (integrity hash) as the audit unit, add app-level controls: re-hash artifact bytes on every load, keep the vkey pin, lazy-load the SDK | Engineering work; trust rests on the npm publisher |
| B. Override vulnerable transitive deps (e.g. axios) | Departs from the tested upstream tree; needs re-qualification |
| C. Wait for upstream tags or provenance matching npm | Timing outside GhostPay control |

Blocks: activation.

## OD-20 Browser support and Tor Browser posture

Question: Which browsers must be qualified before activation, and what is the Tor Browser policy?

Facts:
- Only headless Chromium 158 was tested; Firefox, Safari/WebKit, Tor Browser, physical mobile and headed Chromium were
  not (`browser-perf.json` `notTested`). Mobile figures are emulation; workers were likely not throttled [UNVERIFIED]
  (W5 finding 7).
- With WebAssembly off, engine start fails and the SDK has no JavaScript fallback (`summary.wasmDisabled.failures`).
- Tor Browser security-level handling of WebAssembly is cited in W5 from Tor Project pages; which release does what is
  [UNVERIFIED]. Tor changes the network path only; on-chain data stays public (`RESEARCH.md:126`).
- The dormant UI is English only; i18n is not wired (W5). W5 lists this as an owner decision: whether i18n is
  required before activation.

| Option | Consequence |
|---|---|
| A. Desktop Chromium-family only for a testnet pilot | Narrow audience |
| B. Require Firefox, Safari and physical-mobile runs before activation | More qualification work |
| C. Tor Browser: unsupported at Safer/Safest (fail closed with explanation), or test at Standard | Must not be described as transaction confidentiality |

Current: nothing activated; runtime check fails closed when WebAssembly is missing, but has the CSP false positive (OD-10).

Blocks: activation.

## OD-21 Lean-build guard (owned by PRs #929 and #906)

Question: Who adds the RAILGUN settlement packages to the lean-build guard, and when?

Facts:
- The guard regex (`apps/web/scripts/localBuildProfile.mjs:123`) and the stopped-products table do not name
  `settlement-provider` or `settlement-railgun` (W6 W6S-07, info).
- Nothing reaches the bundle today (W6 W6S-07 evidence). `settlement-railgun` depends on `external-pools-railgun`
  (`packages/settlement-railgun/package.json:25`), which the regex covers; `settlement-provider` alone would pass.
- Draft PR #929 and open PR #906 touch that file, so it was not edited here (CF).

| Option | Consequence |
|---|---|
| A. The owner of #929 adds `settlement-[^/]+` or a stopped-product entry, with a test | Clean ownership; timing depends on #929 |
| B. Add it in #1013 | Merge-conflict risk with #929/#906 |
| C. Accept the gap until any app import (**current**) | Defense-in-depth gap only |

Blocks: nothing today; required before any app wiring (activation); recommended before merge.

## OD-22 Harness npm audit and Dependabot policy

Question: How are advisories in the harness lockfile handled once it is on main?

Facts:
- `npm audit`: 95 advisories, 3 critical, 42 high, 29 moderate, 21 low (`evidence/npm-audit.json`
  `metadata.vulnerabilities`). Many suggested fixes downgrade the wallet to 10.0.5 (`packages.*.fixAvailable`).
- The harness is not a workspace; CI does not audit it; Pages ships only `apps/web/dist` (W6 W6S-08).
- Dependabot watches npm at `/` only (`.github/dependabot.yml:15-16`). The harness README uses `npm install`, not
  `npm ci` (`tools/railgun-qualification/README.md:42`).
- Exposure is availability and proxy-credential handling; artifact integrity is unaffected (W6 W6S-08).

| Option | Consequence |
|---|---|
| A. No Dependabot for the harness; manual triage at each re-qualification; written policy | Cheapest; alerts may still appear depending on repo settings [UNVERIFIED] |
| B. Dependabot entry for `/tools/railgun-qualification` with ignores for the pinned RAILGUN packages | PR noise; updates can invalidate the pinned evidence |
| C. Overrides for specific packages (e.g. axios) and re-run E2E | Departs from the authentic upstream tree |

Current: no policy.

Blocks: merge.

## OD-23 Merge authorization for PR #1013

Question: May PR #1013 be merged, and in what form?

Facts:
- Draft, open, not merged, head `0bec6764` (`gh api repos/djshellshoxxx/GhostPay/pulls/1013`). No merge authorization
  (CF). Local head `96f099b3` is not pushed (CF).
- CI on `45470b92`: 45 success, 3 skipped, 1 neutral (CF). CI for later commits not recorded here [UNVERIFIED].
- W6 findings are open at `96f099b3` (Appendix A); R1 is in progress.
- MISSION §14: merge only when authorized and independently qualified.

| Option | Consequence |
|---|---|
| A. Keep draft until OD-01, OD-09, OD-22 and R1 plus re-review are done (**current**) | No main-branch impact |
| B. Merge the dormant, disabled-by-default code after those | Code on main; still no activation |
| C. Merge only `settlement-provider` (OD-01 C) | Split PR needed |
| D. Close and archive, keep evidence (OD-02 C) | Work preserved on the branch |

Blocks: merge.

---

## Appendix A: W6 findings and where they stand

All 43 W6 findings are open at `96f099b3` except where noted. Severity is the verifier's (`w6-result.json`
`verdicts[].severity`): 4 medium, 20 low, 19 info. R1 work packages: A settlement-provider, B settlement-railgun,
C recovery (round 1, in progress); D harness, E docs, F UI (round 2, not started at `96f099b3`).

| W6 id | Severity | Decision | R1 package |
|---|---|---|---|
| W6-CRYPTO-01 | low | OD-15 | B, F |
| W6-CRYPTO-02 | low | engineering (wallet pin) | B |
| W6-CRYPTO-03 | info | engineering (verifier known-answer test) | B |
| W6-CRYPTO-04 | low | OD-16 | B, F |
| W6-CRYPTO-05 | low | OD-09 | B, E |
| W6-CRYPTO-06 | info | OD-19 | B |
| W6-CRYPTO-07 | info | engineering (E2E labels) | D |
| W6-CRYPTO-08 | info | engineering (proof-point checks) | B |
| W6-CRYPTO-09 | info | engineering (real-snarkjs test skips in CI) | B, D |
| W6-03 | medium | engineering (receipt-to-intent binding) | B, C |
| W6-04 | medium | OD-14 | A, B |
| W6-08 | low | engineering (quote binding) | B |
| W6-06 | low | engineering (EIP-55 checksum) | B |
| W6-09 | low | engineering (spend gate in authorize) | A |
| W6-01 | low | OD-14 | B |
| W6-10 | low | OD-18 | B, C |
| W6-05 | info | OD-07 | B |
| W6-02 | info | OD-17 | B |
| W6-07 | info | OD-13 | A |
| W6-12 | info | engineering (validator re-reads) | B |
| W6-13 | info | engineering (journal invariants) | A |
| RG-REC-01 | low | OD-18 | C |
| RG-REC-02 | medium | engineering (spend gate in authorize) | B |
| RG-PRIV-01 | medium | OD-07, OD-17 | B, F |
| RG-PRIV-02 | low | OD-12 (RESEARCH.md part fixed in `96f099b3`) | B, E |
| RG-REC-03 | info | engineering (identity checks) | C |
| RG-REC-04 | low | OD-18 | C |
| RG-REC-05 | low | engineering (recommended-state transitions) | A, C |
| RG-REC-06 | low | OD-18 | B, C |
| RG-PRIV-03 | info | OD-12 | C |
| RG-DOC-01 | low | fixed in `RESEARCH.md` by `96f099b3` (local, not pushed) | E |
| RG-PRIV-04 | info | engineering (block numbers in errors) | C |
| RG-INFO-01 | info | engineering (seal context, encoder cap) | B, C |
| W6S-01 | low | OD-06 | D |
| W6S-02 | low | evidence correction (Appendix B) | D |
| W6S-03 | low | OD-09 | B, E |
| W6S-04 | info | OD-19 | D |
| W6S-05 | low | engineering (hard-coded harness path) | B, D |
| W6S-06 | low | OD-19 | B |
| W6S-07 | info | OD-21 | E, F |
| W6S-08 | info | OD-22 | D, E |
| W6S-09 | info | OD-03 | D, E |
| W6S-10 | info | OD-13 | A |

Package mapping source: `/tmp/claude-0/s/075276588083/scratchpad/w6/wp-{A..F}.json` (session scratch).

## Appendix B: evidence and text inconsistencies the owner should know

1. Severity count: `w6-result.json` verifier severities give 4 medium, 20 low, 19 info (finder severities 10/21/12);
   CF says "9 medium (after verification: 6 medium)". This file uses the JSON.
2. Provenance text at `96f099b3` (`deployment.ts:94-96`, `provider.ts:213`, `packages/settlement-railgun/README.md:204-206`,
   `BN254.md:42`) predates `evidence/provenance-sepolia.json`, which finds a match with `4beb117f`/`665a08e` (OD-06).
3. `sepolia/evidence/sepolia-verification.json` `verifierParity.summary.artifactHashChecksPassed` is `true` although no
   shape in that file carries `artifactHashCheck`; `BN254.md:52` points to the missing key. W6 re-hashed the cached
   files and the values match (W6 W6S-02).
4. `RESEARCH.md:135` marks the literal "about 100 bits" [UNVERIFIED]; `BN254.md:27` later cites draft lines 70 and 943.
5. `tools/railgun-qualification/NOTICE.md:54-57` says JavaScript fallbacks are enough; W6 W6S-04 shows prebuilt native
   binaries are loaded.
