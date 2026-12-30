# GP-RAILGUN-01 security review record (W6 pass 1, R1, W6 pass 2)

Status: review record for the owner. It approves, activates or merges nothing. RAILGUN stays dormant, disabled by
default (`sp:activation.ts:45`) and synthetic/testnet only.
Date: 2026-12-16. Repository head described: `2e3b66a1` on `nodata/quirky-franklin-vz6apa`.

**What this is not.** This is not a professional security audit and not an independent third-party audit. It is an
AI-assisted, multi-agent review with adversarial verification. The review agents ran in the same project session as the
agents that wrote and remediated the code (section 1.1). None of the sources records a review of this integration by
an outside firm or person; `OWNER_DECISIONS.md:200` calls W6 "an internal review". (OD-04 separately records that no
upstream RAILGUN audit report could be retrieved, `OWNER_DECISIONS.md:196`.) No "audited" or "secure" claim may be
made from this document. Other qualification documents and briefs call W6 or pass 2 an "independent review"
(`OWNER_DECISIONS.md:28-29`, `:46`, `EVIDENCE.md:71`, `PRIVACY.md:49`, `sources/REMEDIATION.md:7`,
`sources/REMEDIATION2.md:9`, `rep:coordinator-facts.md:29`). There it only means separate review agents in the same
session, not independence from the authors.

## How to read this document

Code baseline:
- Code at `2e3b66a1` is the same as at `6867d3e1`: `git diff 6867d3e1 2e3b66a1 -- packages apps tools` is empty.
  `b6de12eb` and `2e3b66a1` change only `docs/`.
- So pass-2 `file:line` references, which were made against `6867d3e1`, are also valid at `2e3b66a1`.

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
| `ODA`, `ODC` | `OWNER_DECISIONS.md` Appendix A (R1 status per W6 finding) and Appendix C (R1 decision id to OD) |
| `rep:<file>` | worker report `sources/reports/<file>` |
| `sp:` `rg:` `rec:` | `packages/settlement-provider/src/`, `packages/settlement-railgun/src/`, `packages/settlement-railgun/src/recovery/` |
| `web:` `h:` | `apps/web/src/features/future/railgun-settlement/`, `tools/railgun-qualification/` |
| `sp-dev:n` `rg-dev:n` `h-dev:n` `rec-readme:n` | line n of the settlement-provider, settlement-railgun or harness `DEVIATIONS.md`, or of `rg:recovery/README.md` |

All repository `path:line` references are at `2e3b66a1`. A test is cited by its quoted name (shortened with "…") and
the `path:line` of its `it(`/`test(` call.

---

## 1. Method and limits

### 1.1 Who reviewed, and how independent it was

- Every agent was an AI agent working in one project session:
  - The pass-1 reviewers' PoCs are under the session scratch directory `/tmp/claude-0/s/075276588083/scratchpad/w6/`
    (`P1[1].checked[0]`).
  - The R1 remediation brief points its workers at the same directory (`sources/REMEDIATION.md` "Inputs").
  - R1 commits carry the trailers `Co-Authored-By: Claude Opus 5.5` and `Claude-Session: …`: required by
    `sources/REMEDIATION.md` principle 8, and present on every R1 commit named in `OWNER_DECISIONS.md:10-12` and on
    `48938cc4` (`git log`, read-only).
  - Pass 2 used the same scratch tree (`P2[0..3].review.notes`).
- What was kept separate:
  - The review agents were separate agent runs from the workers that wrote the code. Those workers used their own
    worktrees (for example `/home/user/wt/w3-adapter`, `rep:phase2a-2.md`; `/home/user/wt/w5-ui`, `rep:phase2a-3.md`).
  - The reviewers worked in a separate worktree, `/home/user/wt/w6-audit`. In pass 1 the authz lens states a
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
- Merged in `48938cc4`; the last code commit is `6867d3e1` (`OWNER_DECISIONS.md:9-13`).
- CI on `6867d3e1`, run on its merge ref `bc9244a`: 49 check runs (45 success, 3 skipped, 1 neutral, 0 failure);
  settlement-provider 164/164, settlement-railgun 354/354 (`EVIDENCE.md` section 3.6). CI does not run the harness
  (`EVIDENCE.md:345-348`).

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

### 1.5 What was not covered

| Area | Status | Source |
|---|---|---|
| Live POI node / PPOI aggregator | Not exercised. The recovery-privacy lens made no network calls (other pass-1 lenses made read-only Sepolia calls); the committed Sepolia run did not run the POI probe. An earlier accidental R1-D run sent one `ppoi_health` POST, which the egress proxy refused | `P1[2].checked[15]`; `P1[0].checked[2]`; `EVIDENCE.md` section 2.3 (`readOnly`, POI probe not run, "Disclosure") |
| Waku broadcaster | Not installed or run in the harness; only fakes. The waku client tarball was read, not executed | `EVIDENCE.md:111-112`; `P1[2].checked[8]`; `rep:phase2a-2.md:80` |
| Sepolia transactions | None sent. Sepolia was used only for `eth_call`/`getCode`/`getStorageAt`/`getLogs`; every send targeted local anvil 31337 | `P1[3].checked[13]`; `P2[1].review.notes` |
| Browsers other than headless Chromium 158 | NOT TESTED: headed Chromium, Firefox, WebKit/Safari, Tor Browser, physical mobile. Mobile numbers are CDP emulation only | `EVIDENCE.md:619-623`, `:568` |
| Circuits and trusted setup | Not reviewed. Vkey digests were matched to on-chain keys (54/54). Circuit soundness, the setup ceremony and its participants were not examined [UNVERIFIED]. No circuit licence was found | `P1[0].checked[2]`; `RESEARCH.md:116`; `EVIDENCE.md` section 1.5; OD-04 |
| Upstream contract audit | Not performed, and no upstream audit report could be retrieved. The contracts were read only where the adapter depends on them (signal order, fee math, proxy slots). The deployed Sepolia implementation matches upstream `4beb117f`, not the `36bcf5ed` source used in local tests | `RESEARCH.md:184-194`; `P1[0].checked[0]`, `P1[1].checked[14]`, `P1[3].checked[9]`; OD-04, OD-06 |
| W5 browser harness (`h:browser/`) | Not named as reviewed by either pass (0 matches for `browser/` in `P1` and `P2`). R1 did not change it (OD-11 facts) | grep of both JSON files |
| Anvil E2E re-run in pass 2 | Not re-run by any pass-2 lens (`P2[0]`: not run; `P2[1]`: "Not re-run by me"; `P2[2]`, `P2[3]`: no anvil). `P2[1]` checked only the internal consistency of the committed evidence | `P2[0..3].review.notes` |
| Real IndexedDB loss, encrypted persistent engine DB | NOT TESTED (memdown only) | `EVIDENCE.md:687-689` |
| PoC sources | Kept in session scratch, not committed (no W6 PoC file in `git ls-files`). The committed JSON records the commands and outputs | `P1[1].checked[1]`; `OWNER_DECISIONS.md:51` |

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
- **R1 status**: from `ODA`, which `OWNER_DECISIONS.md` checked against the code. ACCEPTED-RESIDUAL is R1's label
  for a kept gap; the owner has accepted none of them (`OWNER_DECISIONS.md:19`; FV-03). R1 ids of kind "default"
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
| RG-DOC-01 | recovery-privacy | 2.9/9 | low / CONFIRMED | Research privacy table overclaimed what Waku relaying and self-submission hide, and left the mnemonic-password capability [UNVERIFIED] | FIXED (documentation) | `96f099b3`, `01d001b3` | none (documentation; `RESEARCH.md:230`) | 1.18 H | none |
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
  (`OWNER_DECISIONS.md:9`). Whether this closes FV2-04 and FV-04 has not been re-reviewed.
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

## 5. R2 remediation and pass 3

No R2 or pass-3 result is recorded at `2e3b66a1`.
- The head holds the R2 brief (`sources/REMEDIATION2.md`) and the R2 work-package split (`sources/w6b/wp2-*.json`),
  but no R2 code commit: `git log --oneline 6867d3e1..2e3b66a1` lists only `b6de12eb` and `2e3b66a1`, both docs-only
  (see "How to read this document").
- No pass-3 result exists in `sources/`.
- So at `2e3b66a1` every pass-2 finding in section 4.4 is open. This section must be rewritten from the R2 commits
  and the pass-3 result once they exist.

---

## 6. Residual risks accepted pending owner decisions

None of these is accepted yet. The owner must decide each one through the OD named (`OWNER_DECISIONS.md` summary
table). The "pass-2 note" column names open pass-2 findings that touch the same residual.

| Residual | Recorded as (`ODC` source) | Findings | OD | Pass-2 note |
|---|---|---|---|---|
| POI status is asserted by the local wallet engine; a lying port is not detected (list keys and refresh age are pinned) | R1-W1c-D1, ACCEPTED-RESIDUAL (`rg-dev:29`) | W1c D1, W6-05 | OD-07 | 0.30 HOLDS |
| A signed but unbroadcast tx has no deadline; an abandoned attempt may still land; a retried deposit can pay twice | R1-W6-04 (`sp-dev:34`), R1-W6-04-DEPOSIT (`rg-dev:30`), R1-W6-04-RETRY (`rg-dev:32`), R1-INT-W6-04 (`sp-dev:53`, `rg-dev:57`), R1-INT-RETRY-TREE (`rg-dev:59`), R1-W6-04 restore (`rec-readme:303-304`), R1-F-WATCHED (`rg:ui-model.ts:21`) | W6-04, W6-01, W1c INFO abandon | OD-14 | REG-03, REG-08, REG-08b, FV2-03 open |
| Duplicate-payment guard is only as atomic as the journal port | R1-W6-09, ACCEPTED-RESIDUAL (`sp-dev:36`) | W6-09 | OD-14 | REG-02, REG-09 open |
| Approval-record authentication: no scheme or key chosen; the legacy unbound API stays unauthenticated; 0.1.0 approvals void | R1-W6S-10 (`sp-dev:38`), R1-W6-07 (`sp-dev:37`), R1-VERSION (`rg-dev:44`), R1-F-AUTH (`rg:ui-model.ts:18`) | W6S-10, W6-07 | OD-13 | REG-INFO-2 open |
| `confirmed` means included at depth, not delivered; no payee acknowledgement | R1-W6-CRYPTO-01, ACCEPTED-RESIDUAL (`rg-dev:33`) | W6-CRYPTO-01 | OD-15 | none |
| Upstream fee governance window: fee can change (cap 50%) between quote and inclusion; reconcile only flags it afterwards | R1-W6-CRYPTO-04, ACCEPTED-RESIDUAL (`rg-dev:36`), R1-F-FEE-BLOCK (`rg:ui-model.ts:22`) | W6-CRYPTO-04 | OD-16 | docs item 2 (`r2-items-from-docs.md:4`) |
| A verifier that special-cases the KAT inputs is not detectable | R1-W6-CRYPTO-03, ACCEPTED-RESIDUAL (`rg-dev:35`) | W6-CRYPTO-03 | OD-19 | REG-07 open |
| Artifact digests are port-attested in the package (measured only in the harness port) | R1-W6S-06, ACCEPTED-RESIDUAL (`rg-dev:37`), harness P2 (`h-dev:40`) | W6-CRYPTO-06, W6S-06 | OD-19 | REG-INFO-1 open |
| Engine keeps decrypted notes in plaintext at rest | R1-RG-PRIV-02 (`rg-dev:40`), R1-INT-RG-PRIV-02 (`sp-dev:52`, `rg-dev:58`), harness P1 (`h-dev:39`), R1-F-OBSERVER, R1-F-DEVICE-ACK, R1-F-ERRORS (`rg:ui-model.ts:12-15`, `:23`) | RG-PRIV-02 | OD-12 | none |
| Restore session key and wallet fingerprint are computable from the public 0zk address | R1-RG-PRIV-03, ACCEPTED-RESIDUAL (`rec-readme:294-295`) | RG-PRIV-03 | OD-12 | none |
| Rollback to an older inventory is undetected if the session store is also lost; empty-journal detection needs `journalRecordCount` | R1-RG-REC-01 residual and gate F1b (`rec-readme:288-292`) | RG-REC-01 | OD-18 | REG-4, REG-2 open |
| Restore binds a receipt by target, calldata and effect, not by sender | R1-W6-03 (`rec-readme:296-302`) | W6-03 | OD-18 (abandon: OD-14) | REG-1 open; docs item 6 (`r2-items-from-docs.md:8`) |
| Backup confirmations have no default maximum age | R1-RG-REC-03, default (`rec-readme:293`) | RG-REC-03 | OD-18 | FV-01, REG-3 open |
| Finality floor of 12 confirmations off 31337; spend gate and retry policy defaults | R1-floor, OWNER DECISION (`sp-dev:43`), R1-W6-10 (`rg-dev:39`), R1-RG-REC-02 (`rg-dev:41`) | W6-10, RG-REC-02 | OD-18 | FV2-03 (relates to W6-10) open |
| Read-only probes (prepare, availability, checkEligibility) may contact services before consent | R1-W6-02, default (`rg-dev:38`), R1-F-CONSENT (`rg:ui-model.ts:16-17`) | W6-02, RG-PRIV-01 | OD-17 | docs items 3 and 4 (`r2-items-from-docs.md:5-6`) |
| Production CSP blocks the SDK; the synchronous runtime probe is only a hint; watchdog defaults; an aborted SDK call keeps running | R1-W5 (`sp-dev:42`, `rg-dev:42`), harness P3 (`h-dev:41`), R1-F-RUNTIME (`rg:ui-model.ts:19-20`) | W5 findings 1, 2, 4 | OD-10, OD-20 | REG-INFO-2 open |
| Default proving posts witness data to Web Workers | no R1 id; no in-product prover | W5 finding 3 | OD-11 | none |
| poseidon-lite 0.3.0 and @scure/base 1.2.6 have no ADR-0004 exception; THIRD_PARTY.md drift | R1-W6-CRYPTO-05 / W6S-03 (`rg-dev:45`) | W6-CRYPTO-05, W6S-03 | OD-09 (blocks merge) | FV-03: not accepted by the owner |
| GPL-3.0 / LGPL-3.0 licence gate for any shipped client; snarkjs resolution for the CI test | W6S-09 BLOCKER; R1-W6S-05, OWNER DECISION (`rg-dev:43`) | W6S-09, W6S-05 | OD-03 | none |
| Lean-build guard does not name settlement-* | open (only the own-folder guard exists) | W6S-07 | OD-21 | FV-02 |
| No audit policy for the harness npm tree | open | W6S-08 | OD-22 | none |
| Deployed Sepolia implementation (`4beb117f`) differs from the locally tested source (`36bcf5ed`); descriptor provenance text names only `36bcf5ed` (`rg:provider.ts:357`) | open text gap | W6S-01 | OD-06 | docs item 1 (`r2-items-from-docs.md:3`) |
| BN254 security level (activation blocked by GP-CS-001 D1) | no R1 id | none (`BN254.md`) | OD-02 | none |
| No audit report and no independently verified trusted-setup transcript | no R1 id | none (section 1.5) | OD-04 | none |
| Only headless Chromium was tested | no R1 id | none (section 1.5) | OD-20 | none |

Other R1 decision ids (for example the default R1-W6-CRYPTO-02 and the test-only R1-INT-TESTKIT, kind "none") are
listed with their kind and OD in `ODC`.
