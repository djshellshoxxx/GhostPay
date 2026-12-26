# GP-SECRETBOX-BROWSER handoff (2026-12-09)

Source pin: branch `test/gp-secretbox-browser`, base `origin/main` 1366f40c47fc4d61b10b6eb48916d1d34b628e5f. All test, fuzz, stress and mutation results below were produced on the code at commit b4f2d9f (later commits change documentation, the generated package map and this handoff only; no code). No production source under `packages/secret-box/src` (other than new test files) was changed.

## Original gap

DEVIATIONS item 6: structured clone into a real Worker, MessageChannel and IndexedDB behaviour of `@ghostpay/secret-box` was asserted only in Node 22; no Playwright run. Verified still open on main 1366f40 before starting.

## What was added (all under `packages/secret-box/`)

- `playwright.config.ts`, `browser/` (static server, fixtures, spec `secretbox.pw.ts`): three Playwright projects (Chromium, Firefox, WebKit) run the built `dist` in real engines. Devdependency `@playwright/test` 1.64.1, the version `apps/web` already pins. Lockfile change is one workspace line.
- 16 browser scenarios, 331 evidence entries per engine (checks plus recorded console messages): positive controls, structured clone, MessageChannel, Worker (module worker, both directions), IndexedDB, serialization surfaces (spread, JSON, string, template, inspect, iteration, Object.keys and similar), explicit access, scope cleanup, async rejection, disposal, payload guard, random, realm edges (iframe, duplicate module), console output, a known-defect probe and a bounded stress campaign.
- Node suites: `src/lifecycle.fuzz.test.ts`, `src/cycles.stress.test.ts`.
- `scripts/mutation-controls.mjs`: runs deliberate breakages in a gitignored throwaway copy (`.mutants/`, deleted afterwards). Nothing defective is committed.
- Scripts: `test:browser`; lint and tsconfig now cover `browser/` and `playwright.config.ts`.

Synthetic secret bytes only. Detector design: a deep walker over every value that crosses a boundary (structured-clone result, message payload, IndexedDB read-back, JSON, string forms, console arguments, own and symbol keys, cross-realm typed arrays, sliding byte runs, hex, base64 and JSON-object-form needles). It fails loudly on depth overflow. Positive controls plant the synthetic secret deliberately and require the detector to fire, including the page and worker unhandled-rejection listeners.

## Results (actual runs)

Engines (Linux, Playwright browsers): Chromium 156.0.8078.4, Firefox 157.0, WebKit 27.2.

| Check | Chromium | Firefox | WebKit |
|---|---|---|---|
| Playwright project tests | pass | pass | pass |
| Scenario evidence entries (16 scenarios; includes 8 console messages) | 331/331 | 331/331 | 331/331 |
| Browser stress: cycles / channel / worker / idb / rejections | 2000/500/200/100/300, 0 failures | same | same |
| Known-defect probe reproduced natively | yes (1 unhandled event) | yes | yes |
| Mutations killed by browser lane | 19 of 20 | 5 of 5 run | 5 of 5 run |

- `npm run test:browser`: `51 passed (34.5s)`, 0 skipped, 0 flaky (3 engines x 17 tests).
- `npx vitest run --coverage`: 5 files, 53 tests passed. Coverage all files 98.85 statements, 98.93 branches, 100 functions, 99.33 lines; thresholds (95/90/95/95) unchanged and met.
- Fuzz, seed 20261209 (override with `SECRETBOX_FUZZ_SEED`): 6000 lifecycle sequences (38,991 operations), 4000 malformed-input cases, 200 `withScopeAsync` cases. Printed summary: `{"seed":20261209,"lifecycleCases":6000,"lifecycleOps":38991,"malformedCases":4000}`. Total above 10,000 cases.
- Stress, same seed: 5000 allocate/access/dispose cycles and 1000 async cleanup and rejection sequences.
- `npm run build`, `npm run typecheck`, `npm run lint` (package): clean (tails in `evidence/final-qa.log`). `bash scripts/scan-secrets.sh`: "OK: no committed env files or key material found"; `node --test scripts/agent/*.test.mjs`: 12 pass, 0 fail, run after regenerating `PACKAGE_MAP.md` (gained the `test:browser` extra-script entry). Both outputs are appended to `evidence/final-qa.log`. The scan was re-run after the evidence files were added: still OK.
- Detector limits: numbers/BigInt, `DOMException` and Blob contents are not scanned.
- Mutation controls (`evidence/mutation-*.json`): historical pre-`#914` donor evidence from `#939` (`b4f2d9f`); unmutated control passes in every run. All 20 anchors in `scripts/mutation-controls.mjs` were updated on 2026-12-26 (`M12`, `M14`, `M15`, `M19`) to match post-`#914` `secretBox.ts` and `scope.ts` (re-run mutation controls once dependencies/browsers are installed). Chromium run (pre-`#914`): all 20 mutants (M01 to M20) killed overall, 19 by the browser lane. On the Node lane 19 are killed by failing tests; M12 (`use()` leaves an async rejection unhandled) ends the Node run through an unhandled-rejection termination (SIGTERM, no failed-test count) and is killed by the browser lane with failing tests. The runner does not check that a mutant dies for its intended reason. M08 (`dispose()` skips the wipe) survives the browser lane because the internal buffer is not observable through the public API; the Node suite kills it. Firefox and WebKit: M01, M04, M07, M09, M12 each killed on both lanes. Do not read "20 of 20" as mutation coverage; it is a set of hand-picked critical safeguards.

## Findings

- F1 (repaired by `#914`, commit `bd66d02e`, already an ancestor of this branch): previously on `1366f40`, `withScope(() => Promise.reject(e))` threw `ASYNC_IN_SYNC_USE` without attaching a rejection handler, leaving the rejection unhandled. `#914` added `rejectIfThenable`, and the browser harness `known-defect-probe` scenario now hard-asserts 0 unhandled rejections (see `DEVIATIONS.md` item 8).
- F2 (characterised): `assertNoSecretBox` uses `instanceof Map/Set/WeakMap`; a box inside a cross-realm Map/Set is not found. No bytes are exposed (a box clones to `{}`); only the loud-failure guard is weakened. Pinned as a KNOWN LIMITATION test, to be flipped when fixed in `secretBox.ts`.
- F3 (characterised): a box from a second module copy is not recognised by the first copy's `isSecretBox`/`assertNoSecretBox`.
- Observed on `1366f40` by hand (not covered by the fuzz suite) and addressed by `#914`: `copyOf(x, null)` and `random(n, null)` throw `TypeError` instead of `SecretBoxError`. Non-function callbacks throw `TypeError` on `1366f40`; the fuzz suite accepts either `TypeError` or `INVALID_INPUT`, so it passes before and after `#914`.
- Engine differences: WebKit prefixes uncaught-error messages with `Error: `; WebKit's console `%s` with a box prints the class name only. Neither exposes bytes.
- No accidental secret exposure was found through any serialization surface in any engine.

## Independent review

A read-only reviewer inspected the harness. Fixed: tautological console test, missing positive controls for the rejection detectors, detector blind spots (cross-realm tags, sliding runs, object-form needle, depth), unlisted-scenario risk, unpinned stress counts, worker and iframe races, engine identity assertion, server path containment, weak mutation kill criteria (now require failing tests, not just non-zero exit), vitest config copy and tsc check in the mutation runner, loose fuzz oracle, overclaiming test titles. Not changed: mutation set size (stated honestly above). Final re-review was not requested.

## Remaining limitations

- Hosted CI workflow `.github/workflows/secret-box-browser.yml` installs Chromium, Firefox, and WebKit and runs `npm run test:browser -w @ghostpay/secret-box -- --forbid-only --max-failures=1` on PRs touching `packages/secret-box/**` or `package-lock.json` (and via `workflow_dispatch`). Mutation evidence in `evidence/mutation-*.json` remains from pre-`#914` donor `#939` and should be refreshed on an environment with Node dependencies and browsers installed.
- Only Linux builds of the engines (Playwright's WebKit reports a Macintosh user agent string; it is still the Linux WebKit build); no Safari proper, mobile, Windows or macOS.
- Guardrail-only model unchanged: no protection against malicious same-realm JavaScript, no physical-memory erasure guarantee.
- Context7 was not available as a tool in this environment; browser API behaviour was checked against the live engines instead.
- `docs/remote/specs/secret-box.md` still says SecretBox is not wired into `apps/web`; not owned here.
- Merge: requires hosted checks and integration-coordinator authorisation (see PR).
