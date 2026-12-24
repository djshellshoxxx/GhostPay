# GP-ZK-FINAL: stopped at the owner freeze

**Status: stopped on 2026-12-24. This work is not qualified, audited, integrated or activated.**

On 2026-12-15 the owner froze development of the custom P14 circuits, settlement and contracts. The decision is
recorded on `main` in `AGENTS.md`, `docs/ai/OWNER_SCOPE_20261215_PPV2_HOLD.md` and
`docs/ai/SCOPE_RECONCILIATION_20261216.md` (row "P14 custom shielded pool").

PR #945 was closed without merging on 2026-12-24, and its head `a9181e17` was recorded. This branch keeps the work
exactly as it stood. Nothing in it authorizes resuming: that needs explicit approval from the owner.

## Heads

| Ref | Commit |
|---|---|
| Base: PR #896, `agent/zk-shielded-payments-qa2` | `560a13f705d8da933eaa50966c58b61393d167fd` |
| Head recorded when PR #945 closed | `a9181e171fb03ccdeacf949b81886cf11a662ffc` |
| Final checkpoint (this note) | The commit that adds this file |

**Commits after the base**
- `a0fe981b`: audit fixes GPZK-01 to GPZK-15 and the real-crypto harness.
- `e1ced0a8`: draft reports.
- `4ba2e1f1`: prover fix for the stress S3 ordering failure.
- `a9181e17`: relayer fixes relayer-1 to relayer-4.
- The final checkpoint adds:
  - the privacy-1 disclosure fix. This work was already under way before the freeze. It changes N7 and SP-RQ `whoSees` and adds pool-sdk DEVIATIONS 31.
  - the remaining campaign evidence.
  - this note.

On GitHub CI, `a9181e17` finished with no failed check. Two jobs failed on `a0fe981b` (`contracts` and `typescript`). Later heads replaced that commit, and the same jobs did not fail there.

## Local tests at the checkpoint

| Package | Result |
|---|---|
| pool-sdk | 334/334, coverage thresholds met |
| pool-prover | 212/212 with `REQUIRE_CIRCUITS=1` |
| pool-relayer | 76/76 with the anvil e2e tests (`REQUIRE_POOL_E2E=1`, no skips) |
| privacy-profiles | 558/558 |
| web `ShieldedPoolDisclosure` | 7/7 |

- Lint and typecheck are clean for the changed workspaces.
- `scan-secrets` is clean.
- The browser-proof pins pass 15/15.
- The contracts, circuits, zkeys, verifiers, pinned files and FHE code are unchanged.

## Campaigns

| Campaign | Result | Evidence |
|---|---|---|
| Witness tamper | PASS. 16,217,469 mutated withdraw witnesses and 4,308,000 mutated commitment witnesses were rejected. | `evidence/witness-tamper.json` |
| Commitment parity | PASS, 130,000 cases | `evidence/commitment-parity.json` |
| Real proof and verify | PASS. 2,000 valid cycles passed. Rejected: 43,998/43,998 adversarial cases, 760/760 invalid witnesses, 9/9 artifact cases. | `evidence/real-proof.json`; raw timings in `real-proof.checkpoint.json` |
| CSP probe (Chromium 1243 only) | CONFIRMED: the app's CSP blocks compiling the witness wasm, and the harness CSP allows it | `evidence/csp-probe.json` |
| fuzz-sdk-light | FAIL before the fixes (FSL-1 to FSL-5) at `560a13f7`. PASS after them at `e1ced0a8`: 1,000,000 + 100,000 cases, 0 findings. | `fuzz-sdk-light.prefix.json`, `fuzz-sdk-light.json` |
| fuzz-sdk-state | FAIL before the fixes (FSS-1, FSS-2). The rerun after the fixes is **incomplete** (see the next table). | `fuzz-sdk-state.prefix.json` (identical copy: `fuzz-sdk-state.json`); partial rerun: `fuzz-sdk-state.checkpoint.json` |
| Stress | FAIL on the prover before its fix: S3 terminate ordering, now fixed in `4ba2e1f1` with a regression test. S1, S2, S4 and S5 passed. The rerun after the fix was **not run**. | `evidence/stress.json` |
| Anvil settlement differential | **Not completed.** The worker restart ended the process, so there is no evidence file. | none |
| Mutation testing | **Not run** | none |
| Pinned browser qualification harness | **Not run** in this session. Firefox, WebKit, Safari, Edge and Tor Browser were never available here. | none |

**Partial fuzz-sdk-state rerun (after the fixes)**

The run stopped at the session time limit. It found 0 findings in the parts it completed.

| Part | Completed |
|---|---|
| state machine (operations) | 100,000 / 100,000 |
| recovery histories | 6,500 / 10,000 |
| record corruption | 26,000 / 40,000 |
| encrypted store | 20 / 20 |
| derivation | 1,000 / 1,000 |

## Open items, not verified

The verifier agents for these items did not run because they hit a usage limit. An item with no votes is **unverified**, not refuted.

**Candidates from the fix review, all with zero verifier votes**
1. `planDeposit(synced)` accepts an index that a live change note already holds. `NOTE_SHADOWED` compares only against deposits.
2. `prepareRagequit` has no check for a shadowed sibling. Ragequitting the smaller of two own siblings would burn the larger one.
3. `recoverNotes` refuses a `maxIndex` above 65,536. A note at index 65,516 or higher makes the whole recovery fail.
4. The extend-by-gap loop in recovery reruns the change-note scan. On the default path the cost grows about N³.
   - A probe test for this ran for 795 s and failed its timing assertion.
   - The probe is not committed.

**Audit verifications that did not run**
- relayer-2 (threat lens).
- relayer-3 and relayer-4 (both lenses). These were fixed in `a9181e17` anyway.
- The tiebreaks for lifecycle-1, recovery-1, recovery-2 and privacy-2.

**Other open items**
- privacy-1 and privacy-2 (GPZK-13): the disclosure half is fixed at this checkpoint. The guard is still opt-in: it applies only when `synced` is passed, and making it mandatory is owner decision D-4.
- circuit-1 (info): the circuit does not enforce a canonical tree depth or leaf index.
  - GPZK-02 already corrected D-2, PC-03 and INTERFACE.md.
  - The comments in `merkleTree.circom` (lines 8-10 and 72) still claim this, and so does PC-10 (`audit-pool-circuits.md`).
  - The circuit source was not modified.

## Deliverables not produced

- No requirement matrix or completion percentages.
- No consolidated audit report (deliverables 4, 8 and 9).
- No campaign, browser or performance reports (deliverables 10 to 13).
- No integration handoff for #799 or #816.

`RECOVERY.md`, `PRIVACY.md` and `FINANCIAL.md` keep their **Draft** banners. Some evidence they cite does not exist: the settlement output, the completed fuzz-sdk-state rerun and the stress rerun after the fix.

Do not cite this branch as qualified. External requirements X-1 to X-6 and owner decisions D-1 to D-7 remain open (`EXTERNAL_AND_DECISIONS.md`).
