# C07 supplemental journal qualification

Run from the repository root with the locked dependencies installed and the workspace libraries built.

```sh
node node_modules/vitest/vitest.mjs run --configLoader native --config scripts/qualification/c07/stress/vitest.config.mjs
```

The default run prints a JSON report after all checks pass. Set `GP_C07_RESULT` to an unused output filename to save it. `GP_C07_SMOKE=1` selects a small diagnostic run. `GP_C07_COOLDOWN=1` adds whole-worker memory samples after garbage collection and a cooldown beyond the journal lock deadline. Reports contain SHA-256 hashes for the exercised journal, storage adapter, lock and IndexedDB fixtures, dependency lock, runner and configuration. Seed 2026121017 fixes the scenario sequence and contention order. Generated UUIDs, timestamps, process memory and timings vary.

| Campaign | Full run |
| --- | --- |
| Journal state | 25,000 four-write lifecycles check admission, returned hash, observed nonce and an already-verified replacement hash. |
| Interrupted recovery | 10,000 seeded cases cover response loss, quota failure after IndexedDB commit, stale mirrors, unavailable IndexedDB, withdrawal before a wallet call and retry of a retained hash. Each case checks the permitted wallet-call count and recovery state. |
| Concurrent tabs | 800 same-action pairs check the single admission rule. 200 independent-action pairs check both admissions succeed. |
| Capacity | At 128 entries, 256 new admissions must fail. Each round withdraws one definitely unsent entry and fills the freed slot. All 128 remaining entries must accept a hash. |

The lifecycle and capacity checks use the production journal with an explicit in-memory store. Recovery and contention also execute the production IndexedDB adapter with the repository's in-process IndexedDB and FIFO lock fixtures. Tab models have separate local mirrors and share their authoritative snapshot. The modeled wallet counter runs in the production journal’s post-commit callback. Each permitted callback must hold the journal lock and observe its committed record in the local mirror. Quota failures, unavailable IndexedDB and duplicate admissions must produce zero callbacks. A modeled withdrawal after admission suppresses wallet dispatch. No wallet or RPC receives a request. Model scheduling uses `setImmediate` for zero-delay tasks. Timing measures the locked read and oracle check for empty or single-entry journal recovery in that model. Browser persistence, real replacements, finality and physical crash behavior require separate qualification.
