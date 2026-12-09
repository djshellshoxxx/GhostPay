# P13 TFHE Sustained Workload Assessment (2026-12-08)

- **Schema:** `ghostpay.p13.tfhe-sustained-assessment/v1`
- **Verdict / Status:** `partial` (`partial-unqualified-for-2h-continuous-soak`)
- **Target Continuous Workload:** `7,200.0 s` (2 hours)
- **Longest Single Uninterrupted Run:** `499.9 s` (`slice-6` of the 100-round stress run, constrained by the ~600s host per-command execution ceiling)
- **Remaining Continuous Duration:** `6700.1 s`

## 100-Round Bounded Stress Memory & Throughput Stability

- **Artifact:** `tfhe-stress-100rounds-20261208.json` (`100/100` rounds passed, `0` failed, `concurrency=2`, `crsBits=64`, `seed=20261208100100102026120810010010`)
- **Active Execution Sum (7 slices):** `3179.9 s` (`53m 00s`; wall span `3225.9 s` across `2026-12-08T21:03:19.011Z` – `2026-12-08T21:57:04.946Z`)
- **Peak RSS Range:** `879–909 MB` (`30 MB` variance across 100 rounds; zero monotonic memory growth)

| Slice | Started | Completed | Elapsed (s) | Rounds | Delta | Peak RSS (MB) | Resume Count | Status |
| ---: | --- | --- | ---: | ---: | ---: | ---: | ---: | --- |
| 1 | `2026-12-08T21:03:19.011Z` | `2026-12-08T21:09:34.986Z` | 376 | 12 | +12 | 888 | 0 | `incomplete` |
| 2 | `2026-12-08T21:09:47.770Z` | `2026-12-08T21:17:56.596Z` | 488.8 | 28 | +16 | 881 | 1 | `incomplete` |
| 3 | `2026-12-08T21:18:03.256Z` | `2026-12-08T21:26:15.864Z` | 492.6 | 43 | +15 | 909 | 2 | `incomplete` |
| 4 | `2026-12-08T21:26:22.306Z` | `2026-12-08T21:34:21.574Z` | 479.3 | 58 | +15 | 906 | 3 | `incomplete` |
| 5 | `2026-12-08T21:34:28.283Z` | `2026-12-08T21:42:39.659Z` | 491.4 | 74 | +16 | 879 | 4 | `incomplete` |
| 6 | `2026-12-08T21:42:46.298Z` | `2026-12-08T21:51:06.216Z` | 499.9 | 90 | +16 | 881 | 5 | `incomplete` |
| 7 | `2026-12-08T21:51:13.084Z` | `2026-12-08T21:57:04.946Z` | 351.9 | 100 | +10 | 902 | 6 | `passed` |

## Cumulative Measured Real TFHE Execution Across Saved Artifacts

| Artifact | Workload | Commit | Measured (s) | Peak RSS (MB) | Status |
| --- | --- | --- | ---: | ---: | --- |
| `tfhe-stress-100rounds-20261208.json` | 100-round real TFHE stress campaign (7 resumable slices, concurrency 2) | `82a6cc96` | 3179.9 | 909 | `passed` |
| `tfhe-local-20261208.json` | Node v22.23.5 + Chromium (3 rounds, 8 neg, browser) | `74beff8f` | 233.8 | 909 | `passed` |
| `tfhe-local-firefox-20261208.json` | Node v22.23.5 + Firefox (1 round, 8 neg, browser) | `74beff8f` | 151.9 | 347 | `passed` |
| `tfhe-local-webkit-20261208.json` | Node v22.23.5 + WebKit (1 round, 8 neg, browser) | `74beff8f` | 148.8 | 355 | `passed` |
| `tfhe-local-node24-20261208.json` | Node v24.23.0 + Chromium (1 round, 8 neg, browser) | `74beff8f` | 131.8 | 390 | `passed` |
| `tfhe-concurrency-20261208.json` | Concurrency scaling c=1,2,4,8 (sum of level wallMs) | `dddd41a1` | 738.9 | 2541 | `passed` |
| `tfhe-interrupt-recovery-20261208.json` | 5 real TFHE-WASM interrupt/recovery scenarios (excludes 63.2s synthetic scenarios) | `954e6437` | 794.9 | - | `passed` |
| `tfhe-fuzz-20261208.json` | Fuzz campaign post-fix final batch (100 real crypto negatives, final recorded durationMs) | `28d5e099` | 348 | - | `passed` |
| `tfhe-fuzz-padded-proof-finding-20261208.json` | Fuzz pre-fix Batch 1+2 (`paddedProof` reproducer) | `93e9a464` | 553.1 | - | `failed` |

- **Post-fix measured real TFHE time:** `5728 s`
- **All saved-artifact real TFHE time (incl. pre-fix fuzz finding batch):** `6281.1 s`

## Honest Scope & Continuation Command

A full 2-hour uninterrupted single-process soak was **not** completed inside this container because of the ~600s per-command execution ceiling and therefore remains **`partial` / unqualified**. Run on an un-timeout-limited Linux/macOS host or dedicated long-running runner:

```bash
node packages/confidential-amounts/qualification/tfhe-local.mjs /tmp/p13-tfhe-soak-2h --runs 250 --crs-bits 64 --concurrency 2 --max-rss-mb 6000 --duration-seconds 7200 --require-clean --seed 20261208720072002026120872007200
```

If interrupted cleanly (`exitCode=2` or `130`/`143`), resume without duplicate rounds:

```bash
node packages/confidential-amounts/qualification/tfhe-local.mjs /tmp/p13-tfhe-soak-2h --resume --runs 250 --crs-bits 64 --concurrency 2 --max-rss-mb 6000 --duration-seconds 7200 --require-clean --seed 20261208720072002026120872007200
```
