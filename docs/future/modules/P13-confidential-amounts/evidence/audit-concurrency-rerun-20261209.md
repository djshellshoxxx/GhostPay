# P13 audit concurrency re-run after fixes (2026-12-09)

Commit ea8bb0a01 (fixes for FZ-01..04 and SB-01 applied). Same seed (12092026) and properties as the pre-fix
campaign in `audit-fuzz-stress-20261209.md`, run with `P13_AUDIT_RUNS_HEAVY=100000`, one vitest process,
`--no-file-parallelism`, coverage off. Executed cases only. Synthetic fixtures; no network.

| Property | Runs | Wall ms | Result |
|---|---:|---:|---|
| audit.concurrency.claims-race | 100,000 | 1,013,778 | pass |
| audit.concurrency.faults | 100,000 | 1,317,340 | pass |
| audit.concurrency.create-same-id | 100,000 | 303,212 | pass |
| audit.concurrency.single-store-burst | 100,000 | 1,346,290 | pass |
| audit.concurrency.salt-removal-race | 866 | 5,510 | FAIL (see below) |
| audit.concurrency.cap-race | 100,000 | 455,564 | pass |

Executed cases: **500,866**.

## Measurements

- `audit.concurrency.claims-race.false-rollbacks`: {"falseRollbacks":0,"wins":116761,"conflicts":79529}
- `audit.concurrency.single-store-burst.false-rollbacks`: {"burstRollbacks":0}
- `audit.concurrency.cap-race`: {"maxOvershoot":11,"lockouts":0}

## Result

- `claims-race` and `single-store-burst` now refuse any `P13_RECORD_ROLLBACK` and pass 100,000 cases each with 0
  rollback reports (pre-fix: 598 and 1,151): FZ-02 and FZ-03 fixed.
- `cap-race` passes 100,000 cases with 0 read lockouts (pre-fix: failed at case 2): FZ-04 fixed. Racing tabs still
  overshoot a configured cap by up to 11 records, which is the documented best-effort cap.
- `salt-removal-race` still fails, now at case 866 (pre-fix: case 14), counterexample `[3, 9, false]`: two fresh tabs
  both find no salt and no claims; tab A creates salt S1, claims and commits; the salt key is then deleted from outside
  the app; tab B, whose claim-key check is now stale, creates S2 and claims the same hash. The post-claim salt re-read
  (FZ-01 hardening) narrows the window but cannot close it. Reaching it needs partial storage loss (the P13-45
  residual). Closing it needs claims that record which salt they were made under, a change to the stored claim format
  that needs separate approval. The property is kept unchanged.
