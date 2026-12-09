# P12 final: seeded fuzz campaigns (unit U3 / M6)

Standalone ESM runners that fuzz the BUILT `dist/` of existing packages with deterministic seeds. Synthetic keys and
data only (derived from the seed with sha256); nothing here touches real secrets, the network or any app.

## Prerequisites

- Node >= 22, `npm ci --ignore-scripts && npm run build:libs` already done (the runners import `dist/`).
- `fast-check` 4.10.2 from the root `node_modules` (used for C1 random JSON and the C3 model-based commands).
- C5 needs the selective-disclosure build from PR #831. Default path
  `.p12f-wt/831/packages/selective-disclosure/dist`; override with `P12F_SD_DIST=/abs/path/to/dist`.

## Usage

```bash
node scripts/p12-final/fuzz/<runner>.mjs --seed 20261209 --runs <n> [--max-ms <ms>] [--out <file>] [--out-dir <dir>] [--no-write] [--verbose]
```

Each runner prints one JSON line `{campaign, seed, runs_executed, failures, duration_ms, invariant_list, node_version, ...}`
and writes the same object to `docs/agent-results/p12-final/m6/<campaign>.json` (or `--out`). The extra fields include
`counters` (what was exercised, reject-reason histogram), `failure_counts` and up to 40 `failure_samples` with the
(truncated) input. Exit code is 1 when any invariant failed. `--max-ms` is a wall-clock budget (default 8 min); if it
cuts a run short, `stopped_by_time_budget` is true and `runs_executed` is what really ran.

| Runner | Campaign | Default `--runs` | Unit of `--runs` |
|---|---|---|---|
| `c1-receipt-parse.mjs` | signed receipt parse/verify (invoice-schema) | 40000 | mutated artifacts (+ a fixed 9-case duplicate-key sweep) |
| `c2-vault-import.mjs` | reconciliation backup import (ux-vault portable) | 20000 | preview(+activate) of one mutated backup (+ up to 2000 `inspect` cases) |
| `c3-vault-state-machine.mjs` | model-based vault handles over a shared CAS store with faults | 5000 | command sequences (`steps_executed` reports commands) |
| `c4-stealth-export-decode.mjs` | stealth export decode/inspect | 20000 | mutated files (~3% run the real scrypt KDF) (+ fixed wrong-passphrase / chain cases) |
| `c5-sd-envelope.mjs` | selective-disclosure envelopes + durable registry | 30000 | parse cases; `--verify-runs` (1500), `--registry-runs` (10000), `--race-runs` (400) add the rest |

`--selftest drop-write` (C3) swaps in a lying CAS store to prove the harness detects lost writes.

Reproduce a failure: re-run with the same `--seed` and `--runs` (case `i` uses an independent stream `child("case<i>")`, so a
failing case index is reproducible without replaying earlier cases; C3 prints the fast-check seed/path).

## Layout

- `lib/harness.mjs` argument parsing, failure collection, result JSON.
- `lib/prng.mjs` seeded sfc32 PRNG (sha256-derived), synthetic key and RandomSource helpers.
- `lib/jsonmut.mjs` structure-aware JSON and text mutators (field substitution, type confusion, raw number tokens, duplicate keys).
- `lib/vaultfix.mjs` reconciliation vault fixtures, an independent envelope sealer/opener (to forge authenticated documents) and an in-memory CAS store with faults.
- `fuzz/repro-vault-import-invalid-receipt.mjs` minimal reproduction of finding F-M6-01.

## Notes on cost and scope

- C4 uses the cheapest legal scrypt cost (N=2^14, the committed test vectors' parameters). Header/structure parsing runs
  before the KDF, so most cases never touch scrypt; mutants whose header declares a costlier KDF are counted and skipped, not decrypted.
- C2 forges authenticated-but-invalid documents with the vault key (HKDF + AES-GCM re-implemented in `lib/vaultfix.mjs`).
- The runners never edit packages; defects in other owners' paths are reported as findings with a reproduction.
