# GP-RAILGUN-01 security review record (pass 1 to pass 6 and their fixes)

Status: review record for the owner. It approves, activates or merges nothing. RAILGUN stays disabled by default
(`sp:activation.ts:45`) and limited to synthetic assets and test networks.
Date: 2026-12-31. First version: 2026-12-16. Sections 1 to 4 are the dated record of pass 1, R1 and pass 2 at
`2e3b66a1`. Sections 5 and 6 are the record of pass 2 and pass 3 and end at `0d8d5d3ba`. Sections 8 to 10 are the later
passes. Section 7 lists the residual risks and describes `c86102383`.

**What this is not.** This is not a professional security audit and not an independent third-party audit. It is an
AI-assisted, multi-agent review with adversarial verification. The review agents ran in the same project as the agents
that wrote and remediated the code (section 1.1). None of the sources records a review of this integration by an
outside firm or person. Upstream RAILGUN reports exist and were read for their scope on 2026-12-30 (`RESEARCH.md`
section 11, OD-04); none of them covers this integration, the deployed implementation or the pinned SDK. No "audited"
or "secure" claim may be made from this document. Some briefs and worker reports call W6 or pass 2 an "independent
review" (`sources/REMEDIATION.md:7`, `sources/REMEDIATION2.md:9`, `rep:coordinator-facts.md:29`). There it only means
separate review agents in the same project, not independence from the authors.

**Open findings at `c86102383`:**
- W6-CRYPTO-05, W6S-03 and FV-03: one question for the owner (OD-09).
- E2E-RG-02: a wallet that was restored with a backup file asks for the 12 words at every unlock (OD-18).
- V3-ASM-F7: the Spanish, Arabic and Japanese safety texts need a review by a native speaker.

RT-E09 and RT-W01 in Firefox failed in the first runs of the RAILGUN workflow on GitHub. Both passed on `be2e9a639`,
`c86102383`, `71c8957f1` and `ccff4b350`. Why RT-W01 failed in Firefox is not known (section 10.2).

REG-INFO-1 is closed (section 8.2). Everything else is fixed, a named residual (section 7) or a small open point
that section 10 names (FIX-5, LAST-SWP-2, LCO-1 and the two points in 10.3). The repairs of pass 3 have no review of their own
(section 6.5), and neither have the merges `9097287bf` and
`8e2bf6533`, the test repair `53fce4b67` and the last document changes (section 10.3).

## How to read this document

Code baseline:
- Sections 1 to 4: all repository `path:line` references are at `2e3b66a1`. Code at `2e3b66a1` is the same as at
  `6867d3e1`: `git diff 6867d3e1 2e3b66a1 -- packages apps tools` is empty. So pass-2 references, which were made
  against `6867d3e1`, are also valid at `2e3b66a1`. Read a line with `git show 2e3b66a1:<path>`. The UI files have
  moved since to `apps/web/src/features/railgun/ui/`.
- Sections 5 to 10: references are at `c86102383`. Lines that had moved since `0d8d5d3ba` were changed.
- In sections 1 to 4, a reference to another qualification document names its section or OD number, because those
  documents were rewritten.

Shorthand:

| Key | Meaning |
|---|---|
| `P1` | `docs/qualification/gp-railgun-01/sources/w6/w6-result.json` (pass 1) |
| `P1 i.j/k` | `P1[i].findings[j]` and its verdict `P1[i].verdicts[k]` (i: 0 crypto, 1 authz, 2 recovery-privacy, 3 supply-config) |
| `P2` | `docs/qualification/gp-railgun-01/sources/w6b/w6b-result.json` (pass 2) |
| `P2 i.j/k` | `P2[i].review.findings[j]` and `P2[i].verify.verdicts[k]` (i: 0 fixverify-crypto-authz, 1 fixverify-recovery-supply, 2 regression-provider-adapter, 3 regression-recovery-ui-harness; short labels from the `lens` field of `wp2-*.json`) |
| `P2 i.n` | fix-verification entry `P2[i].review.checked[n]` (fields `id`, `claimed`, `verdict`, `evidence`) |
| `P2 i.dn` | verifier spot check `P2[i].verify.checkedDisputes[n]` |
| `wp-X`, `wp2-X` | `sources/w6/wp-X.json` (R1 work package split), `sources/w6b/wp2-X.json` (R2 work package split) |
| `ODA`, `ODC` | `OWNER_DECISIONS.md` Appendix A (status per W6 finding) and Appendix C (decision id to OD) |
| `rep:<file>` | worker report `sources/reports/<file>` |
| `sp:` `rg:` `rec:` | `packages/settlement-provider/src/`, `packages/settlement-railgun/src/`, `packages/settlement-railgun/src/recovery/` |
| `web:` `h:` | `apps/web/src/features/future/railgun-settlement/` (moved since, see above), `tools/railgun-qualification/` |
| V3T, V3-FLOW, V3-PANELS, V3-ASM, ASMV | findings of pass 4 (section 8) |
| W4, V4 | findings of pass 5 (section 9) |
| W5, V5, W6-APPROVAL | findings of pass 6 (section 10). W6-APPROVAL-1 has nothing to do with the ids W6-01, W6-CRYPTO, W6S of pass 1 |
| RT, E2E-RG | test and finding ids of the runtime and the browser specs (`EVIDENCE.md` section 10.7) |
| `sp-dev:n` `rg-dev:n` `h-dev:n` `rec-readme:n` | line n of the settlement-provider, settlement-railgun or harness `DEVIATIONS.md`, or of `rg:recovery/README.md` |

A test is cited by its quoted name (shortened with "…") and
the `path:line` of its `it(`/`test(` call.

---

## 1. Method and limits

### 1.1 Who reviewed, and how independent it was

- Every agent was an AI agent working in one project session:
  - The pass-1 reviewers kept their PoCs in a scratch directory of that session (`P1[1].checked[0]`). The session has
    ended and the directory is gone.
  - The R1 remediation brief points its workers at the same directory (`sources/REMEDIATION.md` "Inputs").
  - R1 commits carry the trailers `Co-Authored-By: Claude Opus 5.5` and `Claude-Session: …`: required by
    `sources/REMEDIATION.md` principle 8, and present on every R1 commit named in `ODA` and on
    `48938cc4` (`git log`, read-only).
  - Pass 2 used the same scratch tree (`P2[0..3].review.notes`).
- What was kept separate:
  - The review agents were separate agent runs from the workers that wrote the code. Those workers used their own
    worktrees (`rep:phase2a-2.md`, `rep:phase2a-3.md`).
  - The reviewers worked in a separate worktree. These worktrees are gone. In pass 1 the authz lens states a
    read-only review (`P1[1].checked[0]`) and the supply-config lens states that no repository file was edited
    (`P1[3].guidance[5]`); the crypto and recovery-privacy lenses do not say. In pass 2 all four lenses state that
    the worktree was left unmodified (`P2[0..3].review.notes`); one lens removed empty `.vite-temp` directories that
    its own early test run had created (`P2[2].review.notes`).
- What was not separate:
  - The reviewers had the same repository, the same briefs and the same tool environment as the authors.
  - There was no organisational independence.
- Tooling:
  - Trail of Bits plugins and skills were not available in this environment (`rep:coordinator-facts.md:18-19`).
  - Their public guidance was used as a reference only: zkdocs (Groth16), Building Secure Contracts, and the Testing
    Handbook (`P1[0..3].guidance`).
  - The reviewers also used the claude-security method (a concrete failure scenario per finding) and the repository's
    `ghostpay-security-invariants` skill (`P1[0..3].guidance`).

### 1.2 Pass 1 (W6): four lenses, a finder and an adversarial verifier per lens

- Lenses (`P1[i].lens`):
  - `crypto`: Groth16 statement binding, vkey pins, field ranges, Poseidon, 0zk decoding and fee math.
  - `authz`: lifecycle, journal, activation, consent, quote binding and finality.
  - `recovery-privacy`: restore, the spend gate, disclosures and at-rest data.
  - `supply-config`: dependencies, provenance, licences, release isolation and secrets.
- Code base reviewed: worktree at `45470b92`, as the authz lens states (`P1[1].checked[0]`). This was before the W1c port E2E, the W5 browser
  harness and the W5 UI view-models were merged (`99456de8`, `cc9fc499`, `a781826d`, merged through `0bec6764`;
  `git log --oneline 45470b92..0bec6764`). R1 started from `0bec6764` (`sources/REMEDIATION.md` "Inputs").
- Finder output: each finding has a severity, a `file:line`, a concrete scenario, evidence and a remediation
  (`P1[i].findings[]`).
- Verifier output:
  - A second agent per lens tried to reproduce or refute each finding. It recorded a verdict (`CONFIRMED` or
    `PLAUSIBLE`), its own severity and notes (`P1[i].verdicts[]`).
  - It also recorded a `reproduction` for 42 of the 43 findings. W6S-10 has none; its verdict rests on code reading
    (`P1 3.9/9`).
  - The verifier's severity overrides the finder's (`sources/REMEDIATION.md` "Inputs"). It changed 13 of 43
    severities, all downwards, and raised none (section 2.1).
- PoC reproduction: each lens ran executable PoCs or differential tests against the real package code:
  - authz: 12/12 PoC tests asserting the defective behaviour (`P1[1].checked[1]`).
  - recovery-privacy: 11/11 recovery PoCs plus the size and authorize PoCs (`P1[2].checked[14]`).
  - crypto: a 120,042-case fee differential (`P1[0].checked[8]`), a 4,000-case 0zk address differential
    (`P1[0].checked[6]`), and 54/54 vkey digests reproduced from live Sepolia read-only calls (`P1[0].checked[2]`).
  - supply-config: pin recomputation and a deployed-bytecode comparison (`P1[3].checked[7]`, `P1[3].checked[9]`).
- Baseline tests in pass 1: settlement-railgun 165/165 (11 files) and settlement-provider 117/117 (13 files)
  (`P1[0].checked[13]`).

### 1.3 Remediation round 1 (R1)

- R1 split the 43 findings into work packages A to F (`wp-A` … `wp-F`), plus extra findings from other workers
  (`sources/REMEDIATION.md` "Extra").
- Rules: test first, with the finding id in the test name; fail closed; any finding not fixed gets a documented,
  tested residual (`sources/REMEDIATION.md` "Principles").
- Merged in `48938cc4`; the last code commit is `6867d3e1`.
- CI on `6867d3e1`, run on its merge ref `bc9244a`: 49 check runs (45 success, 3 skipped, 1 neutral, 0 failure);
  settlement-provider 164/164, settlement-railgun 354/354 (`EVIDENCE.md` section 3.6). CI does not run the harness
  (`EVIDENCE.md` section 3.6).

### 1.4 Pass 2 (W6b): review of the R1 code

- Lenses:
  - Two fix-verification lenses re-tested every pass-1 finding and every extra item R1 was assigned against the code
    (`P2[0].review.lens`, `P2[1].review.lens`).
  - Two regression lenses hunted for new defects in the R1 diff `0bec6764..6867d3e1` (`P2[2].review.lens`,
    `P2[3].review.lens`).
- Verifier per lens:
  - It re-ran or extended the PoCs and gave each new finding a verdict and severity (`P2[i].verify.verdicts[]`).
  - It spot-checked reviewer verdicts (`P2[i].verify.checkedDisputes[]`): 35 spot checks re-check a fix-verification
    entry, and 3 (`P2 3.d2` to `3.d4`) re-check items from the reviewer's notes. For example, REG-01 records explicit
    refutation attempts V-REG-01a/b (`P2[2].verify.verdicts[5].notes`).
- Test runs:
  - settlement-provider 164/164 and settlement-railgun 354/354 with 0 skipped, in a freshly built tar copy of the
    worktree (`P2[0].review.notes`); the same 164/164 and 354/354 in a rebuilt `git archive 6867d3e1` copy
    (`P2[1].review.notes`).
  - Harness offline: 29 pass, 4 skip; with `RG_FIXTURES` set: 30 pass, 0 fail, 3 skip (`P2[1].review.notes`).
- Build caveat: the worktree's `settlement-provider` `dist` was stale (pre-R1). Three lenses aliased the packages to
  `src` for their PoCs (`P2[0]`, `P2[2]`, `P2[3]` `.review.notes`); `P2[1]` tested a rebuilt copy instead. Run
  in-package against that `dist`, 221 settlement-railgun tests fail (`P2[2].review.notes`). A consumer of a stale
  `dist` would run the R1 adapter against the pre-R1 guard.

### 1.5 What passes 1 and 2 did not cover

The column "Since then" gives the state at `c86102383`.

| Area | Status at `2e3b66a1` | Source | Since then |
|---|---|---|---|
| Live POI node / PPOI aggregator | Not exercised. The recovery-privacy lens made no network calls (other pass-1 lenses made read-only Sepolia calls); the committed Sepolia run did not run the POI probe. An earlier accidental R1-D run sent one `ppoi_health` POST, which the egress proxy refused | `P1[2].checked[15]`; `P1[0].checked[2]`; `EVIDENCE.md` section 2.3 (`readOnly`, POI probe not run, "Disclosure") | unchanged: no POI request is made by this code. A public node answered a status question on 2026-12-30 (`RESEARCH.md` section 8) |
| Waku broadcaster | Not installed or run in the harness; only fakes. The waku client tarball was read, not executed | `EVIDENCE.md` section 1.1; `P1[2].checked[8]`; `rep:phase2a-2.md:80` | unchanged |
| Sepolia transactions | None sent. Sepolia was used only for `eth_call`/`getCode`/`getStorageAt`/`getLogs`; every send targeted local anvil 31337 | `P1[3].checked[13]`; `P2[1].review.notes` | unchanged. The pins were read again on 2026-12-30 (`EVIDENCE.md` section 10.3) |
| Browsers other than headless Chromium 158 | NOT TESTED: headed Chromium, Firefox, WebKit/Safari, Tor Browser, physical mobile. Mobile numbers are CDP emulation only | `EVIDENCE.md` sections 5.4 and 6.1 | the runtime and the app view ran in Chrome for Testing 159 with committed specs (`EVIDENCE.md` section 10.7). On GitHub both also ran in Chromium 156. Of the runtime, eleven tests passed on `be2e9a639` and `c86102383` in the Playwright builds of WebKit 27.2 and Firefox 157.0 (`EVIDENCE.md` section 10.2). Safari, Tor Browser, headed Chromium and physical phones: still NOT TESTED |
| Circuits and trusted setup | Not reviewed. Vkey digests were matched to on-chain keys (54/54). Circuit soundness, the setup ceremony and its participants were not examined [UNVERIFIED]. No circuit licence was found | `P1[0].checked[2]`; `RESEARCH.md` section 5; `EVIDENCE.md` section 1.5; OD-04 | unchanged |
| Upstream contract audit | Not performed, and no upstream audit report could be retrieved. The contracts were read only where the adapter depends on them (signal order, fee math, proxy slots). The deployed Sepolia implementation matches upstream `4beb117f`, not the `36bcf5ed` source used in local tests | `RESEARCH.md` section 11; `P1[0].checked[0]`, `P1[1].checked[14]`, `P1[3].checked[9]`; OD-04, OD-06 | ten upstream reports were retrieved on 2026-12-30 and read for scope, commit and finding status (`RESEARCH.md` section 11). None names the deployed `4beb117f` |
| W5 browser harness (`h:browser/`) | Not named as reviewed by either pass (0 matches for `browser/` in `P1` and `P2`). R1 did not change it (OD-11 facts) | grep of both JSON files | unchanged. The isolated runtime replaces it as the browser design; it was reviewed as WP2 (section 6.3) |
| Anvil E2E re-run in pass 2 | Not re-run by any pass-2 lens (`P2[0]`: not run; `P2[1]`: "Not re-run by me"; `P2[2]`, `P2[3]`: no anvil). `P2[1]` checked only the internal consistency of the committed evidence | `P2[0..3].review.notes` | run again on `0497a5010` and on `ba52f807b`, evidence committed: port 80 of 80, local 55 of 55, recovery 60 of 60. The harness job on GitHub passed on `62c0025e1`, `dcc58121f`, `be2e9a639` and `c86102383` (`EVIDENCE.md` section 10.2; the evidence files of that job are not committed) |
| Real IndexedDB loss, encrypted persistent engine DB | NOT TESTED (memdown only) | `EVIDENCE.md` section 7.3 | an encrypted engine store and an encrypted app store exist. The browser specs RT-R02 to RT-R05 delete them or put an old copy back, and restore. A changed, removed or added record is refused in Chromium (`tools/railgun-runtime/test/runtime.browser.test.mjs:297`), and a rescan gives the balance back after a killed worker (`:549`) |
| PoC sources | Kept in session scratch, not committed (no W6 PoC file in `git ls-files`). The committed JSON records the commands and outputs | `P1[1].checked[1]` | the scratch directory is gone; only the regression tests remain |

---

## 2. Pass 1 (W6) findings and R1 status

### 2.1 Summary by lens and severity

Severity order: info < low < medium. Neither the finders nor the verifiers rated any finding high or critical.

| Lens | Findings | Finder medium / low / info | Verifier medium / low / info | CONFIRMED | PLAUSIBLE |
|---|---|---|---|---|---|
| crypto (`P1[0]`) | 9 | 1 / 4 / 4 | 0 / 4 / 5 | 9 | 0 |
| authz (`P1[1]`) | 12 | 4 / 6 / 2 | 2 / 5 / 5 | 9 | 3 |
| recovery-privacy (`P1[2]`) | 12 | 4 / 6 / 2 | 2 / 6 / 4 | 10 | 2 |
| supply-config (`P1[3]`) | 10 | 1 / 5 / 4 | 0 / 5 / 5 | 8 | 2 |
| **Total** | **43** | **10 / 21 / 12** | **4 / 20 / 19** | **36** | **7** |

- The verifiers changed these severities, all downwards: W6-CRYPTO-01, W6-08, W6-06, RG-REC-01, RG-PRIV-02 and
  W6S-01 from medium to low; W6-CRYPTO-03, W6-05, W6-02, W6-07, RG-REC-03, RG-PRIV-03 and W6S-04 from low to info.
- `rep:coordinator-facts.md:30` gives the finder medium count as 9; the JSON has 10 (`OWNER_DECISIONS.md` Appendix B
  item 1). This file uses the JSON.

### 2.2 One row per finding

Column notes:
- **Sev / verdict**: verifier severity and verdict.
- **R1 status**: from `ODA` as it was at `2e3b66a1` (`git show
  2e3b66a1:docs/qualification/gp-railgun-01/OWNER_DECISIONS.md`). `ODA` has changed since: W6-CRYPTO-05 and W6S-03 are
  OPEN there, W6S-07 and the text gap of W6S-01 are fixed. The present status is in `ODA` and in section 7.
  ACCEPTED-RESIDUAL is R1's label for a kept gap; the owner has accepted none of them (FV-03). R1 ids of kind "default"
  are conservative choices that need owner confirmation (`rg-dev:24`); `ODC` gives each R1 id its kind and its OD.
- **Commits**: R1 commits named in `ODA`. Where `ODA` names none or fewer (W6-CRYPTO-05, W6S-03, RG-PRIV-03, and
  `55d08397`, `92b54bb8`, `9aeaccc9` for RG-PRIV-02), the commit that added the cited test or DEVIATIONS/README
  entry (`git log -S`, read-only).
- **OD**: the OD in `ODA`'s Decision column; where `ODA` says "engineering", the OD that `ODC` maps the finding's
  R1 id to; "none" if neither exists.
- **P2**: the pass-2 fix-verification verdict (`P2 i.n`, H = HOLDS, P = PARTIAL). See section 4.2 for the PARTIAL
  items.

| ID | Lens | Key | Sev / verdict | Title (condensed from `title`) | R1 status | Commits | Test (name, path:line) | P2 | OD |
|---|---|---|---|---|---|---|---|---|---|
| W6-CRYPTO-01 | crypto | 0.0/0 | low / CONFIRMED | Recipient's ability to decrypt the note is never checked, yet reconcile says `confirmed`; memo and annotationData unconstrained | FIXED + ACCEPTED-RESIDUAL R1-W6-CRYPTO-01 (no payee acknowledgement) | `55d08397`, `10ae1934` | "W6-CRYPTO-01: a non-empty memo or an annotationData of another length is refused" `rg:remediation-r1.test.ts:524`; "W6-CRYPTO-01: the confirmed status says what it does not show…" `web:railgunSettlementR1.test.tsx:123` | 0.6 H, 1.23 H | OD-15 |
| W6-CRYPTO-02 | crypto | 0.1/1 | low / CONFIRMED | Change-note owner (sender master public key) comes from the untrusted port and is not pinned | FIXED (default R1-W6-CRYPTO-02) | `55d08397` | "W6-CRYPTO-02: an engine reporting another wallet is refused before any journal write…" `rg:remediation-r1.test.ts:536` | 0.7 H | OD-23 |
| W6-CRYPTO-03 | crypto | 0.2/2 | info / CONFIRMED | Injected ProofVerifier is an unchecked trust root | FIXED + ACCEPTED-RESIDUAL R1-W6-CRYPTO-03 | `55d08397` | "W6-CRYPTO-03: the factory refuses a verifier that fails the known-answer test" `rg:remediation-r1.test.ts:547` | 0.8 H (see REG-07) | OD-19 |
| W6-CRYPTO-04 | crypto | 0.3/3 | low / CONFIRMED | Point-in-time pins cannot bound governance changes (fee up to 50%, vkeys, implementation) before inclusion; fee disclosed as "exact" | FIXED + ACCEPTED-RESIDUAL R1-W6-CRYPTO-04 | `55d08397`, `10ae1934` | "W6-CRYPTO-04: reconcile compares the on-chain unshield fee with the disclosure and flags a discrepancy" `rg:remediation-r1.test.ts:564`; "W6-CRYPTO-04: shows the block and the caveat in full…" `web:railgunSettlementR1.test.tsx:41` | 0.9 H, 1.24 H | OD-16 |
| W6-CRYPTO-05 | crypto | 0.4/4 | low / CONFIRMED | New runtime crypto dependency poseidon-lite (and @scure/base) outside ADR-0004; THIRD_PARTY.md not updated | ACCEPTED-RESIDUAL R1-W6-CRYPTO-05 / W6S-03 (`rg-dev:45`) | `55d08397` (DEVIATIONS entry) | none (documentation only) | 0.10 H, 1.19 P | OD-09 |
| W6-CRYPTO-06 | crypto | 0.5/5 | info / CONFIRMED | ARTIFACT_MISMATCH compares port-reported zkey/wasm digests (an attestation, not a measurement) | package: ACCEPTED-RESIDUAL R1-W6S-06; harness port: FIXED | `55d08397`; `0d2ce3a2` | "W6-CRYPTO-06 / W6S-06: artifact digests are port-attested (ACCEPTED-RESIDUAL)…" `rg:remediation-r1.test.ts:589`; "W6S-06 / W6-CRYPTO-06: the recording artifact getter hashes the exact bytes…" `h:test/port.unit.test.mjs:226` | 0.12 H | OD-19 |
| W6-CRYPTO-07 | crypto | 0.6/6 | info / CONFIRMED | Two E2E negatives prove less than their labels (d2 rejects on root state; a1 has no expected reason) | FIXED | `0d2ce3a2` | harness checks `a1.proofA.byteFlip` expecting "Snark: Invalid negation" `h:src/e2e.mjs:298` and `d2.otherRailgunInstance(stateSeparation-notProofBinding)` `h:src/e2e.mjs:309`; `local-e2e.json` 55/55 | 1.15 H | none |
| W6-CRYPTO-08 | crypto | 0.7/7 | info / CONFIRMED | Off-chain verifier checks on-curve only; the adapter's range and infinity checks are load-bearing; G2 subgroup only on chain | FIXED (documentation + pinning test) | `55d08397` | "W6-CRYPTO-08: the base-field range check is load-bearing: a.x + p is refused" `rg:remediation-r1.test.ts:595` | 0.13 H | none |
| W6-CRYPTO-09 | crypto | 0.8/8 | info / CONFIRMED | Only real-snarkjs test is wired to a local absolute path and skips in CI | FIXED | `55d08397`, `84e02a62`, `0d2ce3a2` | "W6-CRYPTO-09/W6S-05: real snarkjs groth16.verify (resolved from the harness or the repo root)…" `rg:calldata.test.ts:241`; "W6-CRYPTO-09: the harness snarkjs verifier passes the adapter verifier known-answer test (offline)" `h:test/port.unit.test.mjs:395` | 0.14 H, 1.16 H | none |
| W6-03 | authz | 1.0/0 | medium / CONFIRMED | reconcile() treats any reverted proxy receipt as this intent's failure; recorded txKeccak never read back; restore has the mirror gap | FIXED + ACCEPTED-RESIDUAL R1-W6-03 (restore does not bind the sender) | `55d08397`, `cdf1ddb9`, `9aeaccc9` | "W6-03: a reverted receipt of a foreign transaction to the proxy is not attributed (needs-scan, never failed)" `rg:remediation-r1.test.ts:75`; "W6-03: a foreign reverted receipt is not attributed to the intent and never yields failed" `rec:remediation-r1.test.ts:522` | 0.15 H, 1.8 H | OD-18 |
| W6-04 | authz | 1.1/1 | medium / CONFIRMED | A record written as `submitted` before signing can never leave that state if the tx never lands; with the recovery gates this blocks every later spend | FIXED + ACCEPTED-RESIDUAL R1-W6-04, R1-W6-04-DEPOSIT, R1-W6-04-RETRY, R1-INT-W6-04 | `83af3d8a`, `55d08397`, `cdf1ddb9`, `92b54bb8`, `9aeaccc9`, `10ae1934` | "W6-04: a submitted intent leaves only with sufficient chain evidence…" `sp:remediation-r1.test.ts:52`; "W6-04: a submitted deposit that never lands becomes abandonable at depth…" `rg:remediation-r1.test.ts:141` | 0.0 H | OD-14 |
| W6-08 | authz | 1.2/2 | low / CONFIRMED | authorize() re-quotes, and the returned fee terms are not bound to the reviewed quote | FIXED | `83af3d8a`, `55d08397` | "W6-08: a fee change since review is refused before any journal write" `rg:remediation-r1.test.ts:202`; "W6-08: authorize-time terms must be covered by the reviewed terms" `sp:remediation-r1.test.ts:458` | 0.16 H | OD-23 |
| W6-06 | authz | 1.3/3 | low / CONFIRMED | Withdrawal recipient with a wrong EIP-55 checksum is silently lowercased and paid | FIXED | `55d08397` | "W6-06: a withdrawal recipient with a wrong EIP-55 checksum is refused, not lowercased and paid" `rg:remediation-r1.test.ts:253` | 0.17 H | none |
| W6-09 | authz | 1.4/4 | low / CONFIRMED | Duplicate guard keyed on a random intent id; authorize() ran no spend safeguards or unreconciled-intent check | FIXED + ACCEPTED-RESIDUAL R1-W6-09 | `83af3d8a`, `55d08397` | "W6-09: the same payment cannot be authorized twice while the first is open…" `sp:remediation-r1.test.ts:196` | 0.1 H (see section 4.2, R1-CONTENT-KEY-GUARD) | OD-14 |
| W6-01 | authz | 1.5/5 | low / CONFIRMED | Expiries checked only at the start of authorize(); a signable tx can carry an expired fee disclosure and has no deadline | FIXED; the no-deadline design stays (R1-W6-04) | `55d08397` | "W6-01: an intent expiry that passes while proving is re-checked before submitted" `rg:remediation-r1.test.ts:229` | 0.18 H | OD-14 |
| W6-05 | authz | 1.6/7 | info / PLAUSIBLE | Factory trusts the deployment and policy objects; a Sepolia deployment with `poiRequired:false` disables the PPOI gate | FIXED | `55d08397` | "W1c-D1b/W6-05: the factory re-validates the deployment…" `rg:remediation-r1.test.ts:270` | 0.19 H | OD-07 |
| W6-02 | authz | 1.7/8 | info / PLAUSIBLE | Relayed authorize() contacts the broadcaster before consent; prepare*, checkEligibility, availability contact external parties | FIXED for authorize + OWNER DECISION R1-W6-02 (read-only probes before consent) | `55d08397` | "W6-02: a relayed authorize without consent makes no broadcaster, RPC or engine call" `rg:remediation-r1.test.ts:327` | 0.20 H | OD-17 |
| W6-07 | authz | 1.8/9 | info / CONFIRMED | Owner approval covers only provider id and chain, has no issuedAt, and deployment status is never enforced | FIXED (bound API) + OWNER DECISION R1-W6-07 | `83af3d8a`, `55d08397` | "W6-07: a far-future approval with issuedAt never self-activates…" `sp:remediation-r1.test.ts:300` | 0.3 H | OD-13 |
| W6-10 | authz | 1.9/6 | low / PLAUSIBLE | `confirmed` terminal after 2 blocks on Sepolia and `failed` at depth 1, while restore uses 12 | FIXED; R1-W6-10 default + OWNER DECISION R1-floor | `55d08397`, `cdf1ddb9`, `9aeaccc9` | "W6-10: a reverted receipt is final only at the deployment depth; the deployment pins one depth" `rg:remediation-r1.test.ts:97` | 0.21 H, 1.9 H | OD-18 |
| W6-12 | authz | 1.10/10 | info / CONFIRMED | Validators of untrusted port output read a field more than once (accessor TOCTOU) | FIXED (port validators) | `55d08397` | "W6-12: a getter cannot pass a check and then store another value" `rg:remediation-r1.test.ts:355` | 0.22 P | none |
| W6-13 | authz | 1.11/11 | info / CONFIRMED | Journal record invariants not enforced (everSubmitted unused; released trusted on non-terminal states) | FIXED | `83af3d8a`, `10ae1934` | "W6-13: an inconsistent record fails closed instead of hiding…" `sp:remediation-r1.test.ts:130` | 0.2 H | OD-23 |
| RG-REC-01 | recovery-privacy | 2.0/0 | low / CONFIRMED | Recovery cannot detect a stale inventory or a lost journal; a sent intent is marked not-sent and the gate allows a new spend | FIXED + ACCEPTED-RESIDUAL R1-RG-REC-01 | `cdf1ddb9`, `92b54bb8`, `9aeaccc9` | "RG-REC-01: a snapshot taken while proving is not reported not-sent once the journal is lost (realistic variant)" `rec:remediation-r1.test.ts:73` | 1.0 H (see REG-4) | OD-18 |
| RG-REC-02 | recovery-privacy | 2.1/1 | medium / CONFIRMED | authorize never enforces the recovery spend gate or the open-intent check; recoveryRequirements() differs from the gate | FIXED (default R1-RG-REC-02) | `55d08397`, `9aeaccc9` | "RG-REC-02: authorize enforces assertRailgunSpendSafeguards before any journal write" `rg:remediation-r1.test.ts:385` | 0.23 H | OD-18 |
| RG-PRIV-01 | recovery-privacy | 2.2/2 | medium / CONFIRMED | Disclosures understate POI-node, indexer, artifact-host and broadcaster exposure; balance-read names no service | FIXED | `55d08397`, `10ae1934` | "RG-PRIV-01: off 31337, capabilities, guarantees and availability name the POI node, indexer and artifact host" `rg:remediation-r1.test.ts:454` | 0.24 H, 1.25 H | OD-07, OD-17 |
| RG-PRIV-02 | recovery-privacy | 2.3/3 | low / PLAUSIBLE | Engine 9.9.1 stores decrypted note data unencrypted at rest (EP-VAULT-1); not disclosed | ACCEPTED-RESIDUAL R1-RG-PRIV-02 (disclosed as `atRest`) + OWNER DECISION R1-INT-RG-PRIV-02; harness memdown-only FIXED | `55d08397`, `92b54bb8`, `9aeaccc9`, `0d2ce3a2`, `96f099b3` | "RG-PRIV-02: guarantees can state what stays readable on the device (atRest, party local-device)" `sp:integration-r1.test.ts:56`; "RG-PRIV-02: startPortEngine refuses an engine DB that is not in-memory" `h:test/port.unit.test.mjs:273` | 0.25 H, 1.22 H | OD-12 |
| RG-REC-03 | recovery-privacy | 2.4/4 | info / PLAUSIBLE | Spend-gate identity checks are caller assertions (fingerprint string compare; engine state has no wallet identity) | FIXED (default R1-RG-REC-03: no maximum backup age) | `cdf1ddb9`, `9aeaccc9` | "RG-REC-03: a self-made backup confirmation is refused; confirmRailgunBackup, restore and decode produce accepted ones" `rec:remediation-r1.test.ts:178` | 1.1 P | OD-18 |
| RG-REC-04 | recovery-privacy | 2.5/5 | low / CONFIRMED | Neither restore nor the gate verifies the scan lower bound | FIXED | `cdf1ddb9` | "RG-REC-04: a creation block after an included intent falls back to the deployment block (F3a)" `rec:remediation-r1.test.ts:275` | 1.2 H (see REG-5) | OD-18 |
| RG-REC-05 | recovery-privacy | 2.6/6 | low / CONFIRMED | recommendedState cannot be applied through SettlementGuard (submitted to confirmed is illegal) | FIXED | `83af3d8a`, `cdf1ddb9` | "RG-REC-05: submitted -> confirmed is not a direct edge (PoC: ILLEGAL_TRANSITION), advanceTo steps through included" `sp:remediation-r1.test.ts:378` | 0.5 H, 1.3 H (see REG-04) | OD-23 |
| RG-REC-06 | recovery-privacy | 2.7/7 | low / CONFIRMED | Deposit recovery gaps: no-txHash intent blocks restore; any success receipt confirms; provider reconcile pending forever | FIXED | `55d08397`, `cdf1ddb9` | "RG-REC-06: a deposit without a tx hash reconciles from its Shield log (bound to proxy, calldata and depositor)" `rg:remediation-r1.test.ts:130`; "RG-REC-06: a submitted deposit without a tx hash does not block the scan…" `rec:remediation-r1.test.ts:412` | 0.27 H, 1.4 H (see REG-05/06/08/08b) | OD-18 |
| RG-PRIV-03 | recovery-privacy | 2.8/8 | info / CONFIRMED | Wallet fingerprint and restore session key can be dictionary-checked against public 0zk addresses | ACCEPTED-RESIDUAL R1-RG-PRIV-03 | `cdf1ddb9` | "RG-PRIV-03: anyone holding the public 0zk address can compute the restore session key (pinned; keep the store encrypted)" `rec:remediation-r1.test.ts:690` | 1.5 H | OD-12 |
| RG-DOC-01 | recovery-privacy | 2.9/9 | low / CONFIRMED | Research privacy table overclaimed what Waku relaying and self-submission hide, and left the mnemonic-password capability [UNVERIFIED] | FIXED (documentation) | `96f099b3`, `01d001b3` | none (documentation; `RESEARCH.md` section 14) | 1.18 H | none |
| RG-PRIV-04 | recovery-privacy | 2.10/10 | info / CONFIRMED | Error messages include user-activity block numbers | FIXED | `cdf1ddb9` | "RG-PRIV-04: gate and restore messages are fixed text" `rec:remediation-r1.test.ts:646` | 1.6 H | none |
| RG-INFO-01 | recovery-privacy | 2.11/11 | info / CONFIRMED | Seal/open take no context; inventory encoder has no size cap while the decoder caps at 1 MiB | FIXED | `55d08397`, `cdf1ddb9` | "RG-INFO-01: seal/open get digest, version and state; a payload moved to another record does not open" `rg:remediation-r1.test.ts:486`; "RG-INFO-01: an inventory over the decoder cap is refused at encode time…" `rec:remediation-r1.test.ts:679` | 0.26 H, 1.7 H (see REG-04/04b) | OD-23 |
| W6S-01 | supply-config | 3.0/0 | low / CONFIRMED | Sepolia implementation is upstream `4beb117`, not the `36bcf5ed` source used locally; provenance check compared the wrong build | FIXED (provenance check, text); one text gap remains at `rg:provider.ts:357` | `0d2ce3a2`, `6867d3e1` | "W6S-01: implementation provenance comes from evidence/provenance-sepolia.json (4beb117, solc 0.8.17), fail closed on any difference" `h:test/sepolia.unit.test.mjs:22` | 1.10 H | OD-06 |
| W6S-02 | supply-config | 3.1/1 | low / CONFIRMED | Sepolia evidence reported `artifactHashChecksPassed=true` with no check run | FIXED | `0d2ce3a2` | "W6S-02: artifactHashSummary reports passed=null (not true) when no artifact hash check ran" `h:test/sepolia.unit.test.mjs:12` | 1.11 H, 3.0 H | none |
| W6S-03 | supply-config | 3.2/2 | low / CONFIRMED | Runtime crypto dependency without an ADR-0004 exception or THIRD_PARTY.md update | ACCEPTED-RESIDUAL (with R1-W6-CRYPTO-05, `rg-dev:45`) | `55d08397` (DEVIATIONS entry) | none | 0.11 H, 1.20 P | OD-09 |
| W6S-04 | supply-config | 3.3/3 | info / CONFIRMED | Prebuilt native `.node` binaries load despite `--ignore-scripts` | FIXED as documentation (`h:NOTICE.md:57-66`); full-E2E prebuild loading [UNVERIFIED] | `0d2ce3a2` | none (documentation) | 1.12 H | OD-19 |
| W6S-05 | supply-config | 3.4/4 | low / CONFIRMED | CI test loads GPL snarkjs from a hardcoded path outside the repo and silently skips; scripts hardcode session paths | FIXED + OWNER DECISION R1-W6S-05 (snarkjs resolution, `rg-dev:43`) | `55d08397`, `0d2ce3a2` | "W6S-05: no session-specific absolute paths in harness sources, tests or docs" `h:test/port.unit.test.mjs:120`; `rg:calldata.test.ts:241` (above) | 0.28 H, 1.17 H | OD-03 |
| W6S-06 | supply-config | 3.5/5 | low / PLAUSIBLE | ARTIFACT_MISMATCH compares self-reported digests; upstream never re-validates cached zkey/wasm or vkey.json | package: ACCEPTED-RESIDUAL R1-W6S-06; harness port: FIXED | `55d08397`; `0d2ce3a2` | "W6S-06: the engine port attests only artifacts loaded during the latest proof, and refuses otherwise" `h:test/port.unit.test.mjs:262` | 0.29 H, 3.1 P | OD-19 |
| W6S-07 | supply-config | 3.6/6 | info / CONFIRMED | Lean build guard and stopped-products table do not name settlement-provider or settlement-railgun | FIXED for the own-folder guard; lean-build guard entry: open (OD-21) | `10ae1934` | "W6S-07: no apps/web code, test or config outside this folder imports or names them" `web:dormant.test.ts:88` | 1.21 P | OD-21 |
| W6S-08 | supply-config | 3.7/7 | info / CONFIRMED | Harness tree carries "95 advisories" (95 vulnerable packages, `OWNER_DECISIONS.md` Appendix B item 11) incl. axios 1.7.2; CI never audits the harness | FIXED as documentation (`npm ci --ignore-scripts`, `h:README.md:43`); audit policy: open (OD-22) | `0d2ce3a2` | none (documentation) | 1.13 H | OD-22 |
| W6S-09 | supply-config | 3.8/8 | info / CONFIRMED | A shipped RAILGUN client would distribute GPL-3.0 code inside UNLICENSED GhostPay | ACCEPTED-RESIDUAL, kept as a BLOCKER | none | none | 1.14 H | OD-03 |
| W6S-10 | supply-config | 3.9/9 | info / PLAUSIBLE | Owner approval record that enables a provider is unauthenticated plain data | FIXED (bound API) + ACCEPTED-RESIDUAL R1-W6S-10 (legacy unbound API) + OWNER DECISION (scheme, key) | `83af3d8a`, `10ae1934` | "W6S-10: a runtime-supplied (unsigned or tampered) record is refused; a record verified by the injected verifier is accepted" `sp:remediation-r1.test.ts:341` | 0.4 H | OD-13 |

Tally of the R1 status column (43 rows):
- 15 rows include ACCEPTED-RESIDUAL.
- 6 rows include OWNER DECISION: W6-02, W6-07, W6-10, RG-PRIV-02, W6S-05, W6S-10 (RG-PRIV-02 and W6S-10 also
  include ACCEPTED-RESIDUAL).
- 3 rows include a part that is still open (none of these statuses in `ODA`): W6S-01 (provider descriptor text gap),
  W6S-07 (lean-build guard entry), W6S-08 (harness audit policy).
- The other 21 rows are FIXED with no ACCEPTED-RESIDUAL, OWNER DECISION or open part. Some of them still rest on an
  R1 default that needs owner confirmation (W6-CRYPTO-02, RG-REC-02, RG-REC-03; W6-01 keeps the no-deadline design of
  R1-W6-04).
- Four rows have no FIXED part, only ACCEPTED-RESIDUAL: W6-CRYPTO-05, RG-PRIV-03, W6S-03 and W6S-09. Three more are
  fixed in documentation only: RG-DOC-01, W6S-04 and W6S-08.

---

## 3. Extra findings from other workers

These came from worker reports, not from W6. Their severities are the reporting worker's own; no adversarial verifier
rated them. Pass 2 re-tested the items R1 assigned (`P2 i.n`).

| Item | Reported (severity as reported) | Summary | R1 status | Commits | Test (name, path:line) | P2 | OD |
|---|---|---|---|---|---|---|---|
| W1c D1 | `rep:phase2b-1.md:53` MEDIUM | The adapter cannot detect a port that lies about POI | ACCEPTED-RESIDUAL R1-W1c-D1 (`rg-dev:29`); POI list-key pin and 600 s refresh check FIXED | `55d08397`, `0d2ce3a2` | "W1c-D1: spends refuse when the engine enforces other, missing or stale POI lists" `rg:remediation-r1.test.ts:283`; "W1c-D1: the residual (engine-asserted POI buckets) is disclosed" `:299`; harness residual `R1-W1c-D1.engineAssertedPoi` `h:src/port-e2e.mjs:354` | 0.30 H | OD-07 |
| W1c D1b | `rep:phase2b-1.md:58` LOW | The factory does not re-run validateDeployment | FIXED | `55d08397` | "W1c-D1b/W6-05: the factory re-validates the deployment…" `rg:remediation-r1.test.ts:270` | 0.31 H | OD-07 |
| W1c D2 | `rep:phase2b-1.md:61` MEDIUM | A creation block between first and last activity is not detected | FIXED | `cdf1ddb9`; evidence `0d2ce3a2` | "D2: without a recorded first-activity block the creation block is not trusted" `rec:remediation-r1.test.ts:283`; harness `7b.creationBetweenFirstAndLastActivity.flaggedAndAllNotesRecovered(W1c-D2)` `h:src/port-recovery-e2e.mjs:378` | 1.26 H | OD-18 |
| W1c D3 | `rep:phase2b-1.md:67` MEDIUM | Restore confirms a deposit from any successful receipt | FIXED | `55d08397`, `cdf1ddb9`; evidence `0d2ce3a2` | "W1c-D3: a successful bound receipt without our Shield note is refused, not confirmed" `rg:remediation-r1.test.ts:120`; harness `5b.restoreDoesNotConfirmDepositFromApproveReceipt(W1c-D3)` `h:src/port-recovery-e2e.mjs:402` | 1.27 H | OD-18 |
| W1c INFO abandon | `rep:phase2b-1.md:75` INFO | An authorized but never-sent deposit stays `submitted` forever | FIXED | `83af3d8a`, `55d08397` | "W6-04: a submitted deposit that never lands becomes abandonable at depth…" `rg:remediation-r1.test.ts:141` | 0.34 H | OD-14 |
| W1c INFO gas | `rep:phase2b-1.md:76` INFO | Gas bounded only from above | FIXED | `55d08397` | "W1c-INFO: a populated gas limit below the chain or engine estimate is refused" `rg:remediation-r1.test.ts:605` | 0.32 H | none |
| W1c INFO decimals | `rep:phase2b-1.md:77` INFO | Token decimals not checked on chain | FIXED | `55d08397` | "W1c-INFO: token decimals on chain must match the asset policy" `rg:remediation-r1.test.ts:623` | 0.33 H | none |
| W5 finding 1 (CSP) | `rep:phase2a-3.md:89` HIGH | The production CSP cannot run the RAILGUN SDK (`'wasm-unsafe-eval'` and `worker-src blob:` needed) | OWNER DECISION (CSP unchanged; no in-browser RAILGUN) | none | none (harness evidence `browser-perf.json` `summary.ghostpayCsp*`, `EVIDENCE.md` section 6.2) | not a checked item | OD-10 |
| W5 finding 2 (hang) | `rep:phase2a-3.md:90` HIGH | With WASM allowed but `worker-src 'self'`, proving hangs without rejecting | FIXED (watchdog on every port call) + ACCEPTED-RESIDUAL harness P3 (SDK call cannot be cancelled, `h-dev:41`) | `55d08397`; `0d2ce3a2` | "W5: a proving call that never returns times out with DEPENDENCY_UNAVAILABLE, aborts the port signal and marks the journal failed" `rg:remediation-r1.test.ts:634`; "W5: proveTransfer / proveUnshield / sync reject promptly when the signal aborts…" `h:test/port.unit.test.mjs:309` | 0.40 H | OD-10 |
| W5 finding 3 (witness to workers) | `rep:phase2a-3.md:91` HIGH (policy) | Default snarkjs proving posts the full witness to Web Workers, against the GhostPay rule on secrets in workers | OWNER DECISION (ADR needed; no in-product prover) | none (R1 did not touch `h:browser/`, OD-11 facts) | none | not a checked item | OD-11 |
| W5 finding 4 (CSP false positive) | `rep:phase2a-3.md:96` MEDIUM | `detectRuntime` reports WebAssembly available under a CSP that blocks it | FIXED (new async probe) + ACCEPTED-RESIDUAL R1-W5 (sync result is a hint, `sp-dev:42`) | `83af3d8a`, `10ae1934` | "W5: the sync probe reports WebAssembly under a strict CSP (false positive, pinned); the async probe does not" `sp:remediation-r1.test.ts:575` | 0.39 H | OD-10, OD-20 |
| W3 D3 | `rep:phase2a-2.md:71` medium | Conformance suite uses one recipient for every operation | FIXED | `83af3d8a`, `55d08397` | "W3-D3: conformance uses per-operation recipients…" `sp:remediation-r1.test.ts:498`; "W3-D3: runProviderConformance passes for the default instance" `rg:remediation-r1.test.ts:737` | 0.35 H | OD-23 (R1-W3) |
| W3 D2 | `rep:phase2a-2.md:72` low | `guarantees()` takes no chain id | FIXED (optional parameter) | `83af3d8a` | "W3-D2: guarantees() takes an optional chain id; conformance passes the fixture chain" `sp:remediation-r1.test.ts:517` | 0.36 H | OD-23 (R1-W3) |
| W3 D7 | `rep:phase2a-2.md:72` low | No "unavailable" error code | FIXED (`DEPENDENCY_UNAVAILABLE` appended) | `83af3d8a` | "W3-D7: the closed enum has a dependency-unavailable code and the quote-binding code…" `sp:remediation-r1.test.ts:529` | 0.37 H | OD-23 (R1-W3) |
| W3 D10 | `rep:phase2a-2.md:72` low | `canonicalAddress` refuses the zero recipient with ASSET_INVALID | FIXED (`RECIPIENT_INVALID`) | `83af3d8a` | "W3-D10: a recipient check refuses the zero address with RECIPIENT_INVALID…" `sp:remediation-r1.test.ts:534` | 0.38 H | OD-23 (R1-W3) |
| W3 D9 | `rep:phase2a-2.md:73` low | ChainReader has no getTransaction, so a reverted receipt cannot be tied to the intent | FIXED as part of W6-03 (`ChainReader.getTransaction` added in R1, `rg:port.ts:232-243`; plan: `sources/REMEDIATION.md` "Tx binding") | `55d08397` | see W6-03 | 0.15 H (W6-03) | OD-18 |

W5 findings 5 to 8 (timer-driven progress, bundle weight and GPL in the bundle, page-only CPU throttling, deprecated
level-js; `rep:phase2a-3.md:97-100`) were not assigned in R1 (`sources/REMEDIATION.md` "Extra"). The licence part
belongs to OD-03.

---

## 4. Pass 2 (W6b) results

### 4.1 Fix verification counts

A fix-verification entry checks one claimed R1 status (`P2 i.n`, fields `claimed`, `verdict`, `evidence`). The
verdict field holds only HOLDS or PARTIAL; no entry is BROKEN.

| Lens | Entries | HOLDS | PARTIAL | BROKEN | Verifier spot checks (agree / total) |
|---|---|---|---|---|---|
| fixverify-crypto-authz (`P2[0]`) | 41 | 40 | 1 | 0 | 9 / 9 |
| fixverify-recovery-supply (`P2[1]`) | 28 | 24 | 4 | 0 | 16 / 16 |
| regression-provider-adapter, R1 mechanisms (`P2[2]`) | 8 | 5 | 3 | 0 | 8 / 8 |
| regression-recovery-ui-harness (`P2[3]`) | 2 | 1 | 1 | 0 | 5 / 5 |
| **Total** | **79** | **70** | **9** | **0** | **38 / 38** |

By distinct id, taking the worse verdict where two lenses checked the same id:
- All 43 pass-1 ids were checked: 37 HOLDS, 6 PARTIAL.
- 21 other ids were checked: 13 extra items (W1c, W3, W5), 7 R1 mechanisms and `BASELINE-TESTS`. Of these, 18 HOLDS
  and 3 PARTIAL.
- W6-CRYPTO-05 and W6S-03 HOLD as disclosed residuals in `P2[0]` (0.10, 0.11) and are PARTIAL in `P2[1]` (1.19,
  1.20). W6S-06 HOLDS in `P2[0]` (0.29) and is PARTIAL in `P2[3]` (3.1).

### 4.2 PARTIAL items

| Item | Key | R1 claim | Why PARTIAL (from `evidence`) | New finding | Spot check |
|---|---|---|---|---|---|
| W6-12 | 0.22 | All validators destructure once | Port validators are fixed. `sp:lifecycle.ts` validateIntent still reads recipient and expiresAt 3 times. `authorize` validates the caller intent twice (`rg:provider.ts:711`, then `:724` into `quote`) | FV2-01, FV2-02 | 0.d0 agree |
| RG-REC-03 | 1.1 | Branded backup confirmation; engine state names the wallet | Plain objects and a missing fingerprint are refused. The exported `decodeBackupConfirmation` (`rec:backup.ts:102-111`) brands hand-built bytes and the gate passes. There is no default maximum age | FV-01 (also REG-3) | 1.d0 agree |
| W6-CRYPTO-05 | 1.19 | ACCEPTED-RESIDUAL (coordinator to record) | `rg` `package.json:27-28` unchanged; no ADR-0004 exception; `third-party-table.mjs --check` exits 1. The owner has not accepted it, so "ACCEPTED" is premature | FV-03 | 1.d1 agree |
| W6S-03 | 1.20 | Same as W6-CRYPTO-05 | Same evidence | FV-03 | 1.d2 agree |
| W6S-07 | 1.21 | Own-folder guard; localBuildProfile follow-up open | `apps/web/scripts/localBuildProfile.mjs:123` regex unchanged and misses `settlement-*`; no stopped-products entry; `dormant.test.ts` scans only apps/web | FV-02 | 1.d3 agree |
| R1-CONTENT-KEY-GUARD | 2.1 | Keyed content tag refuses duplicate or concurrent authorizations | Literal repeats are refused. A re-encoded 0zk recipient or another submission mode bypasses it. An identical repeat is refused after confirmation with no release path. Watched records spent by their own retry are never cleared | REG-02, REG-09, REG-03 | 2.d0 agree |
| R1-VERIFIER-KAT | 2.2 | Construction-time KAT guarantees an honest verifier | The KAT logic is correct, but it tests `o.verifier` at `rg:provider.ts:346`, which is read again lazily at `:829` | REG-07 | 2.d1 agree |
| R1-ABANDON-SCAN | 2.3 | Deposit abandon only after a full Shield-log scan | Correct inside the window. The refusal is permanent past 100k blocks or above 10k logs per 5000-block chunk | REG-08, REG-08b | 2.d2 agree |
| W6S-06 | 3.1 | Digests from loaded bytes; tampered cache refused | The real checks exist (`h:src/port-engine.mjs:48-60`, `h:src/port-e2e.mjs:359-382`), confirmed by code inspection only. The check labelled `b.artifactDigestsFromLoadedBytes(W6S-06)` (`h:src/port-e2e.mjs:207`) only asserts a load counter | REG-INFO-1 | 3.d0 agree |

### 4.3 New findings: summary by lens and severity

| Lens | Findings | Finder medium / low / info | Verifier medium / low / info | CONFIRMED |
|---|---|---|---|---|
| fixverify-crypto-authz (`P2[0]`) | 4 | 0 / 2 / 2 | 0 / 1 / 3 | 4 |
| fixverify-recovery-supply (`P2[1]`) | 4 | 0 / 1 / 3 | 0 / 1 / 3 | 4 |
| regression-provider-adapter (`P2[2]`) | 11 | 5 / 6 / 0 | 5 / 6 / 0 | 11 |
| regression-recovery-ui-harness (`P2[3]`) | 8 | 1 / 4 / 3 | 0 / 3 / 5 | 8 |
| **Total** | **27** | **6 / 13 / 8** | **5 / 11 / 11** | **27** |

Severity changes by the verifiers:
- Lowered: REG-01 and REG-4 from medium to low; FV2-03, REG-1 and REG-3 from low to info.
- Raised: REG-03 from low to medium.
- No finding was rated high or critical.

### 4.4 One row per new finding (verifier severity order)

Column notes:
- **Location** is the finding's `file:line`. Code locations are valid at `2e3b66a1` (see "How to read this
  document"). The two `OWNER_DECISIONS.md` locations refer to the file at `6867d3e1`; it has changed since.
- **Relates to** is the finding's `relatesTo` field for FV ids. REG ids have no such field; for them it is an
  editorial link to the pass-1 id or R1 mechanism, taken from section 4.2 and the finding's `scenario`.
- **R2 package** is the `wp2-*` file(s) that list the id (`sources/REMEDIATION2.md` "Work packages"). OWNER items are
  for the owner or for files outside this mission's ownership.

| ID | Lens | Key | Verifier sev / verdict | Title (condensed from `title`) | Location | Relates to | R2 package |
|---|---|---|---|---|---|---|---|
| REG-04 | regression-provider-adapter | 2.1/0 | medium / CONFIRMED | advanceTo reuses one payload sealed for the old (version, state); applyReconciliation then leaves an unreadable record that bricks the provider | `sp:journal.ts:215` | RG-INFO-01, RG-REC-05 | AB2 |
| REG-04b | regression-provider-adapter | 2.2/1 | medium / CONFIRMED | `SettlementGuard.release` bumps the version without re-sealing; with a context-bound seal, releasing a confirmed record bricks recoveryBindings and every spend | `sp:journal.ts:234` | RG-INFO-01 | AB2 |
| REG-08 | regression-provider-adapter | 2.3/2 | medium / CONFIRMED | An unsent deposit older than the 100k-block log window can never be abandoned; exclusive acquire and the spend gate then block every deposit and spend | `rg:provider.ts:1000` | R1-ABANDON-SCAN, W6-04 | AB2 |
| REG-02 | regression-provider-adapter | 2.4/3 | medium / CONFIRMED | RETRY_NOT_EXCLUSIVE is keyed on the raw 0zk string and submission mode; re-encoding the same payee escapes it (double payment) | `rg:provider.ts:707` | R1-CONTENT-KEY-GUARD, W6-04 | AB2 |
| REG-03 | regression-provider-adapter | 2.5/4 | medium / CONFIRMED | A watched abandoned spend whose nullifiers were later spent has no exit; the payment is refused forever with NULLIFIER_SPENT | `rg:provider.ts:695` | R1-CONTENT-KEY-GUARD, W6-04 | AB2 |
| FV2-01 | fixverify-crypto-authz | 0.0/0 | low / CONFIRMED | authorize() checks the review against one read of the intent but builds the tx from a second read; a recipient changed in between is paid | `rg:provider.ts:724` | W6-12, W6-08 | AB2 |
| REG-01 | regression-provider-adapter | 2.0/5 | low / CONFIRMED | TOCTOU in authorize: review and journal digest bound to the first read of the intent, transaction built from a second read | `rg:provider.ts:724` | (same location as FV2-01) | AB2 |
| FV-03 | fixverify-recovery-supply | 1.1/2 | low / CONFIRMED | W6S-03 / W6-CRYPTO-05 labelled ACCEPTED-RESIDUAL without owner acceptance; no ADR-0004 exception; THIRD_PARTY.md drift check fails | `packages/settlement-railgun/package.json:27` | W6S-03, W6-CRYPTO-05 | OWNER |
| REG-05 | regression-provider-adapter | 2.6/6 | low / CONFIRMED | Hashless reconcile ignores the recorded bound txHash: past the log window a landed deposit regresses to submitted, included spends never confirm | `rg:provider.ts:960` | RG-REC-06, R1-ABANDON-SCAN | AB2 |
| REG-06 | regression-provider-adapter | 2.7/7 | low / CONFIRMED | findShieldTx takes the first Shield log with a matching npk, not the first bound one; a front-run dust shield wedges reconcile and abandon | `rg:provider.ts:897` | RG-REC-06 | AB2 |
| REG-07 | regression-provider-adapter | 2.8/8 | low / CONFIRMED | Verifier KAT not bound to the verifier used for spends; options are read lazily after construction | `rg:provider.ts:829` | R1-VERIFIER-KAT, W6-CRYPTO-03 | AB2 |
| REG-08b | regression-provider-adapter | 2.9/9 | low / CONFIRMED | Deposit abandon and hashless reconcile throw when a 5000-block chunk holds over 10k Shield logs (cheap spam DoS) | `rg:chain.ts:170` | R1-ABANDON-SCAN | AB2 |
| REG-09 | regression-provider-adapter | 2.10/10 | low / CONFIRMED | Content-key guard refuses an identical repeat while the earlier one is confirmed and unreleased; adapter and UI never release | `sp:journal.ts:168` | R1-CONTENT-KEY-GUARD, W6-09 | AB2 |
| REG-4 | regression-recovery-ui-harness | 3.0/0 | low / CONFIRMED | The documented "re-export the inventory after every journal write" pattern plus ungated deposits erases RG-REC-01 journal-loss evidence; the gate then passes | `packages/settlement-railgun/README.md:87` | RG-REC-01 | AB2, C2 |
| REG-2 | regression-recovery-ui-harness | 3.1/1 | low / CONFIRMED | After a genuine journal-loss restore the sticky `lost` coverage blocks spending forever while the restore view reports success | `rg:ui-model-reconcile.ts:317` | RG-REC-01 | C2, F2 |
| REG-5 | regression-recovery-ui-harness | 3.3/3 | low / CONFIRMED | New scan lower-bound check refuses a receive-only wallet that has a creation block; "Run the scan again" cannot fix it | `rec:safeguards.ts:145` | RG-REC-04 | C2 |
| FV2-02 | fixverify-crypto-authz | 0.1/1 | info / CONFIRMED | validateIntent still reads fields several times | `sp:lifecycle.ts:104` | W6-12 | AB2 |
| FV2-03 | fixverify-crypto-authz | 0.2/2 | info / CONFIRMED | An `included` spend whose bound receipt later reads reverted (reorg) stays `included` forever and blocks new spends | `rg:provider.ts:956` | W6-10, W6-04, W6-03 | AB2, F2 |
| FV2-04 | fixverify-crypto-authz | 0.3/3 | info / CONFIRMED | Owner-facing qualification docs described pre-R1 code at the merged head | `OWNER_DECISIONS.md:434` (at `6867d3e1`) | RG-PRIV-01, W6S-10, W6-07, W6-CRYPTO-04, W6-04, W6-10, W6-CRYPTO-01 | OWNER |
| FV-01 | fixverify-recovery-supply | 1.2/0 | info / CONFIRMED | Anyone can build bytes that decodeBackupConfirmation brands as a seed-backup confirmation; no default maximum age | `rec:backup.ts:102` | RG-REC-03 | C2 |
| FV-02 | fixverify-recovery-supply | 1.0/1 | info / CONFIRMED | W6S-07 partly fixed: the lean build guard still misses settlement-*; dormant.test.ts scans only apps/web | `apps/web/scripts/localBuildProfile.mjs:123` | W6S-07 | OWNER |
| FV-04 | fixverify-recovery-supply | 1.3/3 | info / CONFIRMED | The owner-decision register described the pre-R1 head and cited session-scratch paths | `OWNER_DECISIONS.md:9` (at `6867d3e1`) | W6S-05, RG-DOC-01 | OWNER |
| REG-1 | regression-recovery-ui-harness | 3.2/2 | info / CONFIRMED | An old-format inventory (no txKeccak) or a receipt without to/input/logs turns the user's own landed spend into `conflict` | `rec:restore.ts:607` | W6-03 | C2 |
| REG-3 | regression-recovery-ui-harness | 3.4/4 | info / CONFIRMED | decodeBackupConfirmation brands any well-formed byte string; a gate-accepted confirmation can be forged without seed re-entry | `rec:backup.ts:102` | RG-REC-03 (same function as FV-01) | C2 |
| REG-INFO-1 | regression-recovery-ui-harness | 3.5/5 | info / CONFIRMED | Harness evidence labels overstate what they check (`b.artifactDigestsFromLoadedBytes(W6S-06)`, `b.spendGateReadRecoveryState`) | `h:src/port-e2e.mjs:207` | W6S-06 | D2 |
| REG-INFO-2 | regression-recovery-ui-harness | 3.6/6 | info / CONFIRMED | View-model safety flags are self-declared by the caller (runtime probe `active`, `activation.authenticated`) | `rg:ui-model-status.ts:1` | W5, W6S-10 | F2 |
| REG-INFO-3 | regression-recovery-ui-harness | 3.7/7 | info / CONFIRMED | Restore sessions persisted pre-R1 at the same inventory sequence replay stale pre-R1 reconciliations | `rec:restore.ts:628` | RG-REC-01, W6-03 | C2 |

Notes:
- **Overlaps.** Some ids are not independent:
  - FV2-01 and REG-01 cite the same location and the same double read.
  - FV-01 and REG-3 cite the same function.
  - FV2-04 and FV-04 both concern `OWNER_DECISIONS.md` at `6867d3e1`.
- **Docs findings.** `OWNER_DECISIONS.md` was rewritten in `b6de12eb` and now names `6867d3e1` as its baseline
  at that time. Their state now is in section 5.2.
- **Unscored observations.** The regression-provider-adapter lens lists seven info observations without PoC or score,
  (a) to (g) (`P2[2].review.notes`):
  - (a) transport errors map to CALLDATA_INVALID;
  - (b) ChainReader and journal port calls have no watchdog;
  - (c) a reorged included spend has only the hashless exit;
  - (d) abandon evidence after a reorg keeps the original submittedAtBlock;
  - (e) exclusive-acquire livelock under contention;
  - (f) validateAbandonEvidence does not bind revertedAtBlock to submittedAtBlock, chainId or operation;
  - (g) REG-03 may also keep restore unresolved [UNVERIFIED].

  The fixverify-recovery-supply lens lists three minor observations (`P2[1].review.notes`).
- **Other R2 inputs.** The docs workers listed 8 further items (`sources/r2-items-from-docs.md:3-10`). The R2 brief
  assigns items 1 to 4 (and item 7 wording if touched) to AB2, item 6 to C2 and item 5 to F2; item 8 is a note only
  (`sources/REMEDIATION2.md:19-24`, `r2-items-from-docs.md:10`). They are not W6 findings and have no verifier
  verdict.

---

## 5. Pass 2: fixes and their verification

### 5.1 How it was done

- The 27 findings of section 4.4 and four of the documentation items (`sources/r2-items-from-docs.md:3-6`) were split
  into lanes: provider and adapter (AB2), recovery (C2), user interface (UI), release gates (WP6) and owner items.
- Each code lane had an implementation run, a separate review run and a repair run. For AB2, C2 and the external-pools
  lane (EP) a fourth run then reviewed the repairs. That fourth run is the start of pass 3 (section 6).
- All of these agents are AI agents of the same project. Section 1.1 applies to them as well.
- Rule for a fix: a failing test first, with the finding id in the test name. The tests of section 5.2 use the ids as
  they are written there (for example `REG-08: …`). `rg-dev` and `sp-dev` list the same items as `R2-REG-08` and so on.
- The review reports are session files and are not in the repository. The tables below hold their result. A row names
  one test that carries the id; other tests may carry it too (`git grep -n "REG-08" c86102383 -- '*.test.ts*'`).
- Test files are given without the leading `packages/`. Commits can be read with `git show <id>`; all of them are
  ancestors of `0d8d5d3ba`.
- "n/a" and a missing severity column mean that the source gives no severity.

### 5.2 Findings of pass 2 and their status

Provider and adapter:

| ID | Severity | Finding | Status | Test | Commits |
|---|---|---|---|---|---|
| REG-01 | low | `authorize` checked one read of the intent and built the transaction from a second read | fixed | `settlement-railgun/src/remediation-r2.test.ts:92` "REG-01 / FV2-01: an intent object changed while authorize awaits never pays the changed …" | `01d6a70c` |
| FV2-01 | low | Same double read as REG-01, found by another lens | fixed | `settlement-railgun/src/remediation-r2.test.ts:102` "FV2-01 / W6-12: a Proxy intent is read once per field, so it cannot show the review …" | `01d6a70c` |
| FV2-02 | info | `validateIntent` read fields several times | fixed | `settlement-provider/src/remediation-r2.test.ts:123` "FV2-02: a getter cannot pass the check and store another value" | `8cc40e25` |
| FV2-03 | info | An `included` spend stayed `included` after a reorg made its receipt read as reverted | fixed | `settlement-railgun/src/remediation-r2.test.ts:543` "FV2-03: an included spend whose receipt re-reads as reverted (reorg) steps back to …" | `01d6a70c`, `53883c23`; UI `f04d785d` |
| REG-02 | medium | The retry rule was keyed on the raw 0zk string and the submission mode | fixed | `settlement-provider/src/remediation-r2.test.ts:100` "REG-02: self- and relayed-submission of one payment share the key (content encoding v2)" | `8cc40e25`, `01d6a70c` |
| REG-03 | medium | A watched abandoned spend whose nullifiers were spent later had no exit | fixed | `settlement-railgun/src/recovery/remediation-r2.test.ts:522` "REG-03: one note spent and another free, or notes spent by two transactions: the …" | `01d6a70c`, `53883c23`; restore side `34c78edd` |
| REG-04 | medium | `applyReconciliation` could leave a record that no longer opens | fixed | `settlement-provider/src/remediation-r2.test.ts:45` "REG-04: advanceTo with the stored payload records what it was sealed for, over several …" | `8cc40e25`, `01d6a70c`, `53883c23` |
| REG-04b | medium | `release` moved the version without a new seal | fixed | `settlement-provider/src/remediation-r2.test.ts:64` "REG-04b: release keeps the payload readable, also after a kept multi-step move" | `8cc40e25`, `01d6a70c`, `53883c23` |
| REG-05 | low | Reconcile without a hash ignored the recorded bound hash | fixed | `settlement-railgun/src/remediation-r2.test.ts:497` "REG-05: an included deposit and an included spend confirm without a hash, also past the …" | `01d6a70c`, `2e4af6e6`, `53883c23` |
| REG-06 | low | The first Shield log with the same note key was taken, bound or not | fixed | `settlement-railgun/src/remediation-r2.test.ts:563` "REG-06: the reconcile without a hash skips unbound shields and finds the own one" | `01d6a70c`, `53883c23` |
| REG-07 | low | The known-answer test was not tied to the verifier used for spends | fixed | `settlement-railgun/src/remediation-r2.test.ts:166` "REG-07: a verifier, seal or approval swapped on the options object after construction …" | `01d6a70c` |
| REG-08 | medium | An unsent deposit older than the log window could never be abandoned | fixed, policy open (OD-14) | `settlement-provider/src/remediation-r2.test.ts:142` "REG-08: searchIncomplete is recorded for deposits and refused for spends, reverted …" | `8cc40e25`, `01d6a70c`, `53883c23` |
| REG-08b | low | A dense log chunk made abandon and reconcile throw | fixed | `settlement-railgun/src/remediation-r2.test.ts:641` "REG-08b: a chunk with more than 10,000 logs is split; reconcile and abandon still work" | `01d6a70c`, `53883c23` |
| REG-09 | low | An identical repeat payment was refused with no way on | fixed, policy open (OD-14) | `settlement-provider/src/remediation-r2.test.ts:111` "REG-09: repeatAcknowledged passes a confirmed record only, never one in progress or …" | `8cc40e25`, `01d6a70c`; UI `debee127` |
| REG-4 | low | The documented export pattern could erase the evidence of a lost journal | fixed | `settlement-railgun/src/recovery/remediation-r2.test.ts:276` "REG-4: journal wiped, deposit made and confirmed, inventory re-exported: the in-flight …" | `ff334ec9`, `01d6a70c` |

Recovery and view model:

| ID | Severity | Finding | Status | Test | Commits |
|---|---|---|---|---|---|
| FV-01 | info | Any well-formed bytes were taken as a backup confirmation, with no default maximum age | fixed for the age (default 90 days); the bytes stay a statement, not a proof | `settlement-railgun/src/recovery/remediation-r2.test.ts:63` "FV-01 / REG-3: decoded bytes with confirmedAt 1 no longer pass the gate without a policy" | `4b4ce318` |
| REG-3 | info | Same function as FV-01 | fixed as FV-01 | `settlement-railgun/src/ui-model-r2-recovery.test.ts:624` "REG-3: current, missing and impossible times" | `4b4ce318` |
| REG-1 | info | An own landed spend that could not be bound was called a conflict | fixed | `settlement-railgun/src/recovery/remediation-r2.test.ts:105` "REG-1: an inventory without txKeccak whose recorded transaction spent the notes is …" | `7fee2672` |
| REG-2 | low | After a real journal loss spending stayed blocked for good while the view reported success | fixed; accepting a loss does not open spends again without an owner policy (OD-18) | `settlement-railgun/src/recovery/remediation-r2.test.ts:241` "REG-2: a lost journal, a short journal and a stale inventory have distinct details" | `7aa787ea`, `ebe45898`; UI `b41a433a`, `aa140c5a` |
| REG-5 | low | The scan lower-bound check refused a receive-only wallet for good | fixed | `settlement-railgun/src/recovery/remediation-r2.test.ts:215` "REG-5: a receive-only wallet scanned from its creation block is refused with …" | `7aa787ea` |
| REG-INFO-3 | info | Restore sessions written before R1 were replayed | fixed | `settlement-railgun/src/recovery/remediation-r2.test.ts:165` "REG-INFO-3: the stale confirmation is not replayed; the restore scans and reconciles …" | `ae9b8749` |
| REG-INFO-2 | info | The view model shows what the caller says about the runtime and the approval | documented; the provider still refuses without a bound approval | `settlement-railgun/src/ui-model-r2.test.ts:534` "REG-INFO-2: a forged activation makes the entry selectable, but the provider still …" | `debee127` |

Release gates, owner items and harness:

| ID | Severity | Finding | Status | Test | Commits |
|---|---|---|---|---|---|
| FV-02 | info | The lean build guard did not know `settlement-*`; no list of stopped products | fixed | `apps/web/scripts/localBuildProfile.test.mjs`, `scripts/tests/release-paused-exclusions.test.mjs`, `apps/web/src/scanBundle.test.ts` (names with `RT-G01`, `WP6-V1`) | `00f921a1`, `8823b530`, `e04b228a`, `6071c5f9`, `50b220c9`, `b7133f96` |
| FV-03 | low | W6-CRYPTO-05 and W6S-03 were labelled accepted, but the owner has accepted nothing | **OPEN** until OD-09 is decided. ADR-0032 is Proposed, not accepted. The `THIRD_PARTY.md` part is closed | none; `node docs/tools/third-party-table.mjs --check` passes | `630642d8` (text of the ADR only) |
| FV2-04 | info | The owner documents described older code | corrected on this branch by the author of the documents, and confirmed by the review in section 6.6 | none; every cited `path:line` was checked to exist | this branch |
| FV-04 | info | The decision register described the state before R1 and cited scratch paths | corrected on this branch by the author of the documents, and confirmed by the review in section 6.6 | none | this branch |
| REG-INFO-1 | info | Two harness check labels promise more than the checks do | fixed after `0d8d5d3ba` (section 8.2) | `tools/railgun-qualification/test/port.unit.test.mjs` "V3T-2: …"; port E2E 80 of 80 on `0497a5010` | `7b7ef0388`, `965c19be5` |

Documentation items 1 to 4 of `sources/r2-items-from-docs.md`:

| ID | Finding | Status | Test | Commits |
|---|---|---|---|---|
| DOC-1 | The provenance text named only `36bcf5ed` | fixed | `settlement-railgun/src/remediation-r2.test.ts:1131` "DOC-1: the descriptor says what the 36bcf5ed reference covers and names the deployment …" | `01d6a70c` |
| DOC-2 | The fee was labelled with a block later than the one it was read at | fixed | `settlement-railgun/src/remediation-r2.test.ts:1137` "DOC-2: the block a fee is labelled with is never later than the block the fee was read …" | `01d6a70c` |
| DOC-3 | The disclosure of what the RPC provider learns before submission was not complete | fixed | `settlement-railgun/src/remediation-r2.test.ts:1151` "DOC-3: the RPC provider is listed with everything it learns before submission" | `01d6a70c` |
| DOC-4 | The payee of a self-submitted transfer can learn the public address of the payer | fixed | `settlement-railgun/src/remediation-r2.test.ts:1162` "DOC-4: the payee of a self-submitted private transfer can learn the payer public address" | `01d6a70c`; UI `debee127` |

The other four items of that file: item 5 is UI-V2-09 (section 6.4). Item 6 is corrected in `rec-readme`
(`25579718`). Item 7 stays a residual: the package does not measure the artifact digests itself (section 7). Item 8 was
a note about CI, not a finding.

### 5.3 Findings of the review of the R2 fixes

Provider and adapter (tests carry `AB2-NEW-…`):

| ID | Severity | Finding | Status | Test | Commits |
|---|---|---|---|---|---|
| AB2-NEW-01 | medium | A Shield log whose transaction could not be read was treated as absent, so a second deposit was possible | fixed | `settlement-railgun/src/remediation-r2.test.ts:682` "AB2-NEW-01: the own Shield log is on chain but its transaction cannot be read: null …" | `53883c23` |
| AB2-NEW-02 | medium | Logs that were read were thrown away when the search could not finish | fixed | `settlement-railgun/src/remediation-r2.test.ts:771` "AB2-NEW-02 / REG-08: an own shield that was read confirms and refuses the acknowledged …" | `53883c23` |
| AB2-NEW-03 | low | A submitted record that does not open had no exit | fixed | `settlement-provider/src/remediation-r2.test.ts:159` "AB2-NEW-03: replacePayload keeps state, flags and tag, drops the old context and writes …" | `7f4f23d4`, `53883c23` |
| AB2-NEW-04 | low | Records moved by R1 code did not open after a later write | fixed | `settlement-railgun/src/remediation-r2.test.ts:990` "AB2-NEW-04: an R1 move followed by an R2 advanceTo or release still opens" | `53883c23` |
| AB2-NEW-05 | low | One missing receipt erased the recorded hash | fixed | `settlement-railgun/src/remediation-r2.test.ts:1021` "AB2-NEW-05: an included deposit or spend keeps its hash when a lagging node returns no …" | `53883c23` |
| AB2-NEW-06 | info | A retry is not matched with an attempt abandoned under content encoding v1 | documented residual (`sp-dev`, `rg-dev`); no such journal is known | none | `25b336b9` |
| AB2-NEW-07 | low | A deposit that landed through a wrapper was skipped as foreign | fixed | `settlement-provider/src/remediation-r2.test.ts:149` "AB2-NEW-07: matchingDeposit is recorded for deposits and refused for spends, reverted …" | `7f4f23d4`, `53883c23` |
| AB2-NEW-08 | info | The recovery README example did not pass `previous` | documented, then corrected in `rec-readme` | none | `25579718` |
| AB2-NEW-09 | info | The same deposit sent twice: the reverted copy decided the result | fixed | `settlement-railgun/src/remediation-r2.test.ts:1071` "AB2-NEW-09: the landed copy is preferred over the hash of the reverted one; without one …" | `53883c23` |

Recovery:

| ID | Severity | Finding | Status | Test | Commits |
|---|---|---|---|---|---|
| RV-C2-01 | medium | A second loss after an accepted loss made the restore throw | fixed | `settlement-railgun/src/recovery/remediation-r2.test.ts:649` "RV-C2-01: more accepted intents than new records: the restore answers, the inventory …" | `feb0d856` |
| RV-C2-02 | medium | The next inventory could lose evidence that the previous one had | fixed | `settlement-railgun/src/recovery/remediation-r2.test.ts:677` "RV-C2-02: a record exported without evidence (unreadable payload) keeps the known …" | `a03dacb4`, `feb0d856` |
| RV-C2-03 | low | The wait before accepting a loss could be skipped | fixed | `settlement-railgun/src/recovery/remediation-r2.test.ts:730` "RV-C2-03: a journal that was only unreadable once clears the record of its loss" | `feb0d856` |
| RV-C2-04 | low | A payment with a successful receipt could be given up | fixed | `settlement-railgun/src/recovery/remediation-r2.test.ts:836` "RV-C2-04: the acknowledgement does not abandon it, and the report says what is missing" | `feb0d856` |
| RV-C2-05 | low | The merge of two lanes broke the type check of a test | fixed | none; `npm run typecheck -w @ghostpay/settlement-railgun` | `a03dacb4` |
| RV-C2-06 | low | A retry confirmed between two exports was not kept | documented residual, then closed by C2V2-04 | `settlement-railgun/src/recovery/remediation-r2.test.ts:898` "RV-C2-06: a confirmed record passed with the intents is kept, and the restore then …" | `a03dacb4`, `95029bde` |
| RV-C2-07 | low | A loss could be accepted where no full scan is possible | fixed | `settlement-railgun/src/recovery/remediation-r2.test.ts:921` "RV-C2-07: a chain without a known deployment block refuses the acceptance and leaves …" | `feb0d856` |
| RV-C2-08 | low | Activity blocks could shrink | fixed | `settlement-railgun/src/recovery/remediation-r2.test.ts:948` "RV-C2-08: a received note below the recorded first activity lowers it, whatever the …" | `a03dacb4` |
| RV-C2-09 | low | A missing `everSubmitted` was read as fine | fixed | `settlement-railgun/src/recovery/remediation-r2.test.ts:990` "RV-C2-09: a view without everSubmitted is refused; with it, a submitted intent that …" | `a03dacb4` |
| RV-C2-10 | low | An accepted intent that the live journal holds stayed on the accepted list | fixed | `settlement-railgun/src/recovery/remediation-r2.test.ts:1007` "RV-C2-10: the export follows the journal and takes the intent off the accepted list" | `a03dacb4` |
| RV-C2-11 | low | An old result was replayed after the journal came back | fixed | `settlement-railgun/src/recovery/remediation-r2.test.ts:1024` "RV-C2-11: the payment that landed meanwhile is confirmed, and the next inventory says so" | `feb0d856` |
| RV-C2-12 | info | The one-read copy was shallow | fixed | `settlement-railgun/src/recovery/remediation-r2.test.ts:614` "RV-C2-12: nested deployment tables, journal entries and intents are read once too" | `a03dacb4` |
| RV-C2-13 | info | Six mutants survived the tests | fixed: three tests added | `settlement-railgun/src/recovery/remediation-r2.test.ts:1015` "RV-C2-13: an accepted intent that the new journal shows as never submitted is a new loss" | `a03dacb4`, `feb0d856` |

### 5.4 External-pools lane

The packages `external-pools` and `external-pools-railgun` were brought in from two older branches (`452a32e1` from
`c87270bc`, `2912fd27` from `0ebf45e1`) and reviewed. The code of `external-pools-privacypools` was not changed.

First review (the source gives no severity):

| ID | Finding | Status | Test | Commits |
|---|---|---|---|---|
| EP-RG-R01 | SDK transactions were read again after the check | fixed | `external-pools-railgun/src/ep-review.test.ts:52` "EP-RG-R01: the checked shield bytes are the bytes handed out, even if the SDK object …" | `1c2388e2` |
| EP-RG-R02 | A REDIRECT unshield was accepted | fixed | `external-pools-railgun/src/ep-review.test.ts:98` "EP-RG-R02: a REDIRECT unshield is refused, because the proof then binds msg.sender and …" | `1c2388e2` |
| EP-RG-R03 | An extra private transaction was accepted | fixed | `external-pools-railgun/src/ep-review.test.ts:102` "EP-RG-R03: an extra private transaction next to the unshield is refused" | `1c2388e2` |
| EP-RG-R04 | Token sub id, relay adapt target and non-canonical calldata were accepted | fixed | `external-pools-railgun/src/ep-review.test.ts:106` "EP-RG-R04: token sub id, relay adapt target and non-canonical calldata are refused" | `1c2388e2` |
| EP-RG-R05 | The PPOI status failed open | fixed after EP-V03 | `external-pools-railgun/src/ep-review.test.ts:219` "EP-RG-R05: only a valid status is submitted" | `1c2388e2`, `90ef5c25` |
| EP-RG-R06 | `prepareEntry` trusted the quote for code hash and fee | fixed | `external-pools-railgun/src/ep-review.test.ts:295` "EP-RG-R06: prepareEntry re-reads the code hash and the fee instead of trusting the quote" | `1c2388e2` |
| EP-RG-R07 | Letter case of an address could block an exit | fixed | `external-pools-railgun/src/ep-review.test.ts:373` "EP-RG-R07: the emergency exit works for a depositor address stored without its checksum" | `1c2388e2` |
| EP-RG-R08 | The hand-over to a broadcaster counted as an exit | fixed after EP-V04 | `external-pools-railgun/src/ep-review.test.ts:391` "EP-RG-R08: handing the unshield to a broadcaster is not an exit: the note is `exiting` …" | `1c2388e2`, `90ef5c25` |
| EP-RG-R09 | A mined shield was lost when a wallet call failed | fixed after EP-V02 | `external-pools-railgun/src/ep-review.test.ts:660` "EP-RG-R09: a mined shield is recorded as pending when the wallet cannot be asked" | `1c2388e2`, `90ef5c25` |
| EP-RG-R10 | SDK and RPC error text crossed the adapter | fixed after EP-V05 | `external-pools-railgun/src/ep-review.test.ts:679` "EP-RG-R10: SDK and RPC error text never crosses the adapter" | `1c2388e2`, `90ef5c25` |
| EP-RG-R11 | A receipt that does not add up was accepted | fixed | `external-pools-railgun/src/ep-review.test.ts:781` "EP-RG-R11: a receipt that does not add up to the requested amount is refused" | `1c2388e2` |
| EP-RG-R12 | A rescan had no limit | fixed after EP-V05 and EP-V08 | `external-pools-railgun/src/ep-review.test.ts:788` "EP-RG-R12: an endless scan stops instead of exhausting memory, and the SDK iterator is …" | `1c2388e2`, `90ef5c25` |
| EP-RG-R13 | Fee limits could change after construction | fixed | `external-pools-railgun/src/ep-review.test.ts:813` "EP-RG-R13: fee caps cannot be changed through the options object after construction" | `1c2388e2` |
| EP-RG-R14 | Malformed signatures and keys were not refused early | fixed | `external-pools-railgun/src/ep-review.test.ts:175` "EP-RG-R14: malformed signatures, shield keys and wallet records are refused before a …" | `1c2388e2` |
| EP-RG-R15 | A rescan marked every unspent shield confirmed | fixed after EP-V01 | `external-pools-railgun/src/ep-review.test.ts:821` "EP-RG-R15: a rescan marks a shield below the confirmation depth as pending, and keeps …" | `1c2388e2`, `90ef5c25` |
| EP-R20 | A stored note never moved forward on a rescan | fixed after EP-V01, EP-V06 and EP-V13 | `external-pools/src/ep-review.test.ts:75` "EP-R20: a rescan moves a stored note forward" | `2b39e2cb`, `4abae824` |
| EP-R21 | Raw scan errors were stored | fixed after EP-V09 | `external-pools/src/ep-review.test.ts:515` "EP-R21: secrets and endpoints in a scan error do not reach the report" | `2b39e2cb`, `4abae824` |
| EP-R22 | The planner read transactions again after the check | fixed | `external-pools/src/ep-review.test.ts:611` "EP-R22: the plan carries the transaction fields that were checked" | `2b39e2cb` |
| EP-R23 | Hostile arrays could throw or loop | fixed | `external-pools/src/ep-review.test.ts:690` "EP-R23: hostile arrays are refused with a reason instead of a throw or an endless loop" | `2b39e2cb` |
| EP-R24 | A state with hashes that contradict its phase was accepted | fixed | `external-pools/src/ep-review.test.ts:744` "EP-R24: a stored state whose hashes contradict its phase is refused" | `2b39e2cb` |
| EP-R25 | Refused requests could be marked as retryable | fixed after EP-V07 | `external-pools/src/ep-review.test.ts:776` "EP-R25: a refused or reverted request is never marked as retryable because of digits or …" | `2b39e2cb`, `4abae824` |
| EP-R26 | Redaction missed quoted and multi-word secrets | fixed after EP-V09; best effort | `external-pools/src/ep-review.test.ts:792` "EP-R26: quoted, multi-word and bearer secrets are removed from diagnostic text" | `2b39e2cb`, `4abae824` |
| EP-R27 | An async signature check left an unhandled rejection | fixed | `external-pools/src/ep-review.test.ts:716` "EP-R27: an async signature check is refused and leaves no unhandled rejection" | `2b39e2cb` |

Review of those fixes:

| ID | Severity | Finding | Status | Test | Commits |
|---|---|---|---|---|---|
| EP-V01 | medium | A rescan moved a note to a final state from an event without depth | fixed | `external-pools-railgun/src/ep-review.test.ts:829` "EP-V01 (EP-RG-R15): a spent shield is final only with a known spend block that is deep …" | `4abae824`, `90ef5c25` |
| EP-V02 | low | A wallet call that never answers held back the record of a mined shield | fixed | `external-pools-railgun/src/ep-review.test.ts:572` "EP-V02 (EP-RG-R09): a wallet that never answers does not hold back the record of a …" | `90ef5c25` |
| EP-V03 | medium | The PPOI gate was still partly open (`unsupported`, stale status) | fixed | `external-pools-railgun/src/ep-review.test.ts:234` "EP-V03: the status is read again before the proof and before the hand-over" | `90ef5c25` |
| EP-V04 | low | One note could be handed over several times | fixed | `external-pools-railgun/src/ep-review.test.ts:408` "EP-V04: one note is handed over once, also when the caller calls twice or keeps the old …" | `90ef5c25` |
| EP-V05 | low | Error text could leak, and a rescan could hang, through the SDK iterator | fixed | `external-pools-railgun/src/ep-review.test.ts:703` "EP-V05 (EP-RG-R10): SDK objects with throwing getters or missing fields give a fixed …" | `90ef5c25` |
| EP-V06 | medium | With two equal notes the wrong one was marked as spent | fixed after EP-W01 | `external-pools-railgun/src/ep-review.test.ts:591` "EP-V06: after the wallet spent the coin of an equal note, the money that is left can …" | `4abae824`, `90ef5c25` |
| EP-V07 | low | The HTTP status won over a refusal | fixed | `external-pools/src/ep-review.test.ts:806` "EP-V07 (EP-R25): a refusal wins over the HTTP status and over words in the text" | `4abae824` |
| EP-V08 | low | A wallet with many rows could never be recovered | fixed | `external-pools-railgun/src/ep-review.test.ts:759` "EP-V08: shields of other senders do not use up the limit, and notes found before it are …" | `4abae824`, `90ef5c25` |
| EP-V09 | low | Redaction missed wallet phrases in other shapes | fixed; best effort | `external-pools/src/ep-review.test.ts:504` "EP-V09 (EP-R21): foreign error text is replaced by a fixed message" | `4abae824` |
| EP-V10 | low | A truthy value that is not a boolean passed the custody check | fixed | `external-pools/src/ep-review.test.ts:711` "EP-V10: anything but an absent or false private-key relay is a custody violation" | `4abae824` |
| EP-V11 | low | A request could change while a prompt was open | fixed | `external-pools-railgun/src/ep-review.test.ts:312` "EP-V11: a request that changes while the signer prompt or an RPC call is open has no …" | `90ef5c25` |
| EP-V12 | low | The plan carried the live quote object | fixed | `external-pools/src/ep-review.test.ts:623` "EP-V12: the plan carries the quote that was checked, and later changes of the live …" | `4abae824` |
| EP-V13 | info | A scan that contradicts a stored note was silent | (a) fixed, (b) documented residual: no event for a reverted request | `external-pools/src/ep-review.test.ts:89` "EP-V13: a scan that contradicts a stored note is reported and keeps deposits blocked" | `4abae824` |

---

## 6. Pass 3

Pass 3 is the review of the repairs of section 5, and the reviews of the new work packages of wave 2.

### 6.1 Provider, adapter and recovery

| ID | Severity | Finding | Status | Test | Commits |
|---|---|---|---|---|---|
| AB2-R3-01 | low | A repaired record trusted the creation block too much, so a deposit could look absent | fixed after R3SR-V2-01 | `settlement-railgun/src/remediation-r3.test.ts:27` "AB2-R3-01: a creation block after the first activity does not hide the deposit" | `aef71d55`, `8d12a932` |
| AB2-R3-02 | low | A repaired spend whose notes were spent had no exit | fixed: an acknowledged end that says it may already be paid | `settlement-provider/src/remediation-r3.test.ts:21` "AB2-R3-02: it can be abandoned at the depth of that transaction, the evidence says that …" | `82a9e626`, `397f8ef7`, `8c5374a5` |
| AB2-R3-03 | low | The hash of a reverted foreign copy was kept, so reconcile looped | fixed after R3SR-V2-05 | `settlement-railgun/src/remediation-r3.test.ts:70` "AB2-R3-03: reconcile offers the abandon and the abandon works, with and without a …" | `196f7ea3`, `8d12a932` |
| AB2-R3-04 | low | An RPC without `eth_getLogs` made reconcile of a reverted deposit fail | fixed | `settlement-railgun/src/remediation-r3.test.ts:99` "AB2-R3-04: an RPC without eth_getLogs gives "not searched", not an error, and the …" | `09e2b659` |
| AB2-R3-05 | low | The text for a matching deposit said the opposite of what was found | fixed | `settlement-railgun/src/ui-model-r2.test.ts:67` "AB2-R3-05: matchingDeposit has its own text: it is most likely this deposit" | `f04d785d` |
| AB2-R3-06 | info | The log budget was spent on the wrong end after a repair | fixed after R3SR-V2-02 | `settlement-railgun/src/remediation-r3.test.ts:146` "AB2-R3-06: a whole window is read from an RPC that answers 500 blocks at most" | `39de2bc4`, `8d12a932` |
| AB2-R3-07 | info | A mutant of the second-copy branch survived | fixed: test added | `settlement-railgun/src/remediation-r3.test.ts:113` "AB2-R3-07 (control): a landed copy that was read from the logs but has no receipt keeps …" | `09e2b659` |
| AB2-R3-08 | info | A second copy of a reverted deposit that is still in the mempool can land after the record is `failed` | documented residual (OD-14) | none | none |

| ID | Severity | Finding | Status | Test | Commits |
|---|---|---|---|---|---|
| C2V2-01 | low | An accepted loss gave up a payment that the journal, once back, shows as never submitted | fixed | `settlement-railgun/src/recovery/remediation-r3.test.ts:205` "C2V2-01: accept, journal back, restore, gate: the write-ahead rule applies again" | `75b2f820` |
| C2V2-02 | low | Activity below the creation block was forgotten while the first block was unknown | fixed | `settlement-railgun/src/recovery/remediation-r3.test.ts:264` "C2V2-02: two exports: notes at block 70 from a late scan, then own activity at 150" | `742e8f24` |
| C2V2-03 | low | A stored restore result was replayed for another journal state | fixed | `settlement-railgun/src/recovery/remediation-r3.test.ts:303` "C2V2-03: a spend given up as notes-spent-elsewhere is judged again once the journal is …" | `dfb797e9`, `e57a959b` |
| C2V2-04 | low | After an accepted loss a confirmed retry was not exported | fixed | `settlement-railgun/src/remediation-r3.test.ts:392` "C2V2-04: a retry confirmed between two exports is exported, and a restore can then …" | `95029bde` |
| C2V2-05 | low | A landed deposit could be given up when nobody looked for its note | fixed | `settlement-railgun/src/recovery/remediation-r3.test.ts:374` "C2V2-05: without the Shield lookup a deposit stays unresolved and the detail names the …" | `7dfd3ab9`, `0fdbefe4` |
| C2V2-06 | info | The wait before accepting a loss restarts only if a restore or an export saw the journal in between | documented residual (`rec-readme`, OD-18) | none | none |
| C2V2-07 | info | Two repaired conditions had no test | fixed: tests added | `settlement-railgun/src/recovery/remediation-r3.test.ts:423` "C2V2-07: one chain without a deployment block is enough to refuse the acceptance" | `7dfd3ab9` |

The lane that fixed them also added a model fuzz (`packages/settlement-railgun/src/model.fuzz.test.ts`). It runs 18
known histories and then 600 random ones of pay, land, lose and restore (`:56`, `:60`, count `:13`).

Review of those fixes:

| ID | Severity | Finding | Status | Test | Commits |
|---|---|---|---|---|---|
| R3SR-V2-01 | low | AB2-R3-01 was closed only in part | fixed | `settlement-railgun/src/remediation-r3.test.ts:453` "R3SR-V2-01: an included payment above the creation block does not prove that block …" | `8d12a932` |
| R3SR-V2-02 | low | An RPC that refuses some calls at random shrank the search | fixed | `settlement-railgun/src/remediation-r3.test.ts:513` "R3SR-V2-02: the covered share stays at least as large as with the search before …" | `8d12a932`, `b1e50b2e` |
| R3SR-V2-03 | info | The model fuzz did not detect some undone fixes; a reverted deposit was called failed without a search | fixed | `settlement-railgun/src/recovery/remediation-r3.test.ts:546` "R3SR-V2-03: it is not reported as failed, because nobody looked for a second copy" | `b81dd4e2`, `2821682f` |
| R3SR-V2-04 | info | Four conditions had no test | fixed: tests added | `settlement-railgun/src/recovery/remediation-r3.test.ts:447` "R3SR-V2-04 (control): a payment that the inventory saw as submitted gets no mark from …" | `8d12a932`, `3bd3e91e` |
| R3SR-V2-05 | info | Two edges of the AB2-R3-03 fix: a revert that is not final, and a hash given by the caller | fixed | `settlement-railgun/src/remediation-r3.test.ts:615` "R3SR-V2-05: a revert that is not final keeps the hash, offers no abandon, and the copy …" | `8d12a932`, `b1e50b2e` |
| R3SR-V2-06 | info | A payment already seen included was not bound after a journal loss | fixed | `settlement-railgun/src/recovery/remediation-r3.test.ts:505` "R3SR-V2-06: the recorded transaction with its block still counts as this payment after …" | `3bd3e91e` |

### 6.2 External pools

`EP-W` is the review of the `EP-V` fixes. `EP-X` is the review of the `EP-W` fixes.

| ID | Severity | Finding | Status | Test | Commits |
|---|---|---|---|---|---|
| EP-W01 | medium | With equal notes a partial scan could undo the settlement of EP-V06 | fixed | `external-pools-railgun/src/ep-review.test.ts:620` "EP-W01 EP-W02: a swap survives an interrupted scan, a scan of one address and a note …" | `2fdf3454`, `18e8ef40` |
| EP-W02 | low | The same with a note that was never recorded | fixed | `external-pools/src/ep-review.test.ts:303` "EP-W02: an unknown note whose coin was spent does not keep the exiting note open" | `2fdf3454`, `18e8ef40` |
| EP-W03 | low | A self-sent exit was still possible next to a broadcaster exit of the same note | fixed | `external-pools-railgun/src/ep-review.test.ts:463` "EP-W03: a self-sent exit is refused for a note that is not confirmed, and the emergency …" | `18e8ef40` |
| EP-W04 | info | A text said that the settlement UI has no word for `unsupported`; it has | fixed (text) | none | `a82a0ef7` |
| EP-W05 | low | The message for the one-time address was signed without a check | fixed | `external-pools-railgun/src/ep-review.test.ts:207` "EP-W05: only the exact message of the pinned SDK reaches the signer of the one-time …" | `18e8ef40` |
| EP-W06 | info | Invisible characters hid a secret from the redaction | fixed; best effort | `external-pools/src/ep-review.test.ts:844` "EP-W06: invisible characters and long runs of whitespace do not hide a secret from the …" | `d97647c5` |
| EP-W07 | info | An exit paid with smaller coins leaves its note `exiting` | documented, then closed for normal exits by EP-X04 | `external-pools/src/ep-review.test.ts:292` "EP-W07: known limit: an exit that is paid with coins of other amounts leaves its note …" | `a82a0ef7`, `ecab9d1d` |
| EP-X01 | low | A partial scan took back the report of a left coin | fixed | `external-pools/src/ep-review.test.ts:327` "EP-X01: only a scan that can decide the amount again takes back the report of a left …" | `6a40344c` |
| EP-X02 | low | The key of a finished note could be purged while its coin was unspent | fixed | `external-pools/src/ep-review.test.ts:382` "EP-X02: the key of a finished note is kept while its amount still has a coin" | `6a40344c` |
| EP-X03 | low | A declined self-sent exit left the note `exiting` | fixed for a declined prompt; a reverted one stays open by design | `external-pools-railgun/src/ep-review.test.ts:532` "EP-X03: a self-sent exit that the user declined can be made again, and any other …" | `6a40344c` |
| EP-X04 | low | The text about how the engine picks coins was wrong | fixed: an exit that uses other coins is refused | `external-pools-railgun/src/ep-review.test.ts:136` "EP-X04: an exit that spends other coins than one of the note amount is refused, and the …" | `ecab9d1d` |
| EP-X05 | info | The life of a self quote was not limited | fixed | `external-pools-railgun/src/ep-review.test.ts:463` "EP-W03: …" (carries the EP-X05 values) | `ecab9d1d` |
| EP-X06 | info | An invisible character inside an endpoint saved the secret next to it | fixed; best effort | `external-pools/src/ep-review.test.ts:867` "EP-X06: an invisible character inside an endpoint, a name or a value does not save the …" | `6a40344c` |
| EP-X07 | low | An open exit could stay open without any sign | fixed | `external-pools/src/ep-review.test.ts:440` "EP-X07: a store that cannot list the notes is reported, and nothing is scanned or …" | `6a40344c` |

### 6.3 New work packages

Runtime protocol and client (`packages/settlement-railgun/src/runtime`):

| ID | Severity | Finding | Status | Test | Commits |
|---|---|---|---|---|---|
| WP1-R1 | medium | A scan that ended early did not wait for its running checkpoint | fixed | `settlement-railgun/src/runtime/client.test.ts:591` "WP1-R1: %s in a scan starts no further checkpoint and waits for the one that runs" | `63028e44` |
| WP1-R2 | low | The reply with the verification key accepted any JSON text | fixed | `settlement-railgun/src/runtime/protocol.test.ts:176` "WP1-R2: a real key passes, also as an indented file and with the most points" | `b95d385a`, `4c749a3c` |
| WP1-R3 | low | Depth, buffer and list limits had no test that would fail | fixed: tests added | `settlement-railgun/src/runtime/protocol.test.ts:123` "WP1-R3 RT-P04: %s: depth 6 passes the copy step, depth 7 does not" | `b95d385a` |
| WP1-R4 | low | The number of keys per object had no limit | fixed | `settlement-railgun/src/runtime/protocol.test.ts:140` "WP1-R4: an object with too many keys is refused before one of its values is read" | `b95d385a` |
| WP1-R5 | low | `wipe` could end a worker that was started after it | fixed | `settlement-railgun/src/runtime/client.test.ts:329` "WP1-R5: every listener sees the changes in the same order, also when one of them starts …" | `63028e44` |
| WP1-R6 | low | A checkpoint write that hangs ignored the abort | fixed | `settlement-railgun/src/runtime/client.test.ts:621` "WP1-R6: %s after the answer ends the wait for a checkpoint that hangs, after its time …" | `63028e44` |
| WP1-R7 | low | A pooled Node Buffer was handed over whole | fixed | `settlement-railgun/src/runtime/client.test.ts:179` "WP1-R7: seed words and a store key in a pooled Node Buffer are copied, and the rest of …" | `63028e44` |
| WP1-R8 | low | A checksummed proxy address failed the start | fixed | `settlement-railgun/src/runtime/client.test.ts:197` "WP1-R8: a checksummed proxy is sent in lowercase" | `63028e44` |
| WP1-R9 | info | The queue had no limit | fixed: at most 32 calls wait | `settlement-railgun/src/runtime/client.test.ts:120` "WP1-R9: at most 32 calls wait, one more is refused with busy and the runtime stays …" | `63028e44` |
| WP1-R10 | info | A stopped `wallet.create` can leave a stored wallet nobody has seen | documented residual: wipe is the only way on | none | none |

Isolated runtime (`tools/railgun-runtime`):

| ID | Severity | Finding | Status | Test | Commits |
|---|---|---|---|---|---|
| WP2-V01 | medium | The scan rules had a test only for an empty store | fixed | `tools/railgun-runtime/test/runtime.browser.test.mjs:381` "RT-W06 WP2-V01: a store that was synced before does not take a failing scan for a …" | `d307cdb0` |
| WP2-V02 | low | The policy self-check did not see a wider `script-src` | fixed: the text of the enforced policy is compared | `tools/railgun-runtime/test/guards.test.mjs:111` "RT-W02 WP2-V02 policy: only the agreed policy counts, in any order, with or without …" | `0ab55d82` |
| WP2-V03 | low | An empty log answer was taken as a complete scan | fixed: the scan is compared with the contract | `tools/railgun-runtime/test/runtime.browser.test.mjs:435` "RT-W06 WP2-V03: a log answer that is too short is refused, and an honest answer repairs …" | `d307cdb0` |
| WP2-V04 | low | A reload during a proof locked the next start out | fixed: the start waits up to 6 s for the lock | `tools/railgun-runtime/test/runtime.browser.test.mjs:522` "RT-W08 WP2-V04: a reload in the middle of a proof does not lock the next start out" | `d307cdb0` |
| WP2-V05 | low | The README said the recovery words never enter the app page | fixed (text) | none | `3586e2d5` |
| WP2-V06 | low | One indexer address was still in the bundle | fixed | `tools/railgun-runtime/test/build.test.mjs` (RT-B03) | `b21f4d40` |
| WP2-V07 | info | A key for another curve ended the runtime | fixed: such a proof is not valid | `tools/railgun-runtime/test/prover.test.mjs:12` "WP2-V07 prover: a key for another curve or protocol is not valid, and snarkjs does not …" | `b21f4d40` |

App storage (`apps/web/src/features/railgun/storage`):

| ID | Severity | Finding | Status | Test | Commits |
|---|---|---|---|---|---|
| WP3-V1 | medium | The vault could be made current by a restore that took the old journal as complete | fixed | `apps/web/src/features/railgun/storage/recovery.test.ts:105` "WP3-V1 T18: after a ${kind} a restore that takes the old journal as complete does not …" | `a2789290` |
| WP3-V2 | medium | After a backup import a repeated payment gave no warning | fixed | `apps/web/src/features/railgun/storage/backup-file.test.ts:201` "WP3-V2: a vault whose tag key was already given out takes no backup, because its …" | `a2789290` |
| WP3-V3 | low | A rolled-back vault still recorded new payments | fixed | `apps/web/src/features/railgun/storage/vault.test.ts:450` "WP3-V3: a vault of unknown age records no new payment, but still reconciles the old …" | `a2789290` |
| WP3-V4 | low | A full localStorage made the vault unusable after a reload | fixed | `apps/web/src/features/railgun/storage/vault.test.ts:413` "WP3-V4: a vault whose anchor cannot be repaired opens for reading and for a backup, and …" | `a2789290` |
| WP3-V5 | low | A tab that does not answer made every later open hang | fixed | `apps/web/src/features/railgun/storage/idb.test.ts:133` "WP3-V5: an open that waits for a blocked delete ends as unavailable, and its late …" | `01a542b8` |
| WP3-V6 | low | Deleting all data waits for the runtime store and gives up after 5 s | documented residual: stop the runtime first | none | `a2789290` |
| WP3-V7 | low | Four mutants survived the storage tests | fixed: tests added | `apps/web/src/features/railgun/storage/idb.test.ts:96` "WP3-V7 T8: one different byte in the iv is a conflict" | `01a542b8`, `a2789290` |
| WP3-V8 | info | A copy from right after the creation opened without a warning | fixed | `apps/web/src/features/railgun/storage/vault.test.ts:407` "WP3-V8: a create that fails leaves neither an anchor nor a vault" | `a2789290`, `56be0824` |
| WP3-V9 | low | A proposed text promised too much about backups | fixed (text in `apps/web/DEVIATIONS.md:302`) | none | `0d8d5d3b` |
| WP3-V10 | info | The length rule at unlock used the raw text | fixed | `apps/web/src/features/railgun/storage/backup-file.test.ts:137` "WP3-V10: a file opens with another spelling of its passphrase" | `7bf5260e` |
| WP3-V11 | info | A record was read twice while it was written | fixed | `apps/web/src/features/railgun/storage/vault.test.ts:693` "WP3-V11: a record is read once: what is stored, what is read back and its key are the …" | `a2789290` |

Payment request (`packages/settlement-railgun/src/request`):

| ID | Severity | Finding | Status | Test | Commits |
|---|---|---|---|---|---|
| WP4-V1 | low | A request that does not fit the invoice showed a text about the amount format | fixed | `settlement-railgun/src/request/view.test.ts:40` "WP4-V1 all 15 reasons have their own text, and the view keeps the reason" | `652f29da` |
| WP4-V2 | low | The request text is readable even when the invoice link has a passphrase | fixed: a disclosure says so | `settlement-railgun/src/request/view.test.ts:153` "WP4-V2 a passphrase on the invoice link hides the terms, the request text shows them" | `652f29da` |
| WP4-V3 | info | The expiry of a request is checked once | documented residual: match again before the hand-over | `settlement-railgun/src/request/request.test.ts:621` "RT-Q06 WP4-V3 a matched request is refused when it is matched again after its expiry …" | `652f29da` |
| WP4-V4 | info | The tests use invoice-schema through an undeclared relative import | documented residual (`rg-dev` "WP4-D5") | none | none |

Release and bundle gates:

| ID | Severity | Finding | Status | Test | Commits |
|---|---|---|---|---|---|
| WP6-V1 | low | The full build profile did not refuse runtime files | fixed | `apps/web/src/scanBundle.test.ts:366` "WP6-V1 a build that records a commit for a tarball, a site or an image never gets the …" | `50b220c9`, `b7133f96` |
| WP6-V2 | low | The path from the environment to the scan had no test | fixed | `apps/web/src/scanBundle.test.ts:344` "WP6-V2 the scanner knows these seven preserved-code markers" | `50b220c9` |
| WP6-V3 | low | Nothing noticed a lockfile without the new workspace edges | fixed | `scripts/tests/third-party-register.test.mjs:130` "WP6-V3 package-lock.json records the dependencies of every workspace package.json" | `5d087b00` |
| WP6-V4 | info | A second entry to the bundle scan does not know the allowance | documented residual: it fails closed | none | none |
| WP6-V5 | info | Three commits carried another model name in the trailer | documented, not changed | none | none |

### 6.4 User interface

| ID | Severity | Finding | Status | Test | Commits |
|---|---|---|---|---|---|
| UI-V2-01 | low | The matching-deposit review did not give the flags that `abandon` needs | fixed | `settlement-railgun/src/ui-model-r2.test.ts:187` "UI-V2-01 real provider: a deposit that landed far after the submission, checked with …" | `3f198cf1` |
| UI-V2-02 | low | An early refusal kept the loss review waiting for good | fixed | `settlement-railgun/src/ui-model-r2-recovery.test.ts:188` "UI-V2-02: a valid block count that is high enough ends the wait of an earlier refusal …" | `aa140c5a` |
| UI-V2-03 | low | An unbound smart-account deposit was not named as the reason | fixed | `settlement-railgun/src/ui-model-r2-recovery.test.ts:215` "UI-V2-03 real restore: a deposit of a smart account that cannot be tied to its attempt …" | `aa140c5a` |
| UI-V2-04 | low | An accepted loss was shown as a new loss | fixed | `settlement-railgun/src/ui-model-r2-recovery.test.ts:292` "UI-V2-04 real restore: a loss that was accepted stays accepted while a later payment is …" | `aa140c5a`, `036c211d` |
| UI-V2-05 | low | The exhaustiveness test missed lists declared elsewhere | fixed | `settlement-railgun/src/ui-model-exhaustive.test.ts:230` "exhaustive / UI-V2-05: the type checker finds a list however it is written and wherever …" | `4224a79d`, `5c530e55` |
| UI-V2-06 | low | Unknown values made the payment review throw | fixed: the review is blocked with a text | `settlement-railgun/src/ui-model-r2.test.ts:564` "UI-V2-06: is shown as a payment that cannot be reviewed, with nothing to confirm, and …" | `26abaf4c`, `036c211d` |
| UI-V2-07 | low | A tick for one payment also counted for the next | fixed | `settlement-railgun/src/ui-model-r2.test.ts:239` "UI-V2-07: every review, allowed or refused, carries the digest and a short payment line" | `3f198cf1`, `036c211d` |
| UI-V2-08 | info | A limit that the spend gate refuses was shown as a confirmed backup | fixed | `settlement-railgun/src/ui-model-r2-recovery.test.ts:597` "UI-V2-08: a limit that the spend gate refuses is never shown as a confirmed backup, and …" | `26abaf4c` |
| UI-V2-09 | low | A header pointed to a section that did not exist | fixed; the section is in `rg-dev` "UI model" | `settlement-railgun/src/ui-model-r2.test.ts:656` "UI-V2-09 / r2-items-from-docs item 5: the record of the UI decisions" | `8ca325fc`, `0d8d5d3b` |
| UI-V2-10 | info | No view collected the consent to give up one possibly paid payment | fixed | `settlement-railgun/src/ui-model-r2-recovery.test.ts:675` "UI-V2-10: only an open entry that a transaction on the chain may have settled offers …" | `26abaf4c`, `036c211d`, `5c530e55` |

### 6.5 Limits of pass 3

These were the limits at the end of pass 3. The notes in brackets say what changed.

- **The last repairs have no second review.** The fixes of `R3SR-V2`, `EP-X`, `UI-V2`, `WP1`, `WP2`, `WP3`, `WP4` and
  `WP6` were tested by the lane that wrote them. No separate run has reviewed them.
  (Pass 5 read the merged code as a whole, not these commits one by one.)
- **The integration commit** `0d8d5d3ba` (exports, moved UI folder, new boundary test, list of pending packages) has no
  separate review either.
- **The app view and its payment flow** are not in `0d8d5d3ba`, so pass 3 has not reviewed them. (Reviewed in passes 4
  and 5.)
- **The real SDK harness** has no recorded run on `0d8d5d3ba`. (Its newest committed run is on `ba52f807b`,
  `EVIDENCE.md` section 10.4.)
- **CI does not run the harness.** (The workflow `railgun-qualification.yml` does so since `f795348b4`. Its harness job
  passed on `62c0025e1`, `dcc58121f`, `be2e9a639` and `c86102383`.)
- The table of section 1.5 still holds, except for the rows marked there.

### 6.6 Review of the documents in this folder

After pass 3, another AI agent of the same project compared these documents with the code on 2026-12-30. It read them at
`2eb10ef76` and the code at `0d8d5d3ba`. This is not an independent audit. The corrections below have no second reader.
They change text only, so no test in the repository covers them. Their commits come after `0d8d5d3ba`.

| ID | Severity | Finding | Status | Test | Commits |
|---|---|---|---|---|---|
| DOCS-V1 | low | OD-20 named the Chromium of Playwright 1.64.1 as the tested browser. That build was not run | corrected: Chrome for Testing 159.0.8154.112 was run | none (text) | `b4f49d76` |
| DOCS-V2 | low | INFRASTRUCTURE and PRIVACY showed the harness run of 2026-12-16 (73 of 73) as the newest one | corrected: the later run with 72 of 73 is named | none (text) | `b4f49d76` |
| DOCS-V3 | low | RESEARCH said that some issues of the report `2021-11-03_Zokyo` stayed open. The report left all four open | corrected, and all ten rows now have the findings and their status | none (text) | `a995f296`, `b4f49d76` |
| DOCS-V4 | info | RESEARCH called the parity of the verification keys both checked and not checked | corrected | none (text) | `a995f296` |
| DOCS-V5 | info | Three documents could be read as if CI builds the runtime | corrected: no workflow built it at that time. The RAILGUN workflow builds it now, inside its jobs | none (text) | `b4f49d76` |
| DOCS-V6 | info | PRIVACY cited the line next to the right one for the key of the payment tags | corrected | none (text) | `b4f49d76` |
| DOCS-V7 | info | The status column of section 2.2 named a source that has changed since | corrected: the column is dated | none (text) | `b4f49d76` |
| DOCS-V8 | info | EVIDENCE said that sections 1 to 8 were unchanged, but words in them were edited | corrected: the kind of edit is named | none (text) | `b4f49d76` |
| DOCS-R1 | info | EVIDENCE cited M1 logs in `sources/` that no commit holds. Found while the list above was corrected | corrected: section 9 of EVIDENCE says what CI still shows | none (text) | `d229fb4e` |

---

## 7. Residual risks that wait for the owner

None of these is accepted. The owner decides each one through the OD named (`OWNER_DECISIONS.md`, summary table and
Appendix C). "Recorded as" gives the id and its line at `c86102383`. The last column says what the passes after pass 1
changed.

| Residual | Recorded as | Findings | OD | State at `c86102383` |
|---|---|---|---|---|
| POI status is asserted by the local wallet engine; a lying port is not detected (list keys and refresh age are pinned) | R1-W1c-D1 (`rg-dev:29`) | W1c D1, W6-05 | OD-07 | unchanged |
| A signed but unbroadcast transaction has no deadline; an abandoned attempt may still land; a retried deposit can pay twice | R1-W6-04 (`sp-dev:34`), R1-W6-04-DEPOSIT (`rg-dev:30`), R1-W6-04-RETRY (`rg-dev:32`), R1-INT-W6-04 (`sp-dev:53`, `rg-dev:57`), R1-INT-RETRY-TREE (`rg-dev:59`), AB2-R3-08 (`rg-dev:111`) | W6-04, W6-01, REG-03, REG-08, REG-08b, FV2-03, AB2-R3-08 | OD-14 | the dead ends of pass 2 are closed; the open question stays: which acknowledgements are enough |
| The user can give up a payment that may already have been made | AB2-R3-02 (`rg-dev:107`, `sp-dev:76`) | AB2-R3-02, C2V2-01, C2V2-05 | OD-14, OD-18 | new, with an own flag, an own warning and the mark `possiblyPaid` in the inventory |
| The guard against duplicate payments is only as atomic as the journal port | R1-W6-09 (`sp-dev:36`) | W6-09, REG-02, REG-09 | OD-14 | REG-02 and REG-09 fixed; the app journal writes in one IndexedDB transaction (`apps/web/src/features/railgun/storage/journal.ts`) |
| A payment tagged by content encoding v1 is not matched under v2 | R2-NEW-06 (`rg-dev:94`, `sp-dev:67`) | AB2-NEW-06 | OD-14 | new; no such journal is known |
| Approval records: no scheme and no key chosen; records for 0.1.0 and 0.2.0 are void | R1-W6S-10 (`sp-dev:38`), R1-W6-07 (`sp-dev:37`), R2-VERSION (`rg-dev:69`), R1-F-AUTH (`rg:ui-model.ts:19`) | W6S-10, W6-07, REG-INFO-2 | OD-13 | unchanged; REG-INFO-2 is documented |
| `confirmed` means included at depth, not delivered; no receipt from the payee | R1-W6-CRYPTO-01 (`rg-dev:33`) | W6-CRYPTO-01 | OD-15 | unchanged |
| The upstream fee can change (up to 50%) between quote and inclusion; reconcile only reports it afterwards | R1-W6-CRYPTO-04 (`rg-dev:36`), R1-F-FEE-BLOCK (`rg:ui-model.ts:23`) | W6-CRYPTO-04, DOC-2 | OD-16 | the block label is fixed (DOC-2); the window stays |
| A verifier that knows the test vectors is not detected; the runtime verifies in the same worker that proves | R1-W6-CRYPTO-03 (`rg-dev:35`), WP1-VERIFIER (`rg-dev:176`) | W6-CRYPTO-03, REG-07 | OD-19 | REG-07 fixed; the rest unchanged |
| The package takes the artifact digests from the port | R1-W6S-06 (`rg-dev:37`), harness P2 (`h-dev:40`) | W6-CRYPTO-06, W6S-06, REG-INFO-1 | OD-19 | the runtime hashes every circuit file before each use (RT-B02); the harness check reads the files again (REG-INFO-1 fixed) |
| Notes are stored on the device | R1-RG-PRIV-02 (`rg-dev:40`), R1-INT-RG-PRIV-02 (`sp-dev:52`, `rg-dev:58`), harness P1 (`h-dev:39`) | RG-PRIV-02 | OD-12 | the runtime store and the app store are encrypted; a weak passphrase, a script in the open page and a rollback of the whole browser profile stay (`PRIVACY.md`) |
| Restore session key and wallet fingerprint can be computed from the public 0zk address | R1-RG-PRIV-03 (`rec-readme:468-469`) | RG-PRIV-03 | OD-12 | unchanged in the package; the app store does not use them as clear keys |
| An older inventory is not detected when the session store is also lost; the loss of an empty journal needs `journalRecordCount` | R1-RG-REC-01 (`rec-readme:462-466`) | RG-REC-01, REG-4, REG-2 | OD-18 | REG-4 and REG-2 fixed; the app store adds a generation number and an anchor (RT-R05: an old copy of the app database is noticed) |
| Spending stays closed after a journal loss, also after the user accepted it | R2-REG-2 (`rec-readme:490`) | REG-2, C2V2-06 (`rg-dev:117`) | OD-18 | new; opening it again needs an owner policy. Effect in the app: every restored wallet can only be viewed, and after a restore with a backup file it asks for the 12 words at each unlock (E2E-RG-02) |
| Restore ties a receipt to a payment by target, calldata and effect, not by sender | R1-W6-03 (`rec-readme:470-479`) | W6-03, REG-1 | OD-18, OD-14 | REG-1 fixed |
| A backup confirmation is a statement of the user, valid for 90 days by default | R2-FV-01 (`rec-readme:486-488`) | RG-REC-03, FV-01, REG-3 | OD-18 | the default age is new |
| Backup file: it holds the key for payment tags; payments made after it was written are unknown after a restore | WP3-V2, WP3-V9 (`apps/web/DEVIATIONS.md`, "RAILGUN app storage") | WP3-V2, WP3-V9 | OD-12 | new |
| Finality depth of 12 confirmations off 31337; defaults of the spend gate and of the retry rule | R1-floor (`sp-dev:43`), R1-W6-10 (`rg-dev:39`), R1-RG-REC-02 (`rg-dev:41`) | W6-10, RG-REC-02, FV2-03 | OD-18 | FV2-03 fixed |
| Read-only calls (prepare, availability, eligibility) may contact services before consent | R1-W6-02 (`rg-dev:38`), R1-F-CONSENT (`rg:ui-model.ts:17-18`) | W6-02, RG-PRIV-01, DOC-3, DOC-4 | OD-17 | DOC-3 and DOC-4 fixed |
| The app page policy does not allow the SDK; the runtime needs its own page, its own policy and a loopback address | R1-W5 (`sp-dev:42`, `rg-dev:42`), harness P3 (`h-dev:41`), R1-F-RUNTIME (`rg:ui-model.ts`) | W5 findings 1, 2, 4 | OD-10, OD-20 | new design; a hosted use stays blocked |
| The runtime worker shares the origin with the app. Its guards refuse the other databases and locks, but they run in the same realm as the SDK, and code in the worker can destroy the engine database | `tools/railgun-runtime/DEVIATIONS.md`, ADR-0032 "Consequences" | W4-RUNTIME-01 | OD-10 | the guards are new; only a separate origin would be a hard border |
| Witness data and recovery words are inside a Web Worker | ADR-0032 (Proposed) | W5 finding 3 | OD-11 | the prover starts no further worker; the owner has not accepted the ADR |
| A stopped `wallet.create` can leave a stored wallet nobody has seen | WP1-CREATE (`rg-dev:174`) | WP1-R10 | OD-23 | new; wiping is the only way on |
| poseidon-lite 0.3.0 and @scure/base 1.2.6 have no exception from ADR-0004 | R1-W6-CRYPTO-05 / W6S-03 (`rg-dev:45`) | W6-CRYPTO-05, W6S-03, FV-03 | OD-09 (blocks merge) | **OPEN**. ADR-0032 is Proposed. `THIRD_PARTY.md` has both libraries |
| Licences: GPL-3.0 and LGPL-3.0 code, UNLICENSED contracts, circuits without a licence text | R1-W6S-05 (`rg-dev:43`) | W6S-09, W6S-05 | OD-03 | the runtime is a second place with this code; it is built on a developer machine or inside a job of the RAILGUN workflow, and no job keeps or publishes it |
| The official 01x02 verification key of the upstream circuit is committed in three files, one of them production code | W4-GATES-1 in `packages/settlement-railgun/DEVIATIONS.md`; `THIRD_PARTY.md` | W4-GATES-1 | OD-03 | new; a test fails when a fourth file holds the key |
| No audit policy for the npm trees of the harness and the runtime | none | W6S-08 | OD-22 | open for two trees now |
| Four packages of the web closure wait for a review | `WEB_PENDING_OWNER_REVIEW` in `scripts/tests/lean-core-reachability.test.mjs` | none | OD-25 | new. The Privacy Pools V1 view of `main` now uses one of them too (`@ghostpay/external-pools`) |
| A deposit that stops after its token approval leaves that approval in the token contract | `apps/web/DEVIATIONS.md`, "RAILGUN view" | W4-PEOPLE-03 | OD-27 | new; the view says so and offers no way to take it back |
| A RAILGUN payment does not change the invoice status in GhostPay, and the Pay screen does not know it | `INVOICE_NOTE` in `apps/web/src/features/railgun/flow/payments.ts` | none | OD-14, OD-15 | new; the user accepts it in the review |
| The check that an invoice is paid once knows only the payments of one browser vault | `apps/web/DEVIATIONS.md`, "RAILGUN view" | V3-FLOW-1 | OD-14 | new |
| The search for a payment without its hash covers the first 100,000 and the newest 400,000 blocks. A chain change deeper than the confirmations is not handled | W4-FUNDS-2 in `packages/settlement-railgun/DEVIATIONS.md` | W4-FUNDS-2 | OD-14 | new |
| The engine store is full at 50,000 records, long before the first note tree of 65,536 notes. A second tree ends in `sync-incomplete` | S12 in `tools/railgun-runtime/DEVIATIONS.md` | V3T-3 | OD-23 | new; this runtime cannot sync such a wallet |
| Two words are allowed in one named chunk of a build with the RAILGUN flag | `apps/web/scripts/scan-bundle.mjs` | WP6-V1, WP6-V4 | OD-24 | new |
| The deployed Sepolia implementation matches `4beb117f`; the local tests use `36bcf5ed` | R2-DOC-1 (`rg-dev:80`) | W6S-01, DOC-1 | OD-06 | the provenance text says so now; the difference stays |
| BN254 security level (activation blocked by GP-CS-001 D1) | none | none (`BN254.md`) | OD-02 | unchanged |
| No upstream report covers the deployed or the pinned version; no independently verified setup transcript | none | none (`RESEARCH.md` sections 5 and 11) | OD-04 | ten reports were read for scope on 2026-12-30 |
| The app view was tested in Chromium only (Chrome for Testing 159 and 156). Of the runtime, eleven tests also run in WebKit 27.2 and Firefox 157.0; all passed on `be2e9a639`, `c86102383`, `71c8957f1` and `ccff4b350`. Phones and tablets are emulated. Safari was not tested | none | none | OD-20 | `EVIDENCE.md` sections 10.2 and 10.4 |
| An older copy of the app database is not noticed when the app wrote to it right before the whole browser stopped, because the browser can write the counter in localStorage up to a minute later | `apps/web/DEVIATIONS.md`, "RAILGUN app storage" | W5-LEADS-3 | OD-12 | new; an imported backup is noticed. This was not tried in a browser |
| A token that the contract blocks between the approval and the deposit still costs the user the fee of the approval | W5-LEADS-2 (`rg-dev:141`) | W5-LEADS-2 | OD-23 | new; the quote of a deposit reads the block list |

Closed since the first version of this table: the lean build guard that did not name the packages (W6S-07, FV-02,
OD-21).

Other decision ids are listed with their kind and OD in `ODC`.

---

## 8. Pass 4: the runtime and harness repairs and the app view

### 8.1 How it was done

- Three lanes (runtime and harness, payment flow, panels) and the assembly of the view each had an implementation run, a
  separate review run and a repair run. The view was reviewed in Chromium 159 with the real runtime and a local chain.
- All of these agents are AI agents of the same project. Section 1.1 applies to them as well.
- The review reports are session files and are not in the repository. The tables hold their result. Sections 8 and 9
  name the file and the name of a test and no line. Other tests may carry the same ID.
- The assembled view went in with `9e5f0ccad`. All commits below are ancestors of `c86102383`.

### 8.2 Runtime and harness

Test files are under `tools/`.

| ID | Severity | Finding | State | Test | Commits |
|---|---|---|---|---|---|
| REG-INFO-1 | info | Two harness check labels promised more than the checks did (from pass 2) | closed: the checks compare what their names say | `railgun-qualification/test/port.unit.test.mjs` "V3T-2: …"; port E2E 80 of 80 on `0497a5010` | `7b7ef0388`, `965c19be5` |
| V3T-1 | medium | A wipe of the app data waited until a running proof was done | closed: the store closes at once, and the result of that proof does not count. Residual D6 in `tools/railgun-runtime/DEVIATIONS.md` | `railgun-runtime/test/runtime.browser.test.mjs` and `store.test.mjs` "V3T-1 …" | `7ca5c5ab9` |
| V3T-2 | low | The digest check compared two values from one read, so it could not fail | closed: the cached files are hashed when the check runs | `railgun-qualification/test/port.unit.test.mjs` "V3T-2: …" | `965c19be5` |
| V3T-3 | low | The README said that the first note tree is supported in full. The store is full long before | closed: the text names the limit. The limit itself stays (S12) | `railgun-runtime/test/runtime.browser.test.mjs` "V3T-3: …" | `7ca5c5ab9` |
| V3T-4 | low | The README did not say that deleting the engine database removes the wallet record too | closed: text. Residual D5 | none (text) | `7ca5c5ab9` |
| V3T-5 | low | The evidence base left out `packages/secret-box`, which the built adapter loads | closed | `railgun-qualification/test/port.unit.test.mjs` "V3T-5: …" | `965c19be5` |
| V3T-6 | low | A new Sepolia read replaced the file that the adapter cites | closed: a new read goes into a file of its own day | `railgun-qualification/test/sepolia.unit.test.mjs` "V3T-6: …" (two tests) | `0497a5010` |

### 8.3 Payment flow of the app

Test files are under `apps/web/src/features/railgun/`. Without another name the test is in `flow/payments.test.ts`.

| ID | Severity | Finding | State | Test | Commits |
|---|---|---|---|---|---|
| V3-FLOW-1 | **high** | One invoice could be paid twice: after the payer stopped waiting for the first payment, a second request for the same invoice was accepted | closed: every earlier attempt of an invoice is looked up on the chain when a request is opened and again right before the payment is authorized. Residual: the check is local to one browser vault | "V3-FLOW-1: an invoice is paid once, also when the user stopped waiting for the first payment" | `3c8803f31`, `47e126fb2` |
| V3-FLOW-2 | medium | A payment that the user gave up was called watched, but nothing checked it | closed | "V3-FLOW-2: a payment that the user stopped waiting for is still watched" | `b8d31135d`, `47e126fb2` |
| V3-FLOW-3 | low | Each manual check started one more timer | closed | "V3-FLOW-3: …" (two tests) | `4b3633123` |
| V3-FLOW-4 | low | The automatic check could end after a long look at "stop waiting" | closed | "V3-FLOW-4: …" | `4b3633123` |
| V3-FLOW-5 | low | A payment that was opened again from the list lost its request, so the last match was left out | closed | "V3-FLOW-5: …" | `4b209ceea` |
| V3-FLOW-6 | low | One failed read of the approval file closed all operations for the session | closed | "V3-FLOW-6: …"; `config/local-config.test.ts` | `8a717dd55` |
| V3-FLOW-7 | low | The app did not lock when the browser closed its database | closed | `flow/session.test.ts` "V3-FLOW-7: …" | `210c6e476` |
| V3-FLOW-8 | low | A database lost right after the unlock left the page between two states | closed | `flow/session.test.ts` "V3-FLOW-8: …" | `210c6e476` |
| V3-FLOW-9 | low | The optional Sepolia check blocked every other action while the public RPC did not answer | closed | "V3-FLOW-9: …" (three tests) | `54f840617` |
| V3-FLOW-10 | low | The question about a repeated payment was carried over to another payment | closed | "V3-FLOW-10: …" | `208dadd20` |
| V3-FLOW-11 | low | A reverted token approval was shown as a sent payment | closed | "V3-FLOW-11: …" | `a2d96432f` |
| V3-FLOW-12 | low | Seven of 29 mutants survived the tests | closed: tests added | "V3-FLOW-12: …"; `flow/session.test.ts` | `bcffc555e` |
| V3-FLOW-13 | info | Test names used the ids of the threat list for other things | closed | names only | `bcffc555e` |

### 8.4 Panels

Tests are in `apps/web/src/features/railgun/panels/repairs.test.tsx` under the ID, if no other file is named.

| ID | Severity | Finding | State | Commits |
|---|---|---|---|---|
| V3-PANELS-1 | medium | After a chain check a payment that was never sent had no button to close it | closed | `49af80ee7` |
| V3-PANELS-2 | medium | An error was shown far away from the control that was used | closed | `49af80ee7` |
| V3-PANELS-3 | low | A lock during the read of the backup file did not stop the restore | closed | `49af80ee7` |
| V3-PANELS-4 | medium | After a refused download the page said that the file is current | closed | `49af80ee7`, `95fb0cd34` |
| V3-PANELS-5 | low | "Cancel this attempt" for an unreadable record did not ask first | closed | `49af80ee7`, `8d95d1fa6` |
| V3-PANELS-6 | low | "The wallet refused" was shown for every payment that was not sent | closed in the text: it names both causes. The phase still has no reason field | `95fb0cd34` |
| V3-PANELS-7 | low | A passphrase field and its message stayed after the invoice link was changed | closed | `49af80ee7` |
| V3-PANELS-8 | low | The guard for the wallet disclosure needs an exception for one call, and nothing tested the real connection | closed: the exception names one file and one call, and the connection has a test (`flow/payments.test.ts` "CHANGE 7: the wallet disclosure of the app"). Since `39fa1ee35` the action has another name and the guard has no exception (OD-26, resolved) | `9e5f0ccad`, `39fa1ee35` |
| V3-PANELS-9 | info | The deletion did not say that the shared list of wallet requests stays | closed in the text | `95fb0cd34` |

### 8.5 The assembled view

ASM-1 to ASM-3 were found by the assembly run, which gave no severity. ASMV and V3-ASM come from its review.

| ID | Severity | Finding | State | Test | Commits |
|---|---|---|---|---|---|
| ASM-1 | n/a | The page named a missing approval before the approval had been read, and did not say why an invoice is not paid twice | closed | `flow/session.test.ts` "ASM-1 …" | `6b21083b9` |
| ASM-2 | n/a | A blocked request button gave no reason | closed | `panels/payments.test.tsx` "ASM-2 …" | `78594f889` |
| ASM-3 | n/a | A stopped payment looked like a running one, and a refused one looked sent | closed together with ASMV-F2 | `RailgunView.test.tsx` and `panels/repairs.test.tsx` "ASM-3 …" | `6dc29836a`, `b6569237e` |
| ASMV-F1 | medium | A wallet that answers with the hash of another transaction closed the payment for good | closed: the chain search finds the payment. The page shows the wrong hash until then (W5-REQUEST-4) | `flow/payments.test.ts` "ASMV-F1: …"; browser spec ASMV-F1 | `0d3e55405` |
| ASMV-F2 | low | After a second refusal the page said "Sent" | closed | `RailgunView.test.tsx` "ASM-3, ASMV-F2: …"; browser spec ASMV-F2 | `b6569237e` |
| ASMV-F3 | low | An approval that ended while the disclosure dialog was open did not stop the payment | closed: it is read again at the hand-off | `flow/payments.test.ts` "RT-F03, ASMV-F3: …"; browser spec ASMV-F3 | `0d3e55405` |
| ASMV-F4, V3-ASM-F4 | low | The deposit review named a signature that the wallet is never asked for | closed | `flow/payments.test.ts` "ASMV-F4, V3-ASM-F4: …" | `0d3e55405` |
| ASMV-F5 | info | A wallet that never answers kept the page busy without a limit | closed: the wait can be stopped | `flow/payments.test.ts` "ASMV-F5: …" | `499639ac1` |
| V3-ASM-F1 | medium | The texts did not say that a restored wallet can only be viewed | closed in the texts. The limit itself is OD-18 | `panels/setup.test.tsx` and `flow/session.test.ts` "V3-ASM-F1: …" | `736085579` |
| V3-ASM-F2 | medium | A restore that was stopped was later called a new wallet that nobody has seen | closed | `flow/session.test.ts` "V3-ASM-F2: …"; browser spec V3-ASM-F2 | `cb058aea2` |
| V3-ASM-F3 | low | The review said that data is readable on the device which this app encrypts | closed | `flow/payments.test.ts` "V3-ASM-F3: …" | `0d3e55405` |
| V3-ASM-F5 | low | The recovery checklist named items that this app does not have | closed | `flow/session.test.ts` "V3-ASM-F5: …" | `0d3e55405` |
| V3-ASM-F6 | info | The default bundle holds the RAILGUN texts | documented in `apps/web/DEVIATIONS.md`, "RAILGUN view"; corrected by W4-GATES-2. Whether the texts may stay is part of OD-24 | none | `9e5f0ccad` |
| V3-ASM-F7 | info | Safety texts are English in the Spanish, Arabic and Japanese version | open: the page says so, and a native speaker has to review the translations | `panels/panels.test.tsx` "V3-ASM-F7: …" | `736085579` |

## 9. Pass 5: defensive review of the merged branch, the browser specs and the workflow

### 9.1 How it was done

- Reviewers read the merged branch at `9e5f0ccad` in three areas (app, packages, everything else). A separate run judged
  each finding, and tried to reproduce it, before anything was changed.
- Each area then had a repair run, a review of the repair and a second repair run.
- The browser specs and the workflow were written in the same round. They had an own review and an own repair run.
- Reported and not counted: W4-RUNTIME-03 (many progress messages of the worker can slow down the page). It is the
  recorded residual WP1-VALUES in `packages/settlement-railgun/DEVIATIONS.md` (OD-23, not decided).

### 9.2 App view

Test files are under `apps/web/src/features/railgun/`.

| ID | Severity | Finding | State | Test | Commits |
|---|---|---|---|---|---|
| W4-KEYS-1 | medium | Leaving the view while the runtime stopped left the wipe of the wallet undone | closed | `flow/session.test.ts` "W4-KEYS-1: …" | `30412124a` |
| W4-KEYS-2 | low | A wallet behind a closed start check, for example after the approval had ended, could not be deleted | closed | `flow/session.test.ts` and `panels/setup.test.tsx` "W4-KEYS-2: …" | `30412124a` |
| W4-KEYS-3 | info | One copy of the store key stayed in the page memory after a lock | closed | `flow/session.test.ts` "W4-KEYS-3: …" | `30412124a` |
| W4-RUNTIME-02 | low | Any text from the runtime was taken as recovery words | closed: only 12 plain words are taken | `flow/session.test.ts` "W4-RUNTIME-02: …" | `30412124a` |
| W4-PEOPLE-01 | low | A wallet that can only be viewed led to a loss review that cannot be accepted | closed together with V4-FIXAPP-1 | `flow/session.test.ts` and `panels/wave4.test.tsx` "W4-PEOPLE-01: …" | `7eb082507`, `f2922f2e3`, `f1c2418bc` |
| W4-PEOPLE-02 | low | The time left in a review stood still | closed: the page shows the time of the end and no countdown | `flow/payments.test.ts` and `panels/wave4.test.tsx` "W4-PEOPLE-02: …" | `7eb082507` |
| W4-PEOPLE-03 | low | A deposit that stops after its token approval left that approval without a word | closed in the text. The approval itself stays on the chain, and the app offers no way to take it back: OD-27 | `flow/payments.test.ts` and `panels/wave4.test.tsx` "W4-PEOPLE-03: …" | `7eb082507`, `f2922f2e3` |
| W4-PEOPLE-04 | low | The keyboard focus was lost after a button was pressed | closed | `panels/wave4.test.tsx` "W4-PEOPLE-04: …" | `f2922f2e3` |
| W4-PEOPLE-05 | info | A note about the backup from a newer version was read as "no words saved" | closed | `flow/session.test.ts` "W4-PEOPLE-05: …" | `30412124a` |
| W4-PEOPLE-06 | low | Nothing warned that tokens can go in while the way out is blocked | closed: the form warns | `panels/wave4.test.tsx` "W4-PEOPLE-06: …" | `f2922f2e3`, `8dc135ad3` |
| W4-COMPLETE-01 | low | The invoice form of the app has no local test chain, and no text said how to make such an invoice | closed in the text. The form still does not offer chain 31337 | `panels/wave4.test.tsx` "W4-COMPLETE-01, W4-COMPLETE-02: …" | `3f98b3e31` |
| W4-COMPLETE-02 | medium | An invoice for another network, another token or the coin of the network gave only "Check the marked fields" | closed | `flow/payments.test.ts` "W4-COMPLETE-02: …" | `7eb082507` |
| W4-COMPLETE-03 | low | The view did not say that the browser can delete its data | closed | `panels/wave4.test.tsx` "W4-COMPLETE-03: …" | `f2922f2e3` |
| W4-COMPLETE-06 | info | No browser test for two tabs, an aborted write and full storage | closed by the specs RT-S07 to RT-S09. The crash of a page in the middle of a write is covered since `cc61d2d65` by RT-S13 (payment) and RT-S14 (import), in Chromium only | `apps/web/e2e/railgun-storage.spec.ts` | `c48d3ab7a` |
| W4-COMPLETE-07 | info | No code reads the list of owner approvals, and nothing said so | closed in the text | none (text) | `3f98b3e31` |
| V4-FIXAPP-1 | low | Rest of W4-PEOPLE-01 after a restore with a backup file whose payments are all settled | closed | `flow/payments.test.ts` "V4-FIXAPP-1: …" | `22f0af68d` |
| V4-FIXAPP-2 | low | The new button for browser storage lost the keyboard focus | closed | `apps/web/src/components/BackupPanel.test.tsx` "V4-FIXAPP-2: …" (three tests) | `32c7bf96c` |
| V4-FIXAPP-3, V4-FIXAPP-5 | info | Two sentences in `apps/web/DEVIATIONS.md` did not fit the view | corrected | `flow/payments.test.ts` "V4-FIXAPP-3: …" | `22f0af68d`, `83a4ab4d2` |
| V4-FIXAPP-4 | info | Two texts were not tied to the switch of OD-18 | closed | `panels/setup.test.tsx` "V3-ASM-F1: …" | `22f0af68d` |
| V4-FIXAPP-6 | info | Two tests could fail on a busy machine: one of V3-FLOW-12 and one of V3-ASM-F7 | closed: the first waits for the state and not for a number of steps, the second may wait up to 20 s for the Arabic texts | the tests themselves | `22f0af68d`, `34dbcb685` |

### 9.3 Packages

Tests are in `packages/settlement-railgun/src/remediation-w4.test.ts` under the ID.

| ID | Severity | Finding | State | Commits |
|---|---|---|---|---|
| W4-FUNDS-1 | low | A withdrawal to the contract of the token was accepted. The tokens would be lost | closed in the provider for every token of the policy, and in the form of the app (`flow/payments.test.ts`). A token contract that is not in the policy is not recognised | `687e8d9e9`, `8dc135ad3` |
| W4-FUNDS-2 | low | A payment that was mined a few blocks below the recorded block, or more than 100,000 blocks after it, was not found without its hash | closed within bounds: the blocks below the submission, the first 100,000 blocks and the newest 400,000 blocks are searched | `687e8d9e9`, `47ae541ee` |
| W4-FUNDS-3 | info | A deposit was authorized without a look at the token balance of the public wallet | closed. The balance can still change after the check | `687e8d9e9` |
| W4-GATES-1 | low | The official 01x02 verification key of the upstream circuit is committed in three files, and the documents said that nothing of the circuits is | documented residual for the owner (OD-03). A test fails when a fourth file holds the key | `35cd035b3` |
| W4-COMPLETE-08 | info | Some helpers of the package have no caller in the app | two unused ones removed, the rest explained | `22fa69e67` |
| V4P-1 | low | The first repair of W4-FUNDS-2 moved the end of the first search window | closed | `47ae541ee` |
| V4P-2 | low | The balance test did not check whose balance was read | closed | `47ae541ee` |
| V4P-3 | info | The tests missed the borders between two search windows | closed | `47ae541ee` |
| V4P-4 | info | One half of the test for W4-FUNDS-1 could not fail for the reason in its name | closed | `47ae541ee` |
| V4P-5 | info | A start block named by the caller changed the result for a deposit that is not on the chain | closed | `47ae541ee` |

### 9.4 Runtime, gates and documents

| ID | Severity | Finding | State | Test | Commits |
|---|---|---|---|---|---|
| W4-RUNTIME-01 | medium | Code in the runtime worker could list, read, change and delete the other databases of the origin and take the lock of the app | closed as a second layer: the guards refuse every other database and lock. The guards run in the same realm as the SDK, and code in the worker can still destroy the engine database. Only a separate origin would be a hard border (OD-10) | `tools/railgun-runtime/test/guards.test.mjs` "W4-RUNTIME-01 guards: …"; `runtime.browser.test.mjs` "W4-RUNTIME-01 (none headers)" and "(hosting headers)" | `16b151ee3`, `b4652d253` |
| V4FT-1 | info | The test for W4-RUNTIME-01 did not cover all functions that its name promised | closed | `guards.test.mjs` "W4-RUNTIME-01 V4FT-1 guards: …" | `eeb327eee` |
| W4-GATES-2 | info | The text about the RAILGUN texts in the default and the lean bundle was wrong for the lean build | corrected | `apps/web/scripts/localBuildProfile.test.mjs` | `8dc135ad3` |
| W4-COMPLETE-04 | low (reported as medium) | No CI job ran the real SDK, the runtime or the view | closed by the workflow `railgun-qualification.yml`. On its first run (`62c0025e1`) two of six jobs failed. On `be2e9a639` and `c86102383` all six passed (`EVIDENCE.md` section 10.2) | `scripts/tests/railgun-qualification-workflow.test.mjs` | `f795348b4` |
| W4-COMPLETE-05 | low | The guide of the runtime described the app part as future work | corrected | none (text) | `c2a70faac`, `eeb327eee` |

### 9.5 Browser specs and workflow

| ID | Severity | Finding | State | Test | Commits |
|---|---|---|---|---|---|
| E2E-RG-01 | low | A restore that a lock had stopped in the scan could not start again for up to five minutes | closed: the app asks for a lease of one second (`leaseSeconds` in `flow/setup.ts`). The spec passed on `62c0025e1` on GitHub | `apps/web/src/features/railgun/flow/session.test.ts` "E2E-RG-01: …"; browser spec E2E-RG-01 | `8dc135ad3`, `62c0025e1` |
| E2E-RG-02 | n/a (use of the app) | A wallet that was restored with a backup file asks for the 12 words at every unlock | **open**: an effect of the closed switch of OD-18 | browser spec RT-R02 shows it | none |
| V4E2E-1 | medium | The spec ASMV-F2 passed while the page said that a refused payment was sent | closed | `railgun-payments.spec.ts` ASMV-F2 | `29b461c7a` |
| V4E2E-2 | medium | The evidence script accepted required specs that never passed | closed | `railgun-gates.spec.ts` "control: evidence is refused …" | `29b461c7a` |
| V4E2E-3 | medium | The run could test old builds of the packages | closed: the setup builds them from the source of the commit | the setup itself (`apps/web/e2e/railgun/setup.ts`) | `29b461c7a` |
| V4E2E-4 | low | The mark of a known defect also hid foreign requests and console errors | closed. The repair has no control test of its own | none | `29b461c7a` |
| V4E2E-5 | low | The text of a failed page could keep recovery words | closed | `railgun-gates.spec.ts` "control: no word is kept …" and "control: words are taken out …" | `29b461c7a`, `89a8cdc4b` |
| V4E2E-6 | info | With a proxy in the environment a request to another host could leave the machine | closed: the browser uses no proxy | `railgun-gates.spec.ts` "control: the checks of these specs see …" | `29b461c7a` |
| V4E2E-7 | info | The type check did not cover the new Playwright config | closed | `npm run typecheck -w @ghostpay/web` | `8dc135ad3` |
| V4CI-1 | medium | A failing test marked todo and a reproduced defect passed the job | closed | "V4CI-1 …" | `304952e11` |
| V4CI-2 | low | 16 of 27 changes that break a promise of the workflow left its test green | closed | "V4CI-2 …" and the promise tests | `304952e11` |
| V4CI-3 | low | A fault in our own check looked like a limit of the browser | closed: each engine has an expected result | "V4CI-3 …" | `304952e11` |
| V4CI-4 | low | After an error the job summary was empty | closed | "V4CI-4 …" | `304952e11` |
| V4CI-5 | low | A page that never answers held the job until its own limit | closed: each step has a limit | "V4CI-5 …" | `304952e11` |
| V4CI-6 | info | Scheduled runs could cancel each other | closed: each has a group of its own | the promise test pins the group | `304952e11` |

The V4CI tests are in `scripts/tests/railgun-qualification-workflow.test.mjs`. The spec files are in `apps/web/e2e/`.

### 9.6 Limits of passes 4 and 5

- **Repairs without a second review when this was written** (since then: section 10.3). The last repair run of each lane was tested by the lane that wrote it and not
  reviewed by anybody else: `22f0af68d`, `32c7bf96c`, `83a4ab4d2` and `34dbcb685` (view), `47ae541ee` (adapter),
  `eeb327eee` (runtime tests), `29b461c7a` and `89a8cdc4b` (browser specs), `304952e11` (workflow).
- **Commits of the integration without any review** when this was written: `8dc135ad3`, `62c0025e1`, the test repair
  `5c0945bb9`, and the merges with `main` `712d97643` and `dcc58121f`. Later commits: section 10.3. `8dc135ad3` left a
  syntax error in `apps/web/e2e/railgun-recovery.spec.ts`. `62c0025e1` removed it.
- **The first full run on `62c0025e1` failed** in two of six jobs, RT-E09 in the app and RT-W01 in Firefox. The harness,
  the runtime in Chromium and the runtime in WebKit passed. What happened next is in section 10.2.
- **One engine for the app view.** Every browser result of the view is from Chromium. In Firefox and WebKit only
  eleven tests of the runtime run.
- One harness mutant (`journalCoverage` written as complete in the restore) stays green in the harness, because
  the harness only uses complete inventories. The spec RT-R03 restores from the words alone. It was not run against that
  mutant.
- One test of V3-FLOW-12 ("a retry without a receipt for the approval is refused") failed once in four runs of the
  folder on a loaded machine, in a checkout without `22f0af68d`. The test then gave the flow only 25 steps. That this
  was the cause is an inference. Since `22f0af68d` it waits for the state, and its file passed 8 of 8 runs under load
  (V4-FIXAPP-6, section 9.2).
- These reviews were made by AI agents of the same project. None of them is an independent audit.

## 10. Pass 6: review after the first integration (ids W5, V5 and W6-APPROVAL)

Reviewers read the branch at `62c0025e1`. A separate run judged each finding before anything was changed. Another run
checked the repairs at `9dae04440` and found V5-FIX-1 to V5-FIX-4. The repairs of these four were tested by the lane
that wrote them. The coordinating agent read V5-FIX-1, V5-FIX-2 and V5-FIX-4 afterwards.

A last round (ids W6-SHARED and W6-RECENT) read `c86102383`: the files that RAILGUN shares with the rest of the
repository, against `main`, and the commits that had no second review. It found six points. A separate run confirmed all
six, and another one checked their repairs and found two more, both in documents (V6-SHARED). All of these agents are AI
agents of the same project.

"Reported as" is given where the separate run changed the severity. Test files without a folder are in
`apps/web/src/features/railgun/`, `packages/settlement-railgun/src/`, `apps/web/e2e/` or the test folders under
`tools/`.

| ID | Severity | Finding | State | Test | Commits |
|---|---|---|---|---|---|
| W5-INTEGRATION-1 | medium | RT-E09 failed on the colour contrast of waiting buttons | closed. The spec now waits until the fade of a button has ended (`5c0945bb9`), and `main` took the fade away (`39b3b76f2`, `3472996b6`, in this branch since `be2e9a639`) | `railgun-layout.spec.ts` RT-E09, `apps/web/src/styles/tokens.contrast.test.ts` | `39b3b76f2`, `3472996b6`, `5c0945bb9` |
| W5-INTEGRATION-2 | info | Some texts and the list of required specs could change without a red test | closed | `panels/wave4.test.tsx` and `ui-model-r2-recovery.test.ts` "W5-INTEGRATION-2: …", `railgun-gates.spec.ts` "control: evidence is refused …" | `bd1a841a8`, `cc61d2d65` |
| W5-REQUEST-1 | low (reported as medium) | The documents did not say what happened to every donor branch | closed: section 10.1 | none (text) | the change that added this section |
| W5-REQUEST-2 | low | The npm files of the SDK were not compared with the source tags | closed: OD-19. The script of the comparison is not committed | none (text) | the change that added this section |
| W5-REQUEST-3 | low | Railway Wallet was used as a reference without a note on its licence | closed: `RESEARCH.md` section 2 | none (text) | the change that added this section |
| W5-REQUEST-4 | low | The page kept the hash that the wallet named, also when another transaction made the payment | closed | `remediation-w5.test.ts`, `flow/payments.test.ts` "W5-REQUEST-4: …", `railgun-payments.spec.ts` ASMV-F1 | `909776dda` |
| W5-REQUEST-5 | low | Nobody had checked which npm advisories can be reached in the runtime | checked by reading and by an import trace: OD-22. The policy waits for the owner | none (text) | the change that added this section |
| W5-REQUEST-6 | info | The Sepolia check refused a build that is the same byte for byte | closed | `sepolia.unit.test.mjs` "W6S-01: …" | `304c772be` |
| W5-LEADS-1 | low | Notes of other people could make a transfer fail again and again for up to five minutes, each time after a full proof | closed: an older gas estimate is kept only while a new one is at most 10 percent higher | `runtime.e2e.test.mjs` and `port.unit.test.mjs` "W5-LEADS-1: …" | `b902e741c` |
| W5-LEADS-2 | low | A deposit of a token that the RAILGUN contract blocks was refused only after the user had paid for the approval | closed: the quote reads `tokenBlocklist` and refuses with `TOKEN_BLOCKED`. Residual in section 7 | `remediation-w5.test.ts`, `flow/payments.test.ts` "W5-LEADS-2: …" | `909776dda`, `6535f1339` |
| W5-LEADS-3 | medium | After a stop of the whole browser an imported backup could open as if nothing was missing | closed for an import. Open: an older copy of the database of an existing wallet (`apps/web/DEVIATIONS.md`, RAILGUN app storage; section 7) | `storage/backup-file.test.ts` "W5-LEADS-3: …" | `7c6eee642` |
| V5-FIX-1 | low | A token approval that the wallet replaced (a speed-up) stopped the deposit for good, because the app waited only for the hash that the wallet had named | closed: without a receipt the app reads the allowance and goes on only when it covers the amount. Tested with a scripted wallet that replaced its approval on the local chain, not with a real wallet | `flow/submit.test.ts` and `flow/payments.test.ts` "V5-FIX-1: …", `railgun-payments.spec.ts` V5-FIX-1 | `46ccd0aa2` |
| V5-FIX-2 | info | No test checked the hash of a payment whose fee differs from the review | closed | `remediation-w5.test.ts` "V5-FIX-2 (control): …", `remediation-r1.test.ts` "W6-CRYPTO-04: …" | `37a78097d` |
| V5-FIX-3 | info | The text about the comparison of the SDK files gave numbers that a second build did not repeat | closed: OD-19 gives no numbers for `.js.map` and `.d.ts` files | none (text) | the change that added this section |
| V5-FIX-4 | info | A test of the Arabic note failed in one of ten runs | closed. Cause: the page gets its direction in an effect, which can run after the text is there, and the test did not wait for it. The app code was not changed | `panels/panels.test.tsx` "V3-ASM-F7: …" | `ce80f6df3` |
| W6-APPROVAL-1 | low | A wallet lets the user lower the amount of the token approval. That approval succeeds, so the app asked for the deposit, which then failed on the chain and cost its network fee. Found by reading the repair of V5-FIX-1, and shown with a unit test that failed | closed: the app always reads the allowance after the approval. When it is lower than the deposit needs, no deposit is sent and the page says why. Tested with a scripted wallet, not with a real wallet | `flow/submit.test.ts` and `flow/payments.test.ts` "W6-APPROVAL-1: …", `railgun-payments.spec.ts` W6-APPROVAL-1 | `c86102383` |
| W6-SHARED-1 | medium | The branch carried a record of 2026-12-29 that a session had written. It calls seven features approved, and two records on `main` say that landing it is a separate owner decision | closed: the branch has a record of the owner's RAILGUN instruction only (`docs/ai/OWNER_SCOPE_20261230_RAILGUN.md`). The wide record is not landed and stays undecided | none (text) | `d32112cb1`, `71c8957f1`, `15691093e` |
| W6-SHARED-2 | low | A pull request that changed only the page policy, the build files or `App.tsx` did not start the RAILGUN workflow | closed | `railgun-qualification-workflow.test.mjs` | `6bb989f68` |
| W6-SHARED-3 | low | Two RAILGUN markers of the release gate could be removed without a red test | closed | `release-paused-exclusions.test.mjs` | `84ce6772b` |
| W6-SHARED-4 | info | The dormancy register named a file that does not decide the gate of the view | closed | none (text) | `df32416a9` |
| W6-RECENT-1 | low | The text about a left approval said that exactly this amount stays, also after the user had changed the amount in the wallet | closed. A raised amount is not mentioned after a confirmed deposit (OD-27) | `panels/wave4.test.tsx` "W6-RECENT-1: …" | `c05db99c0` |
| W6-RECENT-2 | low | After a slow approval the page warned that the payment may already be on the chain, although no deposit had been asked for | closed: a text of its own for this case | `flow/payments.test.ts` "W6-RECENT-2: …" | `d8418781f` |
| V6-SHARED-1 | low | The text of the pull request still named the wide record | closed: the text is rewritten for the final head | none (text) | pull request text |
| V6-SHARED-2 | low | Four places in these documents did not follow the repairs above | closed | none (text) | the change that added this row |
| COD-1 | medium | The new spec RT-S15 was missing in the second list of required specs, so a control failed and no evidence could be written. No product code was affected | closed | `railgun-gates.spec.ts` "control: evidence is refused for a wrong commit, …" | `16bbe07f7` |
| MRG-1 | low | `main` has a new error for crypto that the browser could not finish. The RAILGUN view called such an invoice unreadable or badly signed. Nothing was paid or signed | closed: the view shows the text of the rest of the app, and the user can try the same link again | `flow/useRailgun.test.ts` "MRG-1: …", `flow/payments.test.ts`, `panels/payments.test.tsx` | `31864b32e` |
| MRG-2 | info | `PRIVACY.md` gave the page policy of `main` before and after the merge as the current one | closed | none (text) | the change that added this row |
| FIX-1 | low | An invoice passphrase that is too short or too long was called a bad invoice. Found by reading the repair of MRG-1 | closed: it is a wrong passphrase | `flow/useRailgun.test.ts` "asks for the passphrase, …" | `69758e3b1` |
| FIX-2 | low | A decryption that the browser did not finish read as a wrong passphrase or as damaged data. Shown with a simulated failure only | closed: the storage or its encryption is not available, nothing changes, and the user can try again | `storage/vault.test.ts` and `storage/backup-file.test.ts` "MRG-1: …" | `255dce73c` |
| FIX-3 | low | A checksum of the inventory that the browser did not finish led to the offer of a restore. That restore would have left the wallet for viewing only. A reload without the restore healed it. Shown with a simulated failure only | closed: the unlock stops and can be tried again | `flow/session.test.ts` and `flow/recovery.test.ts` "MRG-1: …" | `255dce73c` |
| FIX-4 | low | With the same failure an export wrote a payment into the backup file sealed with a key that stays in the old vault, and said nothing | closed with FIX-2 | `storage/backup-file.test.ts` "MRG-1: …" | `255dce73c` |
| FIX-5 | info | The same failure at the local setup file or at the runtime files gives a wrong reason on the screen | closed for the setup file. Left for the runtime files (`runtime/frame.ts`): the start stops, nothing is stored, and a new check starts again | `config/local-config.test.ts` "MRG-1: …" | `255dce73c` |
| LAST-REG-1 | low | A regression of `255dce73c`. After a restore with an accepted loss of records, one failed checksum left the old inventory in memory, and the next restore wrote over the accepted loss and its warning about paying twice. The shipped app never offers that acceptance (OD-18). Shown with a simulated failure only | closed: what is stored is in use at once | `flow/session.test.ts` "REG-1 REG-2: …" | `844f3051f` |
| LAST-REG-2 | low | The Stop button at the same moment had the same result, also before `255dce73c` | closed with LAST-REG-1 | the same test | `844f3051f` |
| LAST-REG-3 | info | Since `255dce73c` an import of a backup file told the user to take another browser, although trying again helps | closed | `flow/recovery.test.ts` "MRG-1: …" | `844f3051f` |
| LAST-REG-4 | info | The comment of the backup import did not name the new error of `255dce73c` | closed | none (comment) | `844f3051f` |
| LAST-SWP-1 | low | The store of the runtime called every failed crypto call damage. With typed words of another wallet, the app then deleted that store, which has the only copy of the keys on the device, before it compared the words. Shown with simulated failures only | closed: only a verdict on the data counts as damage, and the app asks the store twice before it deletes it. The words still cannot be compared before that, because the SDK takes none without a store | `store.test.mjs` "SWP-1 …", `flow/session.test.ts` "SWP-1: …" | `c9eba4601`, `844f3051f` |
| LAST-SWP-2 | low | Firefox has two more names for a decryption that it did not finish (read in its source). The app still took them for wrong or damaged data | closed. Open: Chromium and WebKit may give the name for wrong data in that case too, so there the app cannot tell the two apart | `storage/vault.test.ts` and `storage/backup-file.test.ts` "MRG-1: …" | `844f3051f` |
| LAST-SWP-3 | info | A status check that could not open a good payment record twice in a row wrote a poorer one from the inventory over it | closed: the check stops and can be tried again. A record that really does not open is still repaired | `remediation-r2.test.ts` and `flow/payments.test.ts` "SWP-3: …" | `844f3051f` |
| LCO-1 | info | A status check of a payment that was given up, while the record of its second try could not be opened for a moment, took the transaction of the second try as its own. Both then stayed confirmed for good. It needs a withdrawal without change, and the runtime has no circuit for one | closed: the check stops and can be tried again. Open for a second record that is really damaged | `remediation-r2.test.ts` "LCO-1: …" | `0de45c9e7` |
| LCO-2 | low | A good payment record that could not be opened once was shown as damaged and closed every operation until the next look | closed: the page says that the wallet is not available and that trying again helps | `remediation-r2.test.ts` and `flow/payments.test.ts` "LCO-2: …" | `0de45c9e7` |
| LAP-1 | info | A checksum that the browser did not finish in a restore still told the user to take another browser | closed | `flow/session.test.ts` "LAP-1: …" | `0de45c9e7` |
| LAP-2 | info | When a restore stopped after the user had accepted a loss and before that was stored, the page still said "accepted". The shipped app never offers that acceptance | closed: the next restore asks again | `flow/session.test.ts` "LAP-2: …" | `0de45c9e7` |
| END-1 | low | A regression of `0de45c9e7`. When one payment record could not be opened for a moment at the end of a restore or of an accepted loss, everything was stored, and the page still called it failed and asked for the restore again | closed: the restore is finished and the error is shown next to it. The same moment at the start of a restore still ends it, before anything is done, and trying again helps | `flow/payments.test.ts` "END-1 END-2: …" | `ecf2e5307` |
| END-2 | info | A regression of `0de45c9e7`. The same moment after a payment was given up left the page on the question, with an error, although the payment was closed | closed: the result is shown, with the error next to it | the same tests | `ecf2e5307` |
| MAIN-10 | low | 15 RAILGUN tools, two of them gates of the workflow, did nothing and ended with success when they were started in a folder behind a symlink. `main` has repaired the same mistake in its own scripts | closed: they use the shared check of `main` | `scripts/tests/symlinked-entry.test.mjs` | `ba52f807b` |

### 10.1 Where the code of earlier branches went

| Pull request or branch | Head | What this branch has | What was left out, and why |
|---|---|---|---|
| #875 | `860cabd22` | merged; an ancestor of this branch | nothing |
| #1003 | `6f82e97df` | merged; an ancestor of this branch | nothing |
| #996 (closed, not merged) | `4c5d373ca`. The code is in its first commit `c87270bc` | the parts under `packages/external-pools` and `packages/external-pools-railgun`, as `452a32e16` | the hunks of pool-circuits, pool-prover and pool-sdk, which are frozen work of another lane, and its ACTIVE_WORK text. Also its second commit `4c5d373ca`, which only regenerates `.claude/skills/ghostpay-package-map/PACKAGE_MAP.md` |
| #1138 | `0ebf45e1` | this one commit (`external-pools`), as `2912fd27` | the other commit of that pull request (`f22e18e6`, deploy script and rehearsal) is not part of this branch and has no RAILGUN code |
| #1007 (closed, not merged) | `d0a741227` | its clean-up after a failed import is the same in `packages/external-pools/src/vault.ts` | its module `vaultRestore.ts`, its tests and its documents. `snapshot-restore.ts` from #1138 has the same purpose. The two modules were not compared line by line |
| #1013 (closed, not merged) | `57f4ac19` | an ancestor of this branch through `ae86c69c0` | nothing up to this commit |
| `nodata/quirky-franklin-vz6apa`, the branch of #1013 | `ca59fcbaedb2160f516ef288adfbbae17bc1a807` | not merged: seven commits after `57f4ac19` (30 files, +3856/-299, 2026-12-24), a second remediation of the same findings | replaced by passes 2 and 3 of this lane, which fixed the same finding ids separately |

Notes on `ca59fcbae`:
- Two differences are deliberate. The deposit gate is in the app and not in the provider
  (`packages/settlement-railgun/DEVIATIONS.md`, REG-4 row). `journalLossAcknowledged` together with OD-18 stands in for
  `acceptJournalLoss`.
- Its four donor test files were run against the code of this branch: 49 of 74 tests (settlement-railgun) and 5 of 8
  (settlement-provider) fail. The reasons are other API names, other messages, README texts and the gate difference
  above. No missing fix was found.
- That check went by finding id and by the reason of each failure, not line by line. REG-03b and DOCS-6 have no test
  with their id here.

### 10.2 Failures of the first runs on GitHub

The runs and their numbers are in `EVIDENCE.md` section 10.2.

| Test | Failed on | What is known about the cause | Repair | Passed on |
|---|---|---|---|---|
| RT-E09 (contrast) | `62c0025e1`, all five device settings | known: axe measured the fill of a button while it was still fading. The colours after the fade pass | `5c0945bb9` (test), then `39b3b76f2` and `3472996b6` from `main` (the fill does not fade any more) | `dcc58121f` with the test change only, `be2e9a639` and `c86102383` with both |
| RT-W01 "inside the runtime worker every way out is gone", in Firefox 157.0 only | `62c0025e1` and `dcc58121f` | **not known.** Playwright 1.64.1 gives the same text, "Execution context was destroyed", for almost every protocol error of an evaluate call in Firefox (exceptions: `EVIDENCE.md` section 10.2). `5c0945bb9` names the end of the worker as the cause. That is not proven: the test failed again with the change of that commit | `0b58ab817`: the test no longer uses `worker.evaluate`. Test code in front of the built worker makes the tries and answers over a BroadcastChannel | `be2e9a639`, `c86102383` |
| RT-W08 and RT-W07/RT-W08, in Chromium | `dcc58121f` | known: the tests stopped a proof after a fixed 1500 ms, and the proof was already done by then | `0b58ab817`: one whole proof is measured, and the next one is stopped at half of that time | `be2e9a639`, `c86102383` |

No code of the runtime was changed for the last two rows.

### 10.3 Limits of pass 6

- **The merge `043a00f38` and the commits after it had a review of their own.** On 2026-12-31 two agents read that merge
  and the commits `c994dd65a`, `39fa1ee35` and `4d1584ff7`, and a third one tried to refute what they found. All three
  findings were confirmed (COD-1, MRG-1, MRG-2 above). Two more agents read the repairs of these findings and the completion
  report, and a third one judged: FIX-1 to FIX-5 above, and 13 corrections of the texts.
- **Every repair after that was read again, four times.** Two readers and a judge took `69758e3b1` and `255dce73c` (seven points,
  LAST-REG-1 to LAST-SWP-3, one of them a new mistake of the repair), and the same number took `c9eba4601` and `844f3051f` (nothing
  new broken, four older points, LCO-1 to LAP-2). One reader and a judge took `0de45c9e7` (two new small mistakes, END-1 and END-2).
  One reader took `ecf2e5307` and `ba52f807b` and found nothing that they made worse, so there was nothing to judge.
- **Two older small points stay open.** Both need one failed read or write at one exact moment, and no money, record or gate is
  affected. After a payment was given up and the step behind it failed, the next payment is refused once until the wallet has
  read the records again. And an error other than "the wallet is not available now" at the very end of a restore still calls a
  restore failed that is already stored. Doing it again helps.
- **What section 9.6 left open is read now.** One reviewer of this pass had the whole difference from `9e5f0ccad` to
  `62c0025e1` as the scope. It holds the last repairs of pass 5 and both integration commits. The record of that review
  names no single check of the adapter repair `47ae541ee`. The last round read the test repairs `5c0945bb9` and
  `0b58ab817`, the repairs of V5-FIX-1, V5-FIX-2 and V5-FIX-4, W6-APPROVAL-1 and the merges `dcc58121f`, `be2e9a639` and
  `ab9028785`.
- **No second review is recorded for** the merges `9097287bf` and `8e2bf6533` with `main`, the test repair `53fce4b67`, and the documents
  after `5a61867bb`, apart from three checks of their text against the evidence. The corrections from the second check were not read again.
- **The last round did not read** the whole difference of `packages/external-pools` (vault, recovery and snapshot restore
  were reviewed in section 5.4) or the wording in Spanish, Arabic and Japanese.
- **One stop of the whole browser was tried,** once in a review, for the import of a backup file. It is not part of the
  specs.
- **A scripted wallet** stands in for a real one in every test of a replaced or lowered approval.
- **The final run** is on `ba52f807b` locally and on `ccff4b350` on GitHub. The two differ in three test files and the
  evidence files only (`EVIDENCE.md` section 10.4).
- None of this is an independent audit.
