# Coordinator facts (GP-RAILGUN-01), as of 2026-12-16

Repo: djshellshoxxx/GhostPay. Integration branch `nodata/quirky-franklin-vz6apa`, base main d428dffc57472149bf64bfced016965a972e3b7a.
Draft PR: https://github.com/djshellshoxxx/GhostPay/pull/1013 (not merged; no merge authorization).

Owner decisions on record:
- GP-CS-001 rev3 (commit 0799da94, PR #990), D1: "Evaluate RAILGUN; block activation pending independently verified BN254 security resolution".
- Owner scope note 2026-12-15 (open PR #1008): Privacy Pools v2 selected (paused), "RAILGUN is deferred", FHE canceled, custom P14 frozen.
  CONFLICT: the 2026-12-16 mission asks to implement and qualify RAILGUN now. All RAILGUN work here is dormant, disabled by default,
  unrouted, synthetic/testnet only; owner must ratify which instruction governs.

Integration commits (pushed unless noted): bf7298d6 ACTIVE_WORK claim; 533f94a0 W1 harness; 90d72ee6 W2 settlement-provider;
506a24d7 settlement-railgun scaffold; be27441f CodeQL polynomial-ReDoS fix; fb183d7a package map; a333c5bb W3 adapter;
7a323109 W4 recovery; 45470b92 merge; 99456de8 W1c (via merge f17f796f); cc9fc499 W5 browser harness; a781826d W5 UI;
0bec6764 ui-model export (CI on 45470b92: 45 success, 3 skipped, 1 neutral). 96f099b3 RESEARCH.md corrections (local, not yet pushed).

Tooling notes:
- Trail of Bits plugin/skills: not available in this environment (SearchPlugins found none). Used instead: claude-security
  methodology, ghostpay-security-invariants skill, Trail of Bits public guidance (Building Secure Contracts) by reference in W6.
- Context7 used: /railgun-community/wallet, /websites/railgun.
- "Mats engineering skills": not found under that name; used zizi-skills / superpowers engineering skills as the available alternative.
- Caveman: used for worker briefs/reports.

Pinned upstream: @railgun-community/wallet 11.3.5, engine 9.9.1, shared-models 8.2.3, snarkjs 0.7.6,
waku-broadcaster-client-web 10.0.1, circomlibjs 0.1.7 (harness Poseidon bytecode), contract Railgun-Privacy/contract
@36bcf5ed7cf94bfafb6e1a303e1832c769c16780 (harness); Sepolia-deployed impl matches upstream 4beb117/665a08e modulo links+metadata.
Foundry 1.8.5 (sha256 6c66ffcc55fa4249197721baa3098bc208014ea1d8aa04b2ed50ac6bccffb226).

W6 independent review: 4 lenses (crypto, authz, recovery-privacy, supply-config) + adversarial verifier per lens;
43 findings: 0 critical, 0 high, 9 medium (after verification: 4 medium, 20 low, 19 info by verifier severity), rest low/info. Files:
/tmp/claude-0/s/075276588083/scratchpad/w6/w6-result.json. Remediation round 1 in progress (A provider, B adapter, C recovery).

Pre-existing repo issues not owned here: THIRD_PARTY.md `--check` fails on main d428dffc too (drift owned by PR #1011).
apps/web/scripts/localBuildProfile.mjs lean guard lacks settlement-* (W6S-07); open PRs #929 and #906 touch that file, so not edited here.

## Correction (2026-12-16, AUDIT.md verifier)
- W6 pass 2 fix-verification tally: 79 entries = 70 HOLDS / 9 PARTIAL / 0 BROKEN (by distinct id: pass-1 ids 37 HOLDS / 6 PARTIAL; other ids 18 HOLDS / 3 PARTIAL). The coordinator's earlier chat figure "64 HOLDS / 5 PARTIAL" was wrong.
- Pass 2 new findings: 27, all CONFIRMED; finder 6/13/8, verifier 5 medium / 11 low / 11 info.
- "Independent" in OWNER_DECISIONS/EVIDENCE/PRIVACY/briefs = separate review agents in the same session; not third-party. AUDIT.md states this.
