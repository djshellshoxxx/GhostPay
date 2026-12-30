# Consolidation ledger, session 8 (2026-12-30)

Claim: `GP-1230-S8-CONSOLIDATION` on `automation/ghostpay-work-claims`. Takes over Session 1's merge queue and yields it
back if Session 1 returns. Merges go through `automation/ghostpay-integration-lock`.

Companion files: [open pull requests](open-prs.md), [branch classification](branches.tsv) and
[release readiness](RELEASE_READINESS.md).

## Batch 1

Merged on 2026-12-30 as `43937dc76735df3cb885709c0c7af08d5081ff92` through #1296, under lock generation 106. The merged
tree matches the tested head `a2aab777d`: 43 checks passed, 3 deploy or release jobs skipped, 1 neutral.
`ts-test (web)` finished in 19 minutes (the previous `main` run was cancelled at the 30 minute limit). The `main` run after the merge passed all 29 checks,
with `ts-test (web)` at 24 minutes.
27 source pull requests closed as merged. #1284 stays open: its only unmerged work is the held Solana and TRON scan work
(#1121, #1124, #1125), and its tweak wipe fix is already on `main` with tests.

Base `6deec10b0d89909f70e57fc72a2728a711217a92`. Source heads are merged with merge commits, so their history is kept.

Contents:

- Web test time fix for the 30 minute `ts-test (web)` limit (`fix/test-time-key-derivation-1229`), plus the focus
  assertion fix from #1292 in `Sweep.recoveryUx.test.tsx`.
- Pull requests #1258, #1265 to #1283, #1285 to #1291.
- Lanes `integration/s1-{agbatch,old,dec24,stack1225,1252rest}-1229`.
- Session 6 branches: relayer fee floor, small fixes, wallet add chain, seller keys UX, print QR CSS, mobile shell,
  portable bundle and sweep records backup.
- Ported during consolidation: Solana tweak wipe and memo caps (from #1214 and #1212), sweep priority fee floor for
  Polygon and BNB Smart Chain (from `integration/ux-recovery-stack-20261203-r2`).

Not included, on purpose: the Solana scan-window feature (#1121, #1124, #1125) and everything listed under owner
decisions.

## Batch 2

- #1297 (scan confirms the network before payments are shown or saved) and #1300 (CLI key-derivation tests run without
  coverage).
- #1295 insufficient-funds preflight (Session 7), after three review rounds.
- #1298, #1299 and #1302 (Session 2): the direct sweep review shows the fee cap and is used once, and the second RPC
  cross-check is kept after direct consent in checkout and Sweep. #1298 and #1299 were first sent back and fixed.
- The first head of this batch failed two browser tests (`core-journey.spec.ts`, accepted late payment after a reorg),
  caused by #1297. Session 2 fixed it in `641ce7efa`; reproduced and confirmed locally (2 failed before, 9 of 9 after).
- parse5 8.0.1 to 8.1.1 (from #1070), which clears the one high `npm audit` finding, plus `@testing-library/user-event`,
  `@types/react` and `axe-core` patch updates (from #1105 and #1244). All dev only.
- Left out of #1244: viem (needs its own change), tooling and noble or scure updates (frozen and canceled workspaces pin
  the old versions), and updates with no need behind them.

## Ownership of work outside batch 1

| Work | Owner | State |
|---|---|---|
| #1292 reconciliation and vault fixes | reconciliation session | needs test fixes |
| #1308 restore from backup | reconciliation session | review asks for one fix, batch 3 |
| #1301, #1303, #1304, #1305, #1307 | Session 2 | ready, batch 3 |
| #1293 Privacy Pools V1 | its own session | merges itself under the lock |
| Pay resume | Session 6 | claimed |

## Owner decisions

1. #1134, #1135, #1137, #1139: approve or reject. They block #1155's proof bridge, #1165, #1187 to #1190, #1229, #1232
   and #1233.
2. Solana scan-window feature (#1121, #1124, #1125): release the scope hold or close.
3. Duplicate second RPC is accepted as a cross-check (C5-NET-1 in `docs/engineering/SECURITY_FINDINGS.md`). The fix
   depends on a helper that exists only in held #1139.
4. Workflow changes: #1103, #1104, #1234 (and the 60 minute web shard commit `24dd26e4c`), #1071, `release.yml` from
   #1156, the release public keys in #1091, publishing recovery readers in #1087, manifest signing in #1082.
5. #1249 agent configuration: it disables security plugins and carries a wrong negative-knowledge record.
6. #1127 finality depths.
7. #217 fee-token freeze acknowledgement, #212 dependabot scope, #1148 and #1191 secret-box browser lane, #835 Tor
   static kit.
8. The 2026-12-29 supplemental directive (RAILGUN, gas sponsorship and more) appears only in a document on an unmerged
   branch. It is treated as not approved.

## Follow-up backlog (not lost, not yet ported)

- Relayed sweep ignores the relayer's quote lifetime and deadline window (relayer paused).
- Vault import allows 10,000,000 PBKDF2 iterations before authentication; an older branch capped it at 1,000,000.
  Fixed in open #1305.
- Relayer per-client and per-peer limits, high-S signature refusal (relayer paused).
- Fiat price age is not bounded by the feed heartbeat (F13, stopped by the owner).
- Unsaved settings leave guard (#780, open #1307) and bidi source guard (#835, open #1305).
- Dependencies: viem from #1244 needs its own change; tooling updates wait on the frozen and canceled workspaces; #1065
  is not mergeable as is. A moderate `minimatch` advisory remains through the `mocha` override.

## Method and limits

Pull requests and branches were compared by ancestry, patch equivalence, merge-tree result and, for leaf branches, by
added product lines absent from the candidate, then read by review agents. The line comparison can miss a behaviour that
was rewritten and lost. Branches marked superseded by earlier ledgers were not all re-read line by line. No live network
was used apart from read-only public RPC reads to check fee minimums. Release status stays NO-GO.
