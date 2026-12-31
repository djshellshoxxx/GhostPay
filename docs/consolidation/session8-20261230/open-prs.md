# Open pull requests, session 8 census of 2026-12-30

Update: batch 1 (#1296) merged the same day. The 27 pull requests marked `batch 1` are now closed as merged. The four
marked `batch 1 (ported)` (#1098, #1138, #1212, #1214) are still open.

Later the same day: batch 2 (#1306) merged #1295, #1297, #1298, #1299, #1300 and #1302. Batch 3 takes #1301, #1303,
#1304, #1305, #1307, #1308, #1309, #1310, #1311, #1312 and #1313. #1314 and #1315 were sent back. #1292 and #1293 stay
with their own sessions. Batch 3 (#1318) merged. Batch 4 takes #1316, #1317, #1320 and #1321; #1319 stays open. Batch 5 takes #1324 and #1325. Batch 6 takes #1322, #1326, #1328 and #1329; #1314 and #1315 were sent back again. Batch 7 (#1336) takes #1334, and batch 8 takes #1314, #1315, #1331,
#1332 and #1335. #1292 was later closed as superseded. The table below is the first census and does not list pull requests opened after it.

| PR | head | branch | disposition | note |
|---|---|---|---|---|
| #209 | `b5e2ea3e5` | claude/ghostpay-completion-audit-ot5jjm | partly superseded | leftover: deploy docs and smoke origin check |
| #212 | `632d3819f` | claude/ghostpay-consolidation-9xhtxg-security | owner decision | only a CODEOWNERS dependabot file remains |
| #217 | `986f744fc` | claude/ghostpay-consolidation-9xhtxg-feeguard | owner decision | fee-token freeze acknowledgement in contract deploy script |
| #246 | `509a80043` | chatgpt/ghostpay-remaining-work-20261119 | excluded scope | owner-stopped or dormant product |
| #780 | `66813814a` | ux/audit-settings-scan-navigation | partly superseded | leftover: unsaved-settings leave guard |
| #789 | `8ce1298ff` | integration/owner-priority-20261128 | superseded | content on main or in a newer form |
| #835 | `1b091ad86` | salvage/tor-static-qualification-20261203 | partly superseded | leftover: bidi source guard; tor-static kit is owner-held |
| #906 | `d57edadaf` | integration/consolidation-batch3-20261209 | partly superseded | relayer fee floor is in batch 1; fee acknowledgement follows #217 |
| #1065 | `c9557697b` | dependabot/npm_and_yarn/npm-major-022585d209 | dependency: blocked | major bumps break typecheck and touch frozen or canceled workspaces |
| #1070 | `a0d84f3ca` | dependabot/npm_and_yarn/parse5-8.1.1 | dependency: needs work | regenerate THIRD_PARTY.md, run CI |
| #1071 | `bdb95b2ac` | dependabot/github_actions/actions-d11fa0b22e | owner decision | workflow (CODEOWNERS) or release trust-root change |
| #1073 | `a023b95c7` | claude/exciting-knuth-eqlwae | superseded | content on main or in a newer form |
| #1075 | `5f9c19e72` | claude/beautiful-euler-li21j2 | superseded | content on main or in a newer form |
| #1077 | `c46c013ba` | claude/bold-darwin-eddkb4 | superseded | content on main or in a newer form |
| #1082 | `35ab7c0f8` | claude/manifest-signing | partly superseded | umbrella of #1084/#1087/#1090/#1091; manifest signer needs owner |
| #1084 | `3b0038161` | claude/testnet-first-run | open: claimed | first-scan start block not ported yet (Session 2 claim SCANSTART) |
| #1087 | `3d21f3d28` | claude/recovery-readers | owner decision | workflow (CODEOWNERS) or release trust-root change |
| #1090 | `ff60c40e1` | claude/direct-path-followup | open: claimed | second-RPC cross-check not ported yet (Session 2 claim) |
| #1091 | `e31ba9dfa` | claude/release-pubkeys-ci | owner decision | workflow (CODEOWNERS) or release trust-root change |
| #1098 | `300463506` | fix/core-sweep-pay-journal-hardening | batch 1 (ported) | content carried by lane integration/s1-agbatch-1229 |
| #1103 | `f851cfcf5` | nodata/gallant-feynman-qiwag9 | owner decision | workflow (CODEOWNERS) or release trust-root change |
| #1104 | `e156b7c9b` | nodata/gallant-feynman-qiwag9-ci-gate | owner decision | workflow (CODEOWNERS) or release trust-root change |
| #1105 | `b25aaaaf9` | integration/c1-batch1 | partly superseded | dev patch bumps and parse5 (with #1070) |
| #1121 | `da8d140f6` | claude-web-03/tron-solana-scan-notices | owner decision | scope hold with no recorded release (Solana/TRON surface) |
| #1124 | `9fd5738f4` | claude-web-03/solana-scan-devnet | owner decision | scope hold with no recorded release (Solana/TRON surface) |
| #1125 | `59380fab4` | claude-web-03/solana-scan-window | owner decision | scope hold with no recorded release (Solana/TRON surface) |
| #1127 | `05ea6e58d` | nodata/fervent-bardeen-c92xvk | open: needs owner answer | finality depths; author asks not to merge from that branch |
| #1132 | `aa25cdaac` | nodata/elegant-bell-wysmax | excluded scope | owner-stopped or dormant product |
| #1133 | `1070d76a2` | nodata/affectionate-wozniak-cbf0mn | partly superseded | CI gating commit is owner-held |
| #1134 | `ff8813c24` | feat/antigravity-scan-chain-and-lag-integrity | owner decision | PR body requires owner approval before merge |
| #1135 | `1393cfb0c` | feat/antigravity-payment-ux-and-reorg-integrity | owner decision | PR body requires owner approval before merge |
| #1137 | `597a1cf35` | feat/antigravity-activity-history-wiring | owner decision | PR body requires owner approval before merge |
| #1138 | `0ebf45e17` | feat/antigravity-testnet-deploy-and-gpcs-boundary | batch 1 (ported) | in-scope docs carried by integration/s1-old-1229; rest is paused Privacy Pools work |
| #1139 | `bafb608b1` | feat/antigravity-webkit-ens-a11y-and-rpc-dedup | owner decision | PR body requires owner approval before merge |
| #1148 | `078ff611b` | test/antigravity-secretbox-browser-qual | owner decision | adds a workflow and dependency; qualification lane |
| #1152 | `fc7f71d75` | integration/consolidation-20261225 | partly superseded | runtime on main or held; do not merge the head |
| #1155 | `e1fe465ba` | fix/beta-webkit-hd-c6-20261225 | open: claimed | Start-scan focus and two recovery strings (Session 2 claim) |
| #1156 | `f3c8d0b8c` | fix/c1-residuals-20261225 | partly superseded | release.yml change is owner-held |
| #1159 | `d7fab826c` | fix/stack-sweep-ci-1156 | partly superseded | BTC amount fix is in batch 1; release.yml owner-held |
| #1165 | `919c88387` | feature/complete-payment-activity | owner decision | depends on held #1137 |
| #1187 | `dfca6c80d` | integration/antigravity-batch-8-20261226 | partly superseded | runtime on main or held; do not merge the head |
| #1188 | `af7afdb70` | integration/antigravity-batch-9-20261226 | partly superseded | runtime on main or held; do not merge the head |
| #1189 | `0a7afa8bf` | integration/antigravity-batch-10-20261226 | superseded | content on main or in a newer form |
| #1190 | `a6276a5fb` | integration/antigravity-batch-11-20261226 | partly superseded | runtime on main or held; do not merge the head |
| #1191 | `f65e40c0b` | fix/hardening-1148-secretbox-browser | owner decision | adds a workflow and dependency; qualification lane |
| #1192 | `e6bc87337` | nodata/project-thread-wdzfxp | never merge | permanent tracker |
| #1207 | `df02da69c` | test/await-checkpoint-1227 | open: claimed | Start-scan focus and two recovery strings (Session 2 claim) |
| #1212 | `1ab4cef38` | fix/batch11-solana-memos-test-1227 | batch 1 (ported) | hardening re-ported onto main scan.ts; the scope-held feature is not included |
| #1214 | `f3e04ea46` | fix/batch11-solana-zeroize-1227 | batch 1 (ported) | hardening re-ported onto main scan.ts; the scope-held feature is not included |
| #1229 | `2535907a3` | test/strict-scan-rpc-1227 | owner decision | depends on held #1134 |
| #1232 | `f8f5e0905` | fix/activity-language-1227 | owner decision | depends on held #1137 |
| #1233 | `0b9c94501` | integration/consolidation-batch-12-20261227 | partly superseded | runtime on main or held; do not merge the head |
| #1234 | `fbce86e9e` | fix/ci-concurrency-checks-1227 | owner decision | workflow (CODEOWNERS) or release trust-root change |
| #1244 | `9d4f88acb` | dependabot/npm_and_yarn/npm-minor-patch-b913b52a45 | dependency: blocked | split viem; drop frozen/canceled workspace bumps |
| #1249 | `28549b9bb` | chore/agent-long-term-context-stack | owner decision | agent configuration change; open review findings |
| #1252 | `472cb18f7` | integration/session1-core-1228 | never merge | carries held ancestry; eligible parts ported separately |
| #1258 | `47d1fa0bf` | fix/ux-vault-encode-validation-1228 | batch 1 | merged by head SHA |
| #1265 | `87e161f31` | fix/offline-recovery-gpa-parity-1228 | batch 1 | merged by head SHA |
| #1266 | `dc5a5ee3a` | fix/tor-onion-http-indexer-1228 | batch 1 | merged by head SHA |
| #1267 | `c56753d40` | fix/camera-readback-notice-1229 | batch 1 | merged by head SHA |
| #1268 | `0ebebe14a` | fix/bundle-scan-env-object-1229 | batch 1 | merged by head SHA |
| #1269 | `ad2b662d3` | fix/s4-docs-code-sync-1229 | batch 1 | merged by head SHA |
| #1270 | `3733e605b` | fix/s4-sdk-cli-parity-1229 | batch 1 | merged by head SHA |
| #1271 | `fff12daed` | fix/s4-local-ci-parity-1229 | batch 1 | merged by head SHA |
| #1272 | `1864d48cd` | fix/s4-registry-ux-a11y-1229 | batch 1 | merged by head SHA |
| #1273 | `e32a9132d` | fix/s4-stealth-backup-ux-1229 | batch 1 | merged by head SHA |
| #1274 | `4a42b7cce` | fix/s4-guide-tokens-a11y-1229 | batch 1 | merged by head SHA |
| #1275 | `ff2b11b38` | fix/s4-i18n-fallback-lang-1229 | batch 1 | merged by head SHA |
| #1276 | `a7d13bfc6` | fix/s4-status-error-a11y-1229 | batch 1 | merged by head SHA |
| #1277 | `fccd2272b` | fix/s4-lang-picker-error-ui-1229 | batch 1 | merged by head SHA |
| #1278 | `afc2b038a` | fix/s4-docs-sync-wave2-1229 | batch 1 | merged by head SHA |
| #1279 | `363ae1a6b` | fix/s4-tools-a11y-1229 | batch 1 | merged by head SHA |
| #1280 | `91a4dcfa9` | fix/s4-secret-portable-ux-1229 | batch 1 | merged by head SHA |
| #1281 | `c7d617022` | fix/s4-receipt-qr-ux-1229 | batch 1 | merged by head SHA |
| #1282 | `02126117f` | fix/s4-backup-inventory-layout-1229 | batch 1 | merged by head SHA |
| #1283 | `64aa0919c` | fix/preflight-terminal-output-1229 | batch 1 | merged by head SHA |
| #1284 | `e58f3e7f2` | integration/s1-batch-b-1229 | superseded by batch 1 | batch 1 was composed from the same source heads without #1121/#1124/#1125 |
| #1285 | `d2d57a278` | fix/rpc-retry-after-1229 | batch 1 | merged by head SHA |
| #1286 | `8c0b71e5f` | test/crash-midwrite-1229 | batch 1 | merged by head SHA |
| #1287 | `199d1c8a5` | fix/checkout-approval-evidence-1229 | batch 1 | merged by head SHA |
| #1288 | `ab4926c0e` | fix/settings-websocket-blocker-1229 | batch 1 | merged by head SHA |
| #1289 | `2a30d8434` | fix/release-pages-verifiers-1229 | batch 1 | merged by head SHA |
| #1290 | `8f9332923` | fix/core-pay-sweep-safety-1229 | batch 1 | merged by head SHA |
| #1291 | `1abd77822` | fix/net-transport-cli-reader-hardening-1229 | batch 1 | merged by head SHA |
| #1292 | `314780318` | fix/core-reconciliation-scan-vault-1229 | other session | needs test fixes; owned by the reconciliation session |
| #1293 | `301805caa` | nodata/compassionate-galileo-fpwnz5 | other session | Privacy Pools V1; that session reports an owner instruction and will merge itself |
| #1294 | `8823b530a` | nodata/admiring-newton-o2ftw0 | excluded scope | RAILGUN is deferred in main's scope documents |
| #1295 | `4843bb359` | nodata/magical-davinci-lcdekq | batch 2 | insufficient-funds preflight (Session 7); needs chainId at payFunds.ts after batch 1 |
