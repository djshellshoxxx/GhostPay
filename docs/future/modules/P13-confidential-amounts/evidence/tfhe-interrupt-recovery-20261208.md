# P13 TFHE Interruption and Recovery Stress Report (2026-12-08)

- **Status:** `passed`
- **Seed:** `20261208505050502026120850505050`
- **Git Commit:** `954e64378d794cb482748c1189bd94cd9c585214`
- **Scenarios:** 50/50 passed (45 synthetic child-process + 5 real TFHE WASM child-process)

| Fault / Scenario | Kind | Count | Passed |
| --- | --- | --- | --- |
| SIGTERM | synthetic | 9 | 9 |
| SIGINT | synthetic | 9 | 9 |
| SIGKILL | synthetic | 9 | 9 |
| CORRUPT_CHECKPOINT | synthetic | 9 | 9 |
| RESUME_PARAM_MISMATCH | synthetic | 9 | 9 |
| SIGTERM | real-tfhe-wasm | 3 | 3 |
| SIGINT | real-tfhe-wasm | 1 | 1 |
| SIGKILL | real-tfhe-wasm | 1 | 1 |
