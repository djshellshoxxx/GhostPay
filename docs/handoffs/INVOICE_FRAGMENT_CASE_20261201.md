# Invoice fragment prefix consistency — 2026-12-01

Status: locally qualified and independently reviewed with no reportable findings in the source diff. Hosted CI and main integration remain open. This is not application-wide qualification or release acceptance.

## Scope and source

- Baseline: `0934ea094cb1db90293b74d2d1e9d9324e09a883` (remote main, rechecked before publication).
- Branch: `fix/invoice-fragment-case-20261201`; isolated checkout `wt-invoice-fragment-20261201`.
- Regression checkpoint: `829827ea4af41eed35a67d7e53ca773266187db8`; repair: `ae35e2f1d9b158fbe6d4c8134af3313e28fb3324`.
- Owned source: `packages/payment-uri/src/invoice-link.ts`, new `invoice-link.fragment-case.test.ts`; additive ownership claim and this handoff only. Other chats retain recovery, journal, scanner, privacy-retention and future-pipeline work. Existing local clones, dirty worktrees and invalid mobile metadata were preserved.
- Recovery check: all 196 open PR inventories were examined, including complete Git diffs for 17 capped inventories. No open PR owned this source or dedicated new test. Historical punycode and QR assembler repairs are already integrated and were not reimplemented.

## Behavior

The shared link parser's case-insensitive regular expression accepted all case variants of `#gpi=v1.` and returned a normalized prefix. The invoice envelope decoder and link builder require that prefix verbatim. The repair checks the actual fragment prefix before returning, retaining case-insensitive scheme/host handling and the exact payload bytes. Rejection remains the fixed `PaymentUriError` code `INVALID_LINK`.

This is library consistency. The web QR classifier already checks the exact prefix before invoking this parser; no released UI bypass, fund-loss exploit or additional authentication guarantee is claimed. Ciphertext validation/authentication still belongs to the envelope decoder. No crypto primitive, dependency, persisted format, contract, deployment, dormant module or privacy setting changes.

## Qualification

Commands below ran in the isolated checkout. Dependencies reuse the existing pinned installation through an ignored junction; the web consumer has a local ignored override pointing at this checkout's rebuilt payment-URI package. Its resolved import path was checked before execution.

| Check | Actual result |
| --- | --- |
| New regression on baseline source | 15 failed, 4 passed: each noncanonical prefix variant was incorrectly accepted. |
| Full payment-URI suite, Node 22.23.5 / Vitest 5.0.5 | 17 files, 311 passed, zero failed/skipped. Includes all 19 new cases and existing seeded host/path/port fuzz. |
| Coverage | Statements 97.51%, branches 97.12%, functions 100%, lines 99.15%; existing thresholds unchanged. |
| Package typecheck, lint and build | Each passed. |
| Built exported API variant sweep | 2,688 synthetic links passed across all 16 prefix-case combinations, seven payload lengths, three scheme variants, two hosts and four paths. Both parser entry points checked. |
| Focused web classifier consumer check | 3 passed, 22 unrelated cases excluded by the explicit name filter; no full-web or browser suite claimed. |
| Additional malformed suffix probe | LF, CR, CRLF, Unicode line/paragraph separators, space, second fragment and query suffix all refused with `INVALID_LINK`. |
| Git Bash secret scan; diff whitespace check | Passed. |
| Separate AI-assisted source/QA review | No actionable findings in the repair, regression tests and direct supporting code. |
| Canonical security diff scan | Completed and sealed: `b039b9b3-425a-4bab-8fb0-f1d2caf83657`, exact `0934ea09..ae35e2f1`; zero findings, all three changed files accounted for, no deferred work. Separate AI-assisted source review only; tests were executed by the coordinator. This later evidence-only handoff is outside that sealed range. |

From `packages/payment-uri`:

```powershell
node ../../node_modules/vitest/vitest.mjs run src/invoice-link.fragment-case.test.ts --coverage=false --maxWorkers=1
& '../../.integration-fixtures/node22-ci/node-v22.23.5-win-x64/node.exe' ../../node_modules/vitest/vitest.mjs run --coverage --maxWorkers=2
```

From the repository root:

```powershell
npm run typecheck -w @ghostpay/payment-uri
npm run lint -w @ghostpay/payment-uri
npm run build -w @ghostpay/payment-uri
& 'C:\Program Files\Git\bin\bash.exe' scripts/scan-secrets.sh
git diff --check
```

From `apps/web`:

```powershell
& '../../.integration-fixtures/node22-ci/node-v22.23.5-win-x64/node.exe' ../../node_modules/vitest/vitest.mjs run src/lib/qrClassify.test.ts --coverage=false --maxWorkers=1 -t 'invoice|link|fragment'
```

Disposable logs and the exported-API sweep result remain under ignored `.integration-fixtures/invoice-fragment-20261201/`. The sweep is bounded local testing with synthetic strings, not a deployed-system stress test.

## Runtime compatibility and remaining gates

CI pins Node 22 in `.github/actions/setup-node-libs/action.yml`. The initial full run under local Node 26.13.1 yielded 307 passed and four failures in unchanged invalid-punycode tests, including their independent `new URL()` assumptions. Local Node 24.22.3 also accepted the three IDN strings; Node 22.23.5 refused them and passed the full suite. Tests and host guards were not weakened. Broader Node 24/26 compatibility remains unqualified.

Node 22's official Windows x64 archive was checked against the published SHA-256 `4a191082e9706866830379d577d2cc8a50c776fcd9436a8d061b063ed0d9a0e3` before extraction into the ignored fixture directory. No system runtime or package dependency was changed.

Next: publish the source-pinned PR and obtain exact-head hosted checks. Main integration remains blocked by the held generation-79 lease at `489f8d50b8382433381b981d00ad9b170197d7e2`; its expiry is not release. Only the holder's release or protocol-compliant stop evidence permits reconciliation. Do not mark the feature integrated, activate future privacy modules or start application-wide release qualification on this evidence.
