# D1: stress replay runner recovery and completion

Card: `docs/handoffs/GP-MINOR-FEATURE-COMPLETION/cards/D-D1-stress-replay-runner.md` (coordinator branch).
Status: implementation complete on branch, pushed, no PR opened (card forbids it). Testnet-only tooling; no
deployed-system claim, no real funds, no third-party network access.

## Identity

| Item | Value |
|---|---|
| Repository | djshellshoxxx/GhostPay |
| Base (current main at start) | `1366f40c47fc4d61b10b6eb48916d1d34b628e5f` |
| Branch | `minor/d1-stress-replay-20261209` |
| Donor #765 head | `b0a0ced51aec158c72b811782f999b7b97f2b122` (`refs/triage/765`) |
| Donor #797 head | `6b4b5eb98f2d7aa8ea23a00433782c16b738102b` (`refs/triage/797`, contains #765) |
| Work head | the commit that contains this file's last revision; see `git log` on the branch (commit list below) |

Donor refs were read only; never edited.

Commits on the branch (oldest first):

1. `2008c05f5` recover: verbatim restore from `refs/triage/797` of `scripts/stress/**` and three
   `scripts/tests/stress-*.test.mjs`. `git diff 2008c05f5 refs/triage/797 -- <those paths>` is empty.
   Baseline: 26 tests, 26 pass.
2. `bf5f3c0a5` red: failing regressions plus stubs. 54 tests, 29 pass, 25 fail (26 donor + 3 passing negative
   controls pass; 25 new regressions fail as intended).
3. `f833e457b` fix: audit defects repaired. 54 tests, 54 pass.
4. `a1b5488ec` fuzz and stress campaigns, process-group and graceful-interrupt cleanup. 69 tests, 69 pass.
5. `36f754847` verifier tolerates a reporter record glued to unterminated worker output. 70 tests, 70 pass.
6. this evidence commit (docs only).

## Scope and ownership

Authorized paths touched: `scripts/stress/**`, `scripts/tests/stress-replay-runner.test.mjs`,
`scripts/tests/stress-browser-diagnostics.test.mjs`, `scripts/tests/stress-browser-launch.test.mjs` (unchanged from
donor), this file. Not touched: `package.json`, `package-lock.json`, `.github/**`, `apps/**`, `packages/**`,
`scripts/agent/**`, `docs/ai/ACTIVE_WORK.md`, anything carried by PRs #842/#906/#925/#937/#942. No new dependency.
Donor paths deliberately NOT taken (outside the card): `scripts/pages/**`, the network-egress-inventory test,
anything under `apps/`, `packages/`, `docs/` other than this file.

## Phase A: reconcile against current main

- The journal harness (`journal-tabs.mjs`) bundles `apps/web/src/lib/duplicateAttemptJournal.ts` with Vite lib
  mode. That module exists on main at the base SHA with the API the harness uses; no import or signature drift.
- The harness covers the wallet-attempt duplicate journal only. It does NOT exercise the sweep journal work of #895
  (REC-P1-03). That is a coverage limitation, not drift, and is not claimed anywhere (see Limitations).
- `apps/web/playwright.config.ts` (extended by `replay-browser.config.mts`) unchanged in the way the runner
  depends on (3 engines, web server, retries). No `apps/**` edits were needed or made.
- Live check: journal harness on Chromium 158, 3 rounds, passed (below).

## Defects found, and repairs

Every defect has a regression that was red before the fix (`bf5f3c0a5`) and green after (`f833e457b`,
`a1b5488ec`, `36f754847`).

| # | Area | Defect in recovered donor | Repair |
|---|---|---|---|
| 1 | redact | JSON-quoted keys (`"password":"x"`), mnemonic/seed phrase, token, api key, authorization, bare Bearer values leaked into diagnostics and case records | wider field pattern with optional quotes; Bearer pattern; value forms quoted/single-quoted/bare |
| 2 | redact | home directory, repo root and secret-named env values leaked into stderr capture and records | optional `diagnosticContext()` scrubs `~`, `<repo>` and values of secret-named env vars (min length 8); compiled once per context (275 us to 3.5 us per line) |
| 3 | reporter | absolute spec paths and `resultsDir` leaked to records | repo-relative paths, external files keep a name only (`<external>/name`); `resultsDir` scrubbed |
| 4 | config/runner | empty `GHOSTPAY_RESULTS_DIR` resolved to the current directory | empty treated as unset |
| 5 | reporter | all-skipped or zero-test run ended `passed` | returns `failed`, emits `stress-no-passing-case` |
| 6 | diagnostics | `*.jsonl` files carried the `STRESS ` prefix, so they were not valid JSONL | files hold plain JSON; prefix only on the stderr echo |
| 7 | diagnostics | child ignoring the forwarded interrupt hung the runner forever | SIGKILL escalation after `killGraceMs` (default 10 s), unref'd timer |
| 8 | diagnostics | spawn failure surfaced a negative errno as exit status | status normalised to 0 or 1..255 |
| 9 | replay-args | worker count, `--repeat-each` unvalidated (NaN, negative, fractional, huge, duplicate) | `validateReplayArgs` / `parseWorkerCount`: workers 1..16, repeat-each 1..100, strict integers, duplicates refused, value never echoed; exits 2 before creating any output |
| 10 | replay-args | evidence-redirecting flags accepted (`--config`, `-c`, `--reporter`, `--output`, `--pass-with-no-tests`, `--ui`, `--ui-host`, `--ui-port`, `--debug`) | refused; `--` ends flag parsing; user retries dropped and `--retries=0` appended |
| 11 | results | nothing read the evidence back; a crash, truncation, corruption or all-skip could exit 0 | new `results.mjs` + `verify-results.mjs`: reads only the fsynced committed prefix, bounded (64 MiB, 16 KiB lines, 64 KiB chunks), O_NOFOLLOW, strict schema; verdicts passed/failed/skipped/incomplete/storage-failed (exit 0 or 1) and corrupt/truncated/count-mismatch/unsafe (exit 2); runner downgrades a zero child status its own evidence does not support |
| 12 | journal-tabs | no argument validation, no JSON pass/fail summary | `parseJournalTabsArgs` (`--engines`, `--rounds` 1..10); unavailable engine fails closed with exit 1 |
| 13 | config | `GHOSTPAY_STRESS_WORKERS` unvalidated | `parseWorkerCount` |
| 14 | runner (found by a real interrupted browser replay) | SIGTERM ended Playwright without web-server teardown and orphaned `vite preview` on port 4173 | termination requests forwarded as SIGINT (graceful teardown) then SIGKILL after grace |
| 15 | runner | stray grandchildren holding output pipes could hang the runner | child is a process-group leader (`detached`, non-win32); signals and a final SIGKILL sweep go to the group; pid > 1 guard |
| 16 | results | a reporter record glued to unterminated worker output was not recognised as evidence | marker located with `lastIndexOf('STRESS {"type":"stress-')`; look-alikes still ignored |

Audit checklist outcome: path traversal (results dir claimed fresh with non-recursive mkdir and `wx` opens,
symlink/dangling/plain refusal, O_NOFOLLOW reads); shell injection (all spawns use argv arrays, no shell);
unredacted env/paths (defects 1-3); unbounded buffers (caps above); signal/cleanup leaks (7, 14, 15; fd and
timer baselines asserted equal in stress tests); exit codes lying (8, 11); silent skip counted as pass (5, 11).

## Commands run and actual results

All in `/home/user/wt/d1`, Node v22.23.5.

| Command | Result |
|---|---|
| `node --test scripts/tests/stress-*.test.mjs` (head `a1b5488ec` plus the `36f754847` change) | 70 tests, 70 pass, 0 fail, 0 skipped, 6.55 s on the final run (runs of 15-19 s earlier, one at 60 s under load) |
| per file | `stress-replay-runner` 38/38, `stress-browser-diagnostics` 27/27, `stress-browser-launch` 5/5 |
| red run (`bf5f3c0a5`) | 54 tests, 29 pass, 25 fail |
| `bash scripts/scan-secrets.sh` | exit 0, "OK: no committed env files or key material found." |
| `git diff --check` | clean |
| root lint | NOT APPLICABLE: `eslint.config.js` ignores `**/*.mjs` and root `lint` runs per workspace; `scripts/stress/**` is not covered by any lint run. Ad-hoc `eslint:recommended` over `scripts/stress` and the three tests: 4 `no-undef` errors, all `window` inside `page.evaluate` callbacks in `journal-tabs.mjs` (browser context; donor code, false positives). Nothing else. |
| `node --test scripts/tests/*.test.mjs` (broader, informational) | 331 tests, 327 pass, 3 fail, 1 skipped. The 3 failures are `chain-matrix-cli.test.mjs` (`ERR_MODULE_NOT_FOUND` for `packages/chain-adapters/dist`): the worktree has no built libs. Unrelated to this card; not re-run after `build:libs`. |

### Campaigns (deterministic, seeded; printed by the tests via `t.diagnostic`)

| Campaign | Seed | Cases | Result |
|---|---|---|---|
| replay-args fuzz (independent model oracle) | 20261209 | 12000 (3180 accepted, 8820 rejected) | 0 mismatches; 6 mutants all caught (lenient 61, unbounded 78, refused 271, duplicates 221, dropLast 378, env 75) |
| results verification fuzz (kinds: symlink, none, corrupt, count-up/down, truncate, garbage-tail, blind, forged) | 20261209 | 12000 + 3000 garbage inputs | 0 mismatches, 0 garbage misclassified; 6 mutants caught (truncated 167, skipped 11, incomplete 165, corrupt 140, count-mismatch 147, unsafe 57) |
| redaction fuzz (planted secrets) | 32237959 (derived) | 12000 | 0 leaks, 0 altered clean text, 0 unstable; identity-redactor control leaked in 500 cases (negative control works) |
| stderr capture fuzz (random chunking) | 20308903 | 6000 | 0 wrong, 0 leaks |
| reporter init/dispose stress | 20289874 | 1000 cycles | 0 wrong; fd 25 before, 25 after |
| interrupted write stress (none, write-throw, write-short, fsync-throw, close-throw) | 20304712 | 1500 | 0 wrong |
| diagnostics init/dispose stress, injected failures | 20265294 | 1000 cycles (708 injected) | 0 wrong; fd 22 before, 22 after |
| rapid cancel stress | 33535416 | 1000 runs (481 signalled, 167 escalated to SIGKILL, 519 clean) | 0 wrong |
| real child processes, 10 ignoring the signal | n/a | 30 runs | all ended, no stray |

Seeds without the 2026120 prefix are derived per run and are printed by the test on every run; the printed
seed is the reproduction key. Fuzz totals: 12000 per main family, minimum required 10000.

### Real replays (Chromium 158.0.8127.88 via `/opt/pw-browsers/chromium`, Playwright 1.64.1)

Run through `node scripts/stress/run-browser.mjs` with results in the session scratch directory (not committed).

- browser-checks spec, 1 repeat: 4 of 4 passed; `verify-results` verdict passed, exit 0.
- six journeys, `--repeat-each=2`: 12 of 12 passed; verdict passed, exit 0.
- four interrupted runs (SIGTERM and SIGINT mid-run): committed cases preserved, verifier verdicts `incomplete`
  (summary missing, 2 runs) or `failed` (2 runs, finalised with the in-flight cases recorded as failed), exit 1; no leftover `vite preview`, port 4173 free afterwards.
- journal harness `journal-tabs.mjs . --engines=chromium --rounds=3` with `GHOSTPAY_CHROMIUM=/opt/pw-browsers/chromium`:
  3 of 3 rounds passed (6 tabs, 1 same-key accepted, 5 duplicates refused, 6 at-capacity refused, 128 recovered).
  Without the executable override it fails closed with exit 1 (default headless-shell build absent).
  `--engines=firefox` fails closed, exit 1 (executable absent).

## UNVERIFIED (never reported as pass)

- Firefox and WebKit: executables absent in this environment (`firefox-1555`, webkit not installed); the runner's
  3-engine path was only exercised for Chromium. Their launch metadata records `version: "unavailable (ENOENT)"`.
- Windows: the process-group and signal paths are guarded by `process.platform !== 'win32'` and untested there.
- Full repository CI (`npm test`, all workspaces, anvil-backed tests) was not run; only the commands in the table.
- Real-replay results are scratch evidence from this session, not committed artifacts.
- Neither Playwright config enables trace, video or screenshots; no such artifacts were collected or inspected.

## Limitations

- The journal harness covers `duplicateAttemptJournal.ts` (wallet-attempt journal). The #895 sweep-journal recovery
  (REC-P1-03) has no browser multi-tab coverage here; it needs its own harness in an `apps/**` owner scope.
- Redaction is pattern-based, best effort: a secret that does not match a known key name, is shorter than 8
  characters in an env value, or is not in an environment variable can still appear in free-form test output.
  The default redaction context is opt-in per call site, so the context-free `redactDiagnostics(value)` call keeps
  paths (needed to compare browser executables).
- The verifier proves internal consistency of the fsynced committed prefix; it cannot prove a case did what its
  title says, and a forged result directory with a consistent `cases.jsonl` and summary is not distinguishable
  from a real one (no signature). Treat it as crash/corruption detection, not tamper-proofing.
- Caps are fixed constants (workers 16, repeat-each 100, 64 MiB cases file, 16 KiB lines).

## Operator runbook

```
node scripts/stress/run-browser.mjs [playwright test args]        # replay; exit 0 passed, 1 failed/incomplete, 2 refused args or unsafe evidence
node scripts/stress/verify-results.mjs <resultsDir> [--allow-skipped]   # JSON verdict; exit 0 or 1 by verdict, 2 corrupt/truncated/mismatch/unsafe, 64 usage
node scripts/stress/journal-tabs.mjs [root] --engines=chromium,firefox --rounds=1..10
node --test scripts/tests/stress-*.test.mjs
```

Environment: `GHOSTPAY_RESULTS_DIR` (default `stress-results`, must not exist), `GHOSTPAY_STRESS_WORKERS` (1..16,
default 2), `GHOSTPAY_CHROMIUM` / `GHOSTPAY_FIREFOX` / `GHOSTPAY_WEBKIT` for the journal harness executables.
Dormant products stay dormant; the runner exercises only the web app's test surface and the journal module.
