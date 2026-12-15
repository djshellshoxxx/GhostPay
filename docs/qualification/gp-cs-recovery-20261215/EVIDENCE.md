# Execution evidence

All results are local and source-pinned. Code commit:
`c665ad22dd242f88e979ca0f36395d5f21b456c1`, on baseline
`d428dffc57472149bf64bfced016965a972e3b7a`. Later delivery commits add evidence
and documentation only. No live chain, wallet or FHE functionality was run.

## Exact runtime inputs

| Input | Version or SHA-256 |
| --- | --- |
| Node | 24.24.0 |
| npm | 11.21.3 |
| TypeScript | 5.9.3 |
| Vitest | 5.0.5 |
| fast-check | 4.10.2 |
| @noble/hashes | 2.4.0 |
| viem | 2.57.13 |
| package-lock.json | `7bb63054e81d1991447821b1c7f0437b3e750147aa9b186535df487d6625cbe9` |
| vault.ts | `a4cace63b5d6216297a45109c0c0eba3ef42de3d5b27fc193ae29fd313660a4f` |
| vaultRestore.ts | `77fd8fb7c06366ed145b2ec379d2191638a414e5991dc2db79118dedfc225ff0` |

Scoped installation used the unchanged npm lock, lifecycle scripts disabled,
and only the external-pools and secret-box workspaces. It installed 203 packages.
No product manifest, lockfile or runtime dependency was changed. Context7
provided current Vitest documentation; its closest returned reference was
5.0.3 for the installed 5.0.5 API. Existing APIs were also checked against the
installed tools and repository configuration.

## Final integrated checks

| Command / check | Actual outcome |
| --- | --- |
| `npm run build -w @ghostpay/external-pools` | Exit 0; ESM and declarations emitted, secret-box dependency built |
| `npm run typecheck -w @ghostpay/external-pools` | Exit 0 |
| `npm run lint -w @ghostpay/external-pools` | Exit 0 |
| `npm test -w @ghostpay/external-pools -- --maxWorkers=1` | 14 files; 232 passed, 1 skipped; exit 0; 116.88 s |
| Existing package coverage gates | Statements 96.89%, branches 96.15%, functions 100%, lines 99.67%; thresholds unchanged |
| New helper coverage | Statements 98.70%, branches 98.30%, functions 100%, lines 100% |
| `git diff --check` | Exit 0 |
| `bash scripts/scan-secrets.sh` | Exit 0; no committed env/key material found |
| `node --test scripts/tests/lean-core-reachability.test.mjs` | 4 passed, 0 failed; source dependency/reachability check only |
| `npm audit -w @ghostpay/external-pools --omit=dev --audit-level=high --json` | Exit 0; zero vulnerabilities reported by the registry audit |

The skipped test is the existing `reader.test.ts` Anvil code-hash test. Anvil
was unavailable. It is not counted as a pass or chain qualification. There is
no changed chain path. Registry audit output is evidence of reported advisories
at the time, not a supply-chain or cryptographic certification.

Unique new Vitest tests: 21 import cleanup, 23 coordinator restore, 37 independent
QA = **81**. They are included in the 232-pass package total. The independent
suite has two property tests with 48 + 32 seeded generated cases, not 80 extra
top-level tests. The package's existing fuzz/security suites also ran.

Red-before-green evidence is retained for interrupted writes, uncertain cleanup,
budget admission, unsafe limit inspection and unexpected validator verdicts.
Earlier failures are negative controls, not unresolved final failures. Initial
formatting lint was corrected and the final package lint passed.

## Independent review and mutation

[Independent QA review](AUDIT.md) did not author either production change.
It executed 58/58 focused tests and verified the final integrated source hashes.
The legacy-import author separately reviewed the coordinator's new helper;
that worker did not claim independent review of its own cleanup patch.

[Portability qualification](PORTABILITY.md) records 60/60 baseline and restored
tests around six selected guard mutations. All six were killed by assertions;
there were no harness/time-out failures or survivors in that selected set.
This is not a whole-program mutation score. All mutation work used disposable
local copies and synthetic fixtures.

## Browser and performance evidence

Final [browser receipt](browser-results.json) pins seven runtime source files
to code commit `c665ad22dd242f88e979ca0f36395d5f21b456c1`; every hash matched.
The only dirty state then was untracked qualification documentation. The
[replay harness](browser-check.mjs) uses Playwright 1.62.1 and esbuild 0.27.2,
installed outside the product dependency tree.

| Engine | Outcome | Default-KDF restore sample |
| --- | --- | ---: |
| Firefox 153.0 | 7/7 passed | 1,485 ms |
| Playwright WebKit 26.5 on Linux | 7/7 passed | 1,028 ms |
| Chromium | Unavailable: missing binaries; official download HTTP 403 | Not measured |

The matrix is **PARTIAL** and the harness exits **2**, never a full pass.
Both available engines used real WebCrypto AES-GCM and existing scrypt,
including normal N=131072/r=8/p=1. Observed requests stayed on loopback, CSP
included `connect-src 'none'`, and final page/console error counts were zero.
Two contexts shared a synthetic Node-owned CAS model. That is not native
IndexedDB, crash durability, Tor, native Safari/macOS or application acceptance.

Unminified browser bundle: 95,671 bytes;
SHA-256 `2f6875430b2fbfdd95377debca01986e8b4b49e81c204dbd0b0acca8a1f0d99c`.
Harness SHA-256 `0076a94af4ff27071dfab8a521327a074c707969f2a4a2bef8d7e0a171b14450`.

Node profiling includes 24 successful real-crypto restores across four fixture
sizes/costs. At normal KDF cost, medians were 577.77 ms for one note and 685.26 ms
for 64 notes, with sampled process RSS approximately 202 MiB. Small shared-host
samples are not latency, memory-ceiling, sustained-load or leak-free guarantees.
See raw profile methodology and values in [PORTABILITY.md](PORTABILITY.md).

## Hosted CI and integration hold

Baseline `.github/workflows/ci.yml` explicitly schedules the FHE stress
workspace `packages/confidential-contracts` for every code PR; its remaining
workspace shards also include canceled FHE-related packages. Triggering that
workflow conflicts with this mission's explicit FHE stop-work instruction.
No workflow file is changed here and no existing gate is weakened.

The review submission uses an explicit `[skip ci]` head marker and remains a
draft. Hosted checks are **pending/unverified**, not passed. GitHub documents
that a skipped workflow does not satisfy required checks:
[official skip-workflow guidance](https://docs.github.com/en/actions/how-tos/manage-workflow-runs/skip-workflow-runs).
No merge or activation is authorized by these local results. The CI/FHE-retirement
owner must remove canceled execution while preserving non-FHE gates; then a
new head without the skip marker must pass required hosted checks.

Main's earlier successful runs and other PRs' green checks are historical
dependency evidence only; they do not qualify this head.

## Evidence retention

The separate handoff evidence archive includes the source-pinned setup receipt,
all root/worker red-green and final logs, registry-audit JSON, independent reviews,
six mutation controls and results, four raw performance profiles, and final
browser bundle/metafile/receipt. It contains synthetic fixtures only. Project
code and committed specifications remain in the review branch.
