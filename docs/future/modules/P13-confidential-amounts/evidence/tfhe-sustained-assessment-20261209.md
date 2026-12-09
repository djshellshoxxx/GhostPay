# P13 TFHE Sustained 2-Hour Soak Assessment (2026-12-09)

- **Schema:** `ghostpay.p13.tfhe-sustained-assessment/v1`
- **Resumable 2-Hour Campaign Status:** `passed` (`245/245` rounds, `0` duplicates/failures, `8/8` negatives, Chromium `159.0.8154.6` real WASM verified)
- **Uninterrupted Single-Process 2h Status:** `partial` (container hard `SIGKILL` ceiling empirically observed at `590 s`)
- **Cumulative Active Execution (15 slices):** `8037 s` (`2.23 h` >= `7,200 s`)
- **Campaign Wall Span:** `8294.4 s` (`2026-12-09T08:19:02.643Z` - `2026-12-09T10:37:17.018Z`)
- **Pinned Commit / Lockfile:** `b49ac28c2a404682a9109b5e237757da69543595` / `6fb997a2aa7fc1213f9446acc09e7fb6e39eb8df597be7213329b65f89134a4b`
- **Receipt Digest (`tfhe-soak-2h-20261209.json`):** `76a5d913ff172767e21e6c42473fe86ab881f6e940c3dda73acd4ce4976a52e5`
- **RSS Peak Across All 15 Slices / 245 Rounds:** `881-904 MB` (`23 MB` band, `memoryGrowthObserved=false`, `--max-rss-mb 6000`)
- **Latencies (`245` rounds):** `encryptProveMs` min=15896.4, p50=17340.9, p95=18728.5, max=20187.4; `verifyExpandDecryptMs` min=39646.1, p50=41628.1, p95=43240.6, max=44226

## Per-Slice Execution Record (`resumeCount=14`: `4` Host SIGKILL Recoveries + `10` Budget Cuts + Final Completion)

| Slice | Started | Completed | Elapsed (s) | Rounds | Delta | Peak RSS (MB) | Resume | Termination |
| ---: | --- | --- | ---: | ---: | ---: | ---: | ---: | --- |
| 1 | `2026-12-09T08:19:02.643Z` | `2026-12-09T08:28:52.000Z` | 589.4 | 16 | +16 | 900 | 0 | `host-timeout-sigkill (-1)` |
| 2 | `2026-12-09T08:29:20.406Z` | `2026-12-09T08:39:10.000Z` | 589.6 | 34 | +18 | 884 | 1 | `host-timeout-sigkill (-1)` |
| 3 | `2026-12-09T08:39:29.044Z` | `2026-12-09T08:49:19.000Z` | 590 | 52 | +18 | 881 | 2 | `host-timeout-sigkill (-1)` |
| 4 | `2026-12-09T08:49:34.459Z` | `2026-12-09T08:59:24.000Z` | 589.5 | 70 | +18 | 892 | 3 | `host-timeout-sigkill (-1)` |
| 5 | `2026-12-09T09:00:35.187Z` | `2026-12-09T09:09:04.403Z` | 509.2 | 86 | +16 | 898 | 4 | `duration-guard (exit 2)` |
| 6 | `2026-12-09T09:09:13.828Z` | `2026-12-09T09:17:49.690Z` | 515.9 | 102 | +16 | 895 | 5 | `duration-guard (exit 2)` |
| 7 | `2026-12-09T09:18:01.991Z` | `2026-12-09T09:26:38.003Z` | 516 | 118 | +16 | 896 | 6 | `duration-guard (exit 2)` |
| 8 | `2026-12-09T09:26:47.988Z` | `2026-12-09T09:35:48.685Z` | 540.7 | 135 | +17 | 881 | 7 | `duration-guard (exit 2)` |
| 9 | `2026-12-09T09:35:57.697Z` | `2026-12-09T09:44:29.795Z` | 512.1 | 151 | +16 | 893 | 8 | `duration-guard (exit 2)` |
| 10 | `2026-12-09T09:44:42.923Z` | `2026-12-09T09:53:11.619Z` | 508.7 | 167 | +16 | 898 | 9 | `duration-guard (exit 2)` |
| 11 | `2026-12-09T09:53:21.282Z` | `2026-12-09T10:01:58.727Z` | 517.4 | 183 | +16 | 897 | 10 | `duration-guard (exit 2)` |
| 12 | `2026-12-09T10:02:08.296Z` | `2026-12-09T10:10:36.131Z` | 507.8 | 199 | +16 | 897 | 11 | `duration-guard (exit 2)` |
| 13 | `2026-12-09T10:10:52.548Z` | `2026-12-09T10:19:14.672Z` | 502.1 | 215 | +16 | 904 | 12 | `duration-guard (exit 2)` |
| 14 | `2026-12-09T10:19:25.142Z` | `2026-12-09T10:28:00.085Z` | 514.9 | 231 | +16 | 889 | 13 | `duration-guard (exit 2)` |
| 15 | `2026-12-09T10:28:23.287Z` | `2026-12-09T10:37:17.018Z` | 533.7 | 245 | +14 | 901 | 14 | `completed (exit 0)` |

## Honest Scope & Continuation Command

Slices 1-4 ran cleanly with `--duration-seconds 8400` until the cloud sandbox terminated each command at `589.4-590.0 s` (`exit -1`), exercising four unannounced hard `SIGKILL` crash and dead-PID lock recoveries with zero lost or duplicated rounds. Slices 5-14 used clean `--duration-seconds 500` cutoffs (`exit 2`), and Slice 15 finished all `245/245` rounds, `8/8` negative checks, and Chromium real-WASM verification (`exit 0`, `verified: true`). P13 remains dormant (`P13_SETTLEMENT_DISABLED`).

```bash
# Uninterrupted 7,200 s single-process continuation on an un-timeout-limited host:
node packages/confidential-amounts/qualification/tfhe-local.mjs /tmp/p13-tfhe-soak-2h --runs 245 --crs-bits 64 --concurrency 2 --browsers chromium --max-rss-mb 6000 --duration-seconds 7200 --require-clean --seed 20261209720072002026120972007200
```
