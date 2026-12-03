# P13 FHE + ZK hybrid research and CT-1 qualification: handoff 2026-12-03

Status: **experimental, default off, synthetic local fixtures only, not independently reviewed, not deployed.** Nothing
here activates confidential payments, authorizes settlement, deploys a contract or moves funds. All reviews below are
AI-assisted, not an independent professional audit.

- Repository: djshellshoxxx/GhostPay
- Branch: `nodata/friendly-hamilton-of2le4`, stacked on the canonical P13 candidate PR #844
  (`privacy/p13-audit-fixes-20261203`, head `d5c08682`, open draft, not merged).
- Commits on this branch: `92cbc487` (claim), `402eff33` (phase C: implementation), `118c5bff` (claim paths),
  `adbaf766` (phase D: qualification evidence and docs), `a3f12577` (binding limit and gates 11-12), `91f07e1f` (phase E
  fixes), `f96b4658` (mutation re-qualification), `cc939038` (re-qualification fixes R3-01, R3-03), and the final
  evidence and docs commit after it.
- Node v22.23.5, Linux, 4 cores. No Zama relayer, RPC, key host or testnet was contacted.

## Decisions (proposed, owner acceptance required)

[ADR-0030](../adr/ADR-0030-p13-confidential-amount-modes.md), status Proposed:

1. Keep exactly three modes: **Standard**, **Confidential amounts (FHE with input proofs)**, **Shielded settlement
   (ZK)**. Only Standard is selectable in this build; the other two are never displayed or offered.
2. **Verifiable FHE: no-go for this phase.** No candidate proves fhEVM's parameters, has maintained code with an
   independent audit, or fits a static browser client without a Zama protocol change (research note section 5).
3. **Distinct FHE + ZK hybrid: no-go.** Revisit only on the triggers in ADR-0030 (research note section 6).
4. **FHE first.** CT-1 (Zama fhEVM / ERC-7984) is completed with its native, mandatory ZK input proofs, which are part
   of CT-1 and not a separate or stronger mode. The shielded pool stays dormant.
5. **Mode binding.** Seller-signed confidential terms bind the mode to the invoice; the invoice format is unchanged.
   Absent terms mean Standard; present terms that fail are refused, never read as Standard. **Limit:** the invoice
   does not commit to the terms existing, so terms removed in transit make the invoice Standard. Closing this needs an
   invoice-schema field (owner decision D3, ADR-0030 gate 11).

## Deliverables

| # | Deliverable | Where |
|---|---|---|
| 1 | Research notes | [HYBRID_FHE_ZK_RESEARCH_20261203.md](../future/modules/P13-confidential-amounts/HYBRID_FHE_ZK_RESEARCH_20261203.md) |
| 2 | Source-pinned protocol comparison | research note sections 2, 3.2, 5, 6; CT-0..CT-6 table in `docs/remote/privacy-specs/confidential-tokens.md` section 3 (reused) |
| 3 | ADR | [ADR-0030](../adr/ADR-0030-p13-confidential-amount-modes.md) (Proposed) and the `ADR-LOG.md` pointer |
| 4 | Native input-proof qualification | [QUALIFICATION_20261203.md](../future/modules/P13-confidential-amounts/QUALIFICATION_20261203.md); `src/backends/zama-proof.ts`; `DEVIATIONS.md` P13-15..P13-18 |
| 5 | vFHE feasibility | research note section 5; ADR-0030 decision 2 |
| 6 | Hybrid go/no-go | research note section 6; ADR-0030 decision 3 |
| 7 | Mode explanations | [PRIVACY_MODES.md](../future/modules/P13-confidential-amounts/PRIVACY_MODES.md); `src/future/p13/modes.ts`, `copy.ts` |
| 8 | Implementation and tests | `packages/confidential-amounts` (see "Implementation" below) |
| 9 | Fuzz, stress, security, audit, bug-hunt and QA evidence | `evidence/` (fuzz ledger, mutation, benchmark); phase E review below |
| 10 | Recovery and interop evidence | A09 test, browser regression, KAT and SDK differential (QUALIFICATION sections) |
| 11 | Consolidation and post-merge record | below: blocked |
| 12 | Remaining audit, approval and activation requirements | QUALIFICATION "Remaining professional audit, approval and activation requirements"; ADR-0030 "Gates before activation" |

## Implementation

- `src/backends/zama-proof.ts`: structural checks of the encrypted-input handle, the input proof and the KMS decryption
  proof, plus the euint64 cleartext range; fixed error messages that never contain handles or amounts.
- `src/backends/zama.ts`: every SDK result passes those checks before use; the decrypt chain guard runs before any key
  request.
- `src/calldata.ts`: `assertProofBytes` (even-length hex, at most 65,536 bytes) before encoding pay and finalize calls.
- `src/backends/zama-sdk.ts`: the FHE public key and CRS are pinned by sha256 and injected; encryption off the local
  chain is refused while they are unpinned; the SDK chain preset must equal the manifest; the cleartext runtime is
  refused for payments.
- `src/future/p13/modes.ts`, `terms.ts`: the three-mode catalogue and signed confidential terms bound to the invoice;
  a present but failing term never falls back to Standard; a settlement offer must equal the bound mode.

## Verification

On the final source `cc939038` (the browser harness change and evidence are in `31693779`), Node v22.23.5, in `packages/confidential-amounts` unless noted:

| Check | Command | Result |
|---|---|---|
| Tests and coverage | `npx vitest run --coverage` | 31 files, 833 tests pass; 99.35 / 96.28 / 100 / 99.87 (statements / branches / functions / lines); thresholds 95 / 90 / 95 / 95 unchanged |
| Types | `npm run typecheck` | clean |
| Lint | `npm run lint` | clean |
| KAT | `node scripts/gen-ct1-kat.mjs --check` | up to date |
| Fuzz ledger | `node scripts/p13-qual-fuzz.mjs` | 20 critical properties x 100,000, 3,100,000 aggregate, no failure, 99.6 s |
| Mutation | `node scripts/mutate-security.mjs <worktree> --killers` | 337 + ST31 mutants; every non-equivalent mutant killed; 14 equivalent survivors argued |
| Browser (Chromium) | `npm run test:browser` | PASS on the final code. The harness now checks the stored key classes (2 records, 1 settlement claim, 1 sealed claim salt, nothing else) and that the paid transaction hash appears in no key or value; the old "2 stored values" check failed first, as expected after P13-29/P13-32 |
| Package map (repo root) | `node scripts/agent/package-map.mjs --check` | current |
| Secrets (repo root) | `bash scripts/scan-secrets.sh` | OK |
| Hardhat, R-1, on-chain differential | solc 0.8.28 | **not run**: blocked (DEVIATIONS P13-20) |
| Register (repo root) | `node docs/tools/third-party-table.mjs --check` | fails, as before this work (left to the register owner) |

## Phase E review (AI-assisted)

Six AI-assisted reviewers with separate assignments (cryptographic implementation, protocol and trust, bug hunt,
security and supply chain, QA, code and architecture) reviewed `d5c08682..adbaf766`; every finding above info level
went to two or three skeptical verifiers told to refute it. Not an independent professional audit.

- Result: 0 critical, 0 high; 19 confirmed, 7 disputed, 9 refuted, 8 info. Record:
  [`evidence/review-20261203.md`](../future/modules/P13-confidential-amounts/evidence/review-20261203.md).
- Fixed fail-first in `91f07e1f` (`DEVIATIONS.md` P13-25 to P13-31): pinned key bytes copied; decryption no longer
  needs the FHE key; key read-back before the first encrypt; gateway verifying contracts pinned; deadlines on session
  open and key loading; async close contained; no optional-SDK types in the published declarations; signed terms
  used only through their verified copy; settlement mode re-checked against the catalogue; one transaction hash
  settles at most one record; mode copy states the unwrap, pause, upgrade, relayer and RPC dependencies; the
  shielded-pool summary no longer claims the link is broken; qualification scripts fail closed.
- Documented, not fixed in code: absent signed terms are not authenticated (ADR-0030 gate 11, owner decision D3);
  register regeneration stays with its owner.
- Historical: all 22 P13 QA issues (2026-11-25) have passing regression tests; 10 CT-xx items stay open as before
  (owner decisions or live qualification); none regressed.

## Consolidation and merge (deliverable 11): blocked

- Consolidating into PR #844 means pushing to `privacy/p13-audit-fixes-20261203` or opening a stacked PR. This session
  may push only to its own branch, and creating a pull request was refused earlier, so neither was done.
- Merging into main and post-merge qualification on the merged main SHA need owner integration authority. Not done.
- To consolidate: the owner opens a draft PR from `nodata/friendly-hamilton-of2le4` into
  `privacy/p13-audit-fixes-20261203` (or authorizes the push), then reruns the full CI on #844.

## Blockers needing the owner

1. Permission to run solc 0.8.28 (or an approved solc source) for the Hardhat suite, the R-1 replay test and the
   on-chain differential corpus (`DEVIATIONS.md` P13-20).
2. PR or push authorization for consolidation into #844; merge authority for main.
3. ADR-0030 acceptance and owner decisions D1-D8 (`IMPLEMENTATION.md` section 8).
4. Independent professional cryptographic and contract audits before any activation.
5. A separately authorized live Sepolia qualification (code-hash, FHE key and CRS pins, signer counts and thresholds).
