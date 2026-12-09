# P12 final: seeded fuzz campaigns (unit U3 / M6)

Standalone ESM runners that fuzz the BUILT `dist/` of existing packages with deterministic seeds. Synthetic keys and
data only (derived from the seed with sha256); nothing here touches real secrets, the network or any app.

## Prerequisites

- Node >= 22, `npm ci --ignore-scripts && npm run build:libs` already done (the runners import `dist/`).
- `fast-check` 4.10.2 from the root `node_modules` (used for C1 random JSON and the C3 model-based commands).
- C5 needs the selective-disclosure build from PR #831. Default path
  `.p12f-wt/831/packages/selective-disclosure/dist`; override with `P12F_SD_DIST=/abs/path/to/dist`.
- Optional dist overrides (used for mutants and for other heads): `P12F_INVOICE_DIST=/abs/.../dist/index.js` (C1), `P12F_VAULT_DIST=/abs/.../dist/portable.js` (C2, C3, C4).
  A dist outside the main tree must resolve its `@ghostpay/*` and `@noble/*` imports: put it in a scratch dir `X/dist` next to `X/package.json` (copied) and
  `X/node_modules -> <repo>/node_modules` (symlink). The #873 worktree dist has no `node_modules/@ghostpay`, so it is run this way.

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
| `c1-receipt-parse.mjs` | signed receipt parse/verify (invoice-schema) | 40000 | mutated artifacts (+ a fixed 10-case duplicate-key sweep: 9 payload fields + signature) |
| `c2-vault-import.mjs` | reconciliation backup import (ux-vault portable) | 20000 | preview(+activate) of one mutated backup (+ up to 2000 `inspect` cases) |
| `c3-vault-state-machine.mjs` | model-based vault handles over a shared CAS store with faults | 5000 | command sequences (`steps_executed` reports commands) |
| `c4-stealth-export-decode.mjs` | stealth export decode/inspect | 20000 | mutated files (~3% also run the real scrypt KDF as a step of the same case) (+ 39 fixed wrong-passphrase / chain cases) |
| `c5-sd-envelope.mjs` | selective-disclosure envelopes + durable registry | 30000 | parse cases; `--verify-runs` (1500), `--registry-runs` (10000), `--race-runs` (400) add the rest |

`--selftest drop-write` (C3) swaps in a lying CAS store to prove the harness detects lost writes.

## Counting rules

- `runs_executed` is the number of distinct executed cases. A step of a case is not a second case: C3 reports `sequences_executed` / `steps_executed`;
  C4 reports `files`, `decrypt_steps` (real-KDF decrypts, steps of already-counted files) and `fixed_kdf_cases`
  (`runs_executed = files + fixed_kdf_cases`).
- A mutation that did not change its input (a mutator that found nothing to mutate, or a `twin` mutant with no signature leaf) is counted separately as
  `mutation-unchanged:*` / `parse-unchanged:*` / `verify-unchanged:*` / `tree-mutation-unchanged`; the case still executes (identity input) but is
  excluded from the `*-effective` counts. The C2 envelope mutators match unprefixed hex (`unprefixedHex`), because envelope salt/iv/ciphertext carry no `0x`.
- Every result records `main_tree_head_sha` (HEAD of the main tree at run time). C2/C3 record `vault_dist` (path, mtime) and C5 records
  `sd_dist_repo_head_sha` (`git -C <worktree of the SD dist> rev-parse HEAD`), `sd_dist_build_mtime` and `sd_dist_index`.

## Liveness checks (not only safety)

Safety ("a bad input is never accepted") cannot detect an implementation that refuses everything, so each campaign also fails when a call the model
knows must succeed is refused:

- C3 `I2-liveness`: archive/remove/activate expected to succeed (unlocked, current preview, fault none / one conflict / lost-ack-false / lost-ack-then-conflict / external writer; the 4-attempt CAS loop absorbs all of them) must not throw. Allowed to fail: conflict4, throw-before, session-lock, and throw-after (acknowledged-uncertain).
- C2 `I2-liveness`: a valid-by-construction forged document must import.
- C5 `I1-liveness` (issuer calls with known-valid inputs), `I7-liveness` (fault-free registry sequences resolve and agree with the persisted value), `I8-liveness` (fault-free receipt/export race has exactly one winner, loser refused with `RECEIPT_BLOCKED` / `EXPORT_BLOCKED`).

Each check is proven able to fail by a mutant dist in a scratch dir (never in the repo); results and commands are in
`docs/agent-results/p12-final/m6/selftest/` and `SUMMARY.md`.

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
