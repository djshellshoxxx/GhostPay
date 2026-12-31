# Open pull requests, session 8 census of 2026-12-30, checked again 2026-12-31

Checked again at 19:33 UTC on 2026-12-31, after batch 12 merged (`31e91cf65`): 48 pull requests open, and each has one
row below. The table holds the census rows plus #1319, #1330 and #1339. Pull requests opened and merged in between (the
batch pull requests, #1338 and others) are not listed. Batch 11 (#1345) took in #1342, #1343 and #1344, and batch 12
(#1350) took in #1346, #1347, #1348 and #1349. None of those is a census row.

For the 16 pull requests taken up in batch 10, the disposition comes from [DISPOSITIONS.md](DISPOSITIONS.md). The `Q`
numbers are the exact owner questions there. An open row ends as merged, superseded or `blocked:` with what it waits
for.

**None of the open pull requests is ready to merge into `main` as it stands.** #1339 was the nearest; batch 10 merged its
head with two fixes (`bad4b682d`), which closed it. GitHub's `clean` label is not a gate here, because `main` has no required checks.

Batches: batch 1 (#1296) merged the pull requests marked `batch 1`. Batch 2 (#1306) took #1295, #1297, #1298, #1299,
#1300 and #1302. Batch 3 (#1318) took #1301, #1303, #1304, #1305, #1307, #1308, #1309, #1310, #1311, #1312 and #1313.
Batch 4 took #1316, #1317, #1320 and #1321. Batch 5 took #1324 and #1325. Batch 6 took #1322, #1326, #1328 and #1329.
Batch 7 (#1336) took #1334. Batch 8 (#1337) took #1314, #1315, #1331, #1332 and #1335. Batch 9 (#1340) ported changes
from branches with no pull request. Batch 10 takes #1339 and small ports from #906, #1082, #1105, #1133 and the #1152
stack. Three rows are marked `batch 1 (ported)` (#1098, #1212 and #1214), and all three are closed. #1138 lost that mark
when the batch 9 records moved it to owner decision.

| PR | head | branch | disposition | note | 2026-12-31 |
|---|---|---|---|---|---|
| #209 | `b5e2ea3e5` | claude/ghostpay-completion-audit-ot5jjm | blocked: owner decision | `.github/` changes are left (Q8, Q12, Q13) and test-only recovery checks that are not taken; the rest is on `main` | open, draft |
| #212 | `632d3819f` | claude/ghostpay-consolidation-9xhtxg-security | blocked: owner decision | only the `.github/dependabot.yml` change remains: scan the composite actions too (Q12) | open, draft |
| #217 | `986f744fc` | claude/ghostpay-consolidation-9xhtxg-feeguard | blocked: owner decision | fee-token freeze acknowledgement in contract deploy script | open, draft |
| #246 | `509a80043` | chatgpt/ghostpay-remaining-work-20261119 | blocked: owner decision | relayer hardenings, the fee-token freeze check and privacy features (Q2, Q12, Q19 to Q25, Q28); TM12 and TM15 are owner-deferred (D11c) | open, draft |
| #780 | `66813814a` | ux/audit-settings-scan-navigation | covered on main | main parts are on main in newer form (#1307 and others) | closed |
| #789 | `8ce1298ff` | integration/owner-priority-20261128 | superseded | content on main or in a newer form | open, draft |
| #835 | `1b091ad86` | salvage/tor-static-qualification-20261203 | blocked: owner decision | the owner-held Tor static kit and a Dependabot change (Q12, Q26). The bidi source guard is on `main` (#1305) and the Foundry test gate is not needed | open, draft |
| #906 | `d57edadaf` | integration/consolidation-batch3-20261209 | blocked: owner decision | device lab checks ported in batch 10; left: the fee-token freeze check (#217), the Tor kit and held workflows (Q12, Q20, Q26) | open |
| #1065 | `30758d4e6` (was `c9557697b`) | dependabot/npm_and_yarn/npm-major-022585d209 | blocked: breaking major bumps | the bumps break typecheck and touch frozen or canceled workspaces | open |
| #1070 | `a0d84f3ca` | dependabot/npm_and_yarn/parse5-8.1.1 | merged | merged with #1333 | merged |
| #1071 | `bdb95b2ac` | dependabot/github_actions/actions-d11fa0b22e | blocked: owner decision | workflow (CODEOWNERS) or release trust-root change | open |
| #1073 | `a023b95c7` | claude/exciting-knuth-eqlwae | superseded | content on main or in a newer form | open, draft |
| #1075 | `5f9c19e72` | claude/beautiful-euler-li21j2 | merged | merged with #1333 | merged |
| #1077 | `c46c013ba` | claude/bold-darwin-eddkb4 | superseded | covers `c46c013ba` only. The same branch now carries #1339 | closed |
| #1082 | `35ab7c0f8` | claude/manifest-signing | blocked: owner decision | two doc fixes ported in batch 10; left: manifest signer, recovery readers, release keys in workflows (Q16 to Q18) | open, draft |
| #1084 | `3b0038161` | claude/testnet-first-run | covered on main | first-scan start block is on main through #1303 | closed |
| #1087 | `3d21f3d28` | claude/recovery-readers | blocked: owner decision | workflow (CODEOWNERS) or release trust-root change | open, draft |
| #1090 | `ff60c40e1` | claude/direct-path-followup | covered on main | second-RPC cross-check is on main through #1299 and #1302 | closed |
| #1091 | `e31ba9dfa` | claude/release-pubkeys-ci | blocked: owner decision | workflow (CODEOWNERS) or release trust-root change | open, draft |
| #1098 | `300463506` | fix/core-sweep-pay-journal-hardening | batch 1 (ported) | content carried by lane integration/s1-agbatch-1229. Closed as superseded | closed |
| #1103 | `f418cf749` (was `f851cfcf5`) | nodata/gallant-feynman-qiwag9 | blocked: owner decision | workflow (CODEOWNERS) or release trust-root change | open |
| #1104 | `e156b7c9b` | nodata/gallant-feynman-qiwag9-ci-gate | blocked: owner decision | workflow (CODEOWNERS) or release trust-root change | open, draft |
| #1105 | `b25aaaaf9` | integration/c1-batch1 | superseded | code is on `main` and its register sentence is ported in batch 10. The `codex-action` bump is the same change as open #1071 (Q11) | open, draft |
| #1121 | `da8d140f6` | claude-web-03/tron-solana-scan-notices | blocked: owner decision | scope hold with no recorded release (Solana/TRON surface) | open, draft |
| #1124 | `9fd5738f4` | claude-web-03/solana-scan-devnet | blocked: owner decision | scope hold with no recorded release (Solana/TRON surface) | open, draft |
| #1125 | `59380fab4` | claude-web-03/solana-scan-window | blocked: owner decision | scope hold with no recorded release (Solana/TRON surface) | open, draft |
| #1127 | `05ea6e58d` | nodata/fervent-bardeen-c92xvk | blocked: owner decision | finality depths and chain matrix evidence (Q14, Q15); author asks not to merge from that branch | open |
| #1132 | `aa25cdaac` | nodata/elegant-bell-wysmax | blocked: no source yet | claim only: the one changed file is the work log entry for a dormant `chain-evidence` workspace. It is not on the owner-stopped list | open, draft |
| #1133 | `1070d76a2` | nodata/affectionate-wozniak-cbf0mn | blocked: owner decision | the owner's 2026-12-24 answer is ported in batch 10; what is left is carried from #1082, #1103, #1105, #1121, #1124 and #1127 (Q10, Q11, Q14 to Q18, Q28) | open, draft |
| #1134 | `c58b7c34a` (was `ff8813c24`) | feat/antigravity-scan-chain-and-lag-integrity | blocked: owner decision | draft, owner approval required. Gained a reorg fix and a new title since the census | open, draft |
| #1135 | `84d38f710` (was `1393cfb0c`) | feat/antigravity-payment-ux-and-reorg-integrity | blocked: owner decision | draft, owner approval required. Now holds the checkout half of HD-6 from closed #1155 | open, draft |
| #1137 | `8fecaec3e` (was `597a1cf35`) | feat/antigravity-activity-history-wiring | blocked: owner decision | PR body requires owner approval before merge | open, draft |
| #1138 | `0ebf45e17` | feat/antigravity-testnet-deploy-and-gpcs-boundary | blocked: owner decision | draft. `deploy.sh` hardening and docs are on main. Not ported: the independent-beta finality value read from chain config, and `provider-boundary.ts` and `snapshot-restore.ts` in external-pools | open, draft |
| #1139 | `04a3b3432` (was `bafb608b1`) | feat/antigravity-webkit-ens-a11y-and-rpc-dedup | blocked: owner decision | PR body requires owner approval before merge | open, draft |
| #1148 | `078ff611b` | test/antigravity-secretbox-browser-qual | blocked: owner decision | adds a workflow and dependency; qualification lane | open, draft |
| #1152 | `fc7f71d75` | integration/consolidation-20261225 | blocked: owner decision | the Bitcoin regtest sentence is ported in batch 10; the rest is held content (Q1, Q2, Q5 to Q7, Q10, Q14 to Q18, Q27, Q28). Do not merge the head | open, draft |
| #1155 | `e1fe465ba` | fix/beta-webkit-hd-c6-20261225 | covered, one part held | closed by its session: nothing is missing, but the checkout half of HD-6 is not on `main`. Held #1135 has its own form, and #1156 and #1159 carry this one | closed |
| #1156 | `f3c8d0b8c` | fix/c1-residuals-20261225 | blocked: owner decision | the HD-6 checkout half and its `release.yml` change (Q3, Q8), plus what #1152 carries | open |
| #1159 | `d7fab826c` | fix/stack-sweep-ci-1156 | blocked: owner decision | the HD-6 checkout half (Q3), plus what #1152 carries. Do not take its `release.yml` form. The lock rule gap recorded earlier is not real (read, not run) | open |
| #1165 | `919c88387` | feature/complete-payment-activity | blocked: owner decision | depends on held #1137 | open, draft |
| #1187 | `dfca6c80d` | integration/antigravity-batch-8-20261226 | blocked: owner decision | only same or older copies of #1134, #1135 and #1139 (Q1 to Q4, Q7). Do not merge the head | open |
| #1188 | `af7afdb70` | integration/antigravity-batch-9-20261226 | blocked: owner decision | #1187's content, the #1138 verifier part, older #1103 workflow changes and a Tor path filter (Q1 to Q4, Q6, Q7, Q9, Q10). Do not merge the head | open |
| #1189 | `0a7afa8bf` | integration/antigravity-batch-10-20261226 | blocked: owner decision | nothing of its own is missing from `main`; it carries #1188 (Q1 to Q4, Q6, Q7, Q9, Q10). Do not merge the head | open |
| #1190 | `a6276a5fb` | integration/antigravity-batch-11-20261226 | blocked: owner decision | its dormant activity history is #1137 (Q5); the rest is carried stack content (Q1 to Q4, Q6, Q7, Q9, Q10). Do not merge the head | open |
| #1191 | `f65e40c0b` | fix/hardening-1148-secretbox-browser | blocked: owner decision | adds a workflow and dependency; qualification lane | open |
| #1192 | `d7b950d88` (was `e6bc87337`) | nodata/project-thread-wdzfxp | blocked: permanent tracker | never merge | open, draft |
| #1207 | `df02da69c` | test/await-checkpoint-1227 | covered on main | Start-scan focus is on main through #1304 | closed |
| #1212 | `1ab4cef38` | fix/batch11-solana-memos-test-1227 | batch 1 (ported) | hardening re-ported onto main scan.ts; the scope-held feature is not included. Closed as superseded | closed |
| #1214 | `f3e04ea46` | fix/batch11-solana-zeroize-1227 | batch 1 (ported) | hardening re-ported onto main scan.ts; the scope-held feature is not included. Closed as superseded | closed |
| #1229 | `2535907a3` | test/strict-scan-rpc-1227 | blocked: owner decision | depends on held #1134 | open |
| #1232 | `f8f5e0905` | fix/activity-language-1227 | blocked: owner decision | depends on held #1137 | open |
| #1233 | `0b9c94501` | integration/consolidation-batch-12-20261227 | blocked: owner decision | nothing of its own is missing from `main`; it carries held drafts and the Tor path filter (Q1 to Q7, Q9, Q10). Do not merge the head | open |
| #1234 | `75124f05e` (was `fbce86e9e`) | fix/ci-concurrency-checks-1227 | blocked: owner decision | workflow (CODEOWNERS) or release trust-root change (Q33) | open |
| #1244 | `9d4f88acb` | dependabot/npm_and_yarn/npm-minor-patch-b913b52a45 | dependency: replaced | closed; #1319 is open in its place | closed |
| #1249 | `87e377a32` (was `28549b9bb`) | chore/agent-long-term-context-stack | blocked: owner decision | agent configuration change; open review findings (Q34) | open |
| #1252 | `472cb18f7` | integration/session1-core-1228 | blocked: held ancestry | never merge; eligible parts ported separately | open |
| #1258 | `47d1fa0bf` | fix/ux-vault-encode-validation-1228 | batch 1 | merged by head SHA | merged |
| #1265 | `87e161f31` | fix/offline-recovery-gpa-parity-1228 | batch 1 | merged by head SHA | merged |
| #1266 | `dc5a5ee3a` | fix/tor-onion-http-indexer-1228 | batch 1 | merged by head SHA | merged |
| #1267 | `c56753d40` | fix/camera-readback-notice-1229 | batch 1 | merged by head SHA | merged |
| #1268 | `0ebebe14a` | fix/bundle-scan-env-object-1229 | batch 1 | merged by head SHA | merged |
| #1269 | `ad2b662d3` | fix/s4-docs-code-sync-1229 | batch 1 | merged by head SHA | merged |
| #1270 | `3733e605b` | fix/s4-sdk-cli-parity-1229 | batch 1 | merged by head SHA | merged |
| #1271 | `fff12daed` | fix/s4-local-ci-parity-1229 | batch 1 | merged by head SHA | merged |
| #1272 | `1864d48cd` | fix/s4-registry-ux-a11y-1229 | batch 1 | merged by head SHA | merged |
| #1273 | `e32a9132d` | fix/s4-stealth-backup-ux-1229 | batch 1 | merged by head SHA | merged |
| #1274 | `4a42b7cce` | fix/s4-guide-tokens-a11y-1229 | batch 1 | merged by head SHA | merged |
| #1275 | `ff2b11b38` | fix/s4-i18n-fallback-lang-1229 | batch 1 | merged by head SHA | merged |
| #1276 | `a7d13bfc6` | fix/s4-status-error-a11y-1229 | batch 1 | merged by head SHA | merged |
| #1277 | `fccd2272b` | fix/s4-lang-picker-error-ui-1229 | batch 1 | merged by head SHA | merged |
| #1278 | `afc2b038a` | fix/s4-docs-sync-wave2-1229 | batch 1 | merged by head SHA | merged |
| #1279 | `363ae1a6b` | fix/s4-tools-a11y-1229 | batch 1 | merged by head SHA | merged |
| #1280 | `91a4dcfa9` | fix/s4-secret-portable-ux-1229 | batch 1 | merged by head SHA | merged |
| #1281 | `c7d617022` | fix/s4-receipt-qr-ux-1229 | batch 1 | merged by head SHA | merged |
| #1282 | `02126117f` | fix/s4-backup-inventory-layout-1229 | batch 1 | merged by head SHA | merged |
| #1283 | `64aa0919c` | fix/preflight-terminal-output-1229 | batch 1 | merged by head SHA | merged |
| #1284 | `e58f3e7f2` | integration/s1-batch-b-1229 | superseded by batch 1 | batch 1 was composed from the same source heads without #1121/#1124/#1125 | open, draft |
| #1285 | `d2d57a278` | fix/rpc-retry-after-1229 | batch 1 | merged by head SHA | merged |
| #1286 | `8c0b71e5f` | test/crash-midwrite-1229 | batch 1 | merged by head SHA | merged |
| #1287 | `199d1c8a5` | fix/checkout-approval-evidence-1229 | batch 1 | merged by head SHA | merged |
| #1288 | `ab4926c0e` | fix/settings-websocket-blocker-1229 | batch 1 | merged by head SHA | merged |
| #1289 | `2a30d8434` | fix/release-pages-verifiers-1229 | batch 1 | merged by head SHA | merged |
| #1290 | `8f9332923` | fix/core-pay-sweep-safety-1229 | batch 1 | merged by head SHA | merged |
| #1291 | `1abd77822` | fix/net-transport-cli-reader-hardening-1229 | batch 1 | merged by head SHA | merged |
| #1292 | `314780318` | fix/core-reconciliation-scan-vault-1229 | superseded | closed as superseded, proof table on the pull request | closed |
| #1293 | `63baacfba` (was `301805caa`) | nodata/compassionate-galileo-fpwnz5 | merged | merged 2026-12-31 as `e751d7f61` | merged |
| #1294 | `d109abec1` (was `be2e9a639`) | nodata/admiring-newton-o2ftw0 | blocked: owner decision | draft until the owner answers OD-09, OD-22, OD-23 and OD-25 (Q36); OD-26 is resolved. The owner instruction of 2026-12-30 that it cites is recorded only on its branch, not on `main`. RAILGUN stays held here. 500 files | open, draft |
| #1295 | `4b9772999` (was `4843bb359`) | nodata/magical-davinci-lcdekq | merged | merged with batch 2 | merged |
| #1319 | `a9b760e9e` (was `d904f0aa5`) | dependabot/npm_and_yarn/npm-minor-patch-ef9b12c38e | blocked: owner decision | rebased on 2026-12-31; two viem copies, a stale `ws` entry and a missing coverage plugin; 34 checks fail (Q29 to Q31) | open |
| #1330 | `3df47468d` | nodata/gallant-feynman-qiwag9-ai-schedules | blocked: owner decision | workflow change: the two AI workflows start by manual dispatch only (Q35) | open |
| #1339 | `845a2075d` | claude/bold-darwin-eddkb4 | merged | in batch 10 (`bad4b682d`) with two `make-manifest` fixes | closed |
