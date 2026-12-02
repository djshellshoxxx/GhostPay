# Fail-closed privacy-layer import — 2026-12-01

## Source and scope

- Branch/worktree: `fix/privacy-import-layers-20261201`, `C:/Users/new/Desktop/newghostpay/wt-privacy-import-layers-20261201`.
- Source base: `4dda7bafef39e3a8e7d113609c8cfacf1337f794`, retaining the separately qualified CP-5 candidate `dc93fcc9749eb776124d125682edc108a7d8b6c8`.
- Ownership-only checkpoint: `8c8385b2a0e5f113c25839ccc428c5d146954a0c`.
- Reviewed runtime/test/docs checkpoint: `09bbf83ddf26d1bdb42a8812d9212887a356ff37`; tree `7e83ed3e40f09e76ef3c96175dcf52578332ed74`.
- Own only serializer, its existing/new regression tests, package import documentation and this handoff. Both coordinators confirmed no competing serializer claim. Executor, CP-5 tests, toolkit, app code, dependencies, workflows and original refs are unchanged.

## Defect and final behavior

An imported `rpcMode: "quorom"` previously became `single`; an unsupported transport disappeared and became implicit direct. A malformed setting in a saved default run could normalize back to the original hash and be accepted. Invalid explicit controls now return `null` before pipeline construction instead of selecting a weaker setting.

Missing/`undefined` v1 fields retain defaults. All recognized modes/profiles survive unchanged; capability/environment/self-test qualification remains with validation. Unknown transport purposes refuse, while unrelated metadata still gets scrubbed. Import refusal does not modify input. Stored-run hashes and valid formats are unchanged; hashes are never repaired. This is the deliberately stricter import boundary required by the newer no-silent-downgrade instruction, with the older field-dropping convention documented in deviation 15.

This closes the bounded import defect locally. The library remains a dormant testnet proof of concept; real drivers, browser integration, broader composition/recovery and activation gates are not certified here.

## Executed verification

All program checks used Node `v22.23.5`, existing lockfile dependencies, and serialized children. Private physical dependencies were copied because the toolkit correctly refuses executable paths outside its checkout. No package/lockfile or path-guard change was made.

| Check | Actual result |
| --- | --- |
| Unchanged toolkit sensitivity validator at clean `8c8385b2` | Four healthy controls passed; all four fixed in-memory faults produced selected assertion failures; mutation targets unchanged |
| New import suite against baseline | **30 failed / 29 passed**, all failures were assertion failures |
| New + existing serializer suites after repair | **68/68 passed**, no selected skips |
| Full owning package, original V8 thresholds | **841/841 passed**, 14 files; 99.36% statements, 97.26% branches, 99.71% functions, 99.45% lines |
| Package typecheck, typed ESLint, build | All exit 0 |
| Canonical committed-secret and staged whitespace checks | Exit 0 |
| `privacy-composition` smoke, qualification, stress | Each passed all 3 selected assertions; clean committed source, no drift, no selected skips |

The existing matrix test touched its snapshot's stat/line-ending metadata. Actual raw bytes and original Git blob both equaled `a8fb28f3f9967ff6650b2a445c5c91cd8800d03d`. Refreshing the same index blob cleared the flag; no snapshot change was committed.

### Replay and local evidence

Run from the owning package:

```text
node ../../node_modules/vitest/vitest.mjs run --coverage --pool=threads --maxWorkers=1 --fileParallelism=false
node ../../node_modules/typescript/bin/tsc -p tsconfig.json --noEmit
node ../../node_modules/eslint/bin/eslint.js --config ../../eslint.config.js src
node ../../node_modules/typescript/bin/tsc -p tsconfig.build.json
```

The local Node 22 executable is `C:/Users/new/Desktop/newghostpay/wt-invoice-fragment-20261201/.integration-fixtures/node22-ci/node-v22.23.5-win-x64/node.exe`; replace `node` with it for the exact runtime. Source-only import tests are `src/serialize.layers.test.ts`. JSON RED/GREEN reports and package/type/lint/build logs are under `.integration-fixtures/import-layers-20261201/`.

Toolkit proof: `.integration-fixtures/feature-qualification/mutation-xg1iWI/sensitivity.json`, command `node tools/feature-qualification/validate-tools.mjs`. It records tool/lockfile/target hashes, controlled-fault classification and unchanged targets. It is a narrow tool proof, not all-feature acceptance.

At exact runtime commit `09bbf83d`, replay `node tools/feature-qualification/run.mjs --feature privacy-composition --profile PROFILE --seed SEED` from the root:

| Profile | Seed | Local summary |
| --- | --- | --- |
| smoke | `import-layers-smoke-20261201-1` | `.integration-fixtures/feature-qualification/run-fm1bTD/summary.json` |
| qualification | `import-layers-qualification-20261201-1` | `.integration-fixtures/feature-qualification/run-mnyCoo/summary.json` |
| stress | `import-layers-stress-20261201-1` | `.integration-fixtures/feature-qualification/run-b6n7U7/summary.json` |

The summaries record source/tree, Node, tool/lockfile hashes and limits. Stress budgets were 4096 cases per applicable property, 512 repeated samples and 1024 schedule iterations, with one 768 MiB child; this is not 4096 independent real-driver journeys. `completionStatus` remains `unverified` for the broader feature.

## Independent review and native scan limitation

Two separate workers reviewed the ordinary-record/JSON import path and acceptance tests without editing source or running programs. Both found no blocking issue. They verified invalid-control refusal, original-hash regressions, v1 compatibility, recognized-value preservation, pure input handling and unchanged executor/toolkit. Their source-only reviews are distinct from the parent-run checks above and are not formal GitHub approvals.

Reviewed blobs: runtime `2441829b1bd7133271fa159d5d5537c2f2d57f35`; existing tests `d7dc1992b33a683b684247cbdd545189a77ce019`; new tests `ef387b7584196bfe25b5c90c931db503092ef5a0`.

An additional managed diff scan of `8c8385b2..09bbf83d` could not start. Exact diagnostic: `Review changes requires a non-bare Git worktree with a resolvable HEAD.` Its tool identity was `new`, while the sandbox-created worktree belonged to `CodexSandboxOffline`, and preceding Git reads reported dubious ownership. No scan ID/report exists; native changed-file coverage is **0/5**, with no findings conclusion. No trust configuration, ownership or permission rule was changed to bypass that boundary.

## Integration gates

At this cycle's refresh main remained `0934ea094cb1db90293b74d2d1e9d9324e09a883`; generation 79 remained held by `claude-cloud-lead-ghostpay-6a`. The other coordinator already owns the human stop/release question; none was duplicated. This branch does not alter main, lease, frozen candidates or stopped products.

Publication and exact-head hosted CI are still required. The parent CP-5 candidate's prior Foundry HTTP 618 failures are not passing tests and do not qualify this new head. Preserve the parent candidate and treat this as an additive, separately reviewable five-file runtime/test/docs change. All required resulting-head checks and legitimate integration ownership must be satisfied before main merge. No release, deployment or activation occurred.
