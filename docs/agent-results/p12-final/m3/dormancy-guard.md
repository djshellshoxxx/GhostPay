# P12 dormancy guard (P12F-005, M3 P0 containment)

File: `scripts/tests/p12-dormancy.test.mjs` (node:test; picked up by CI `node --test scripts/tests/*.test.mjs`).
File list via `git -C <root> ls-files` (deterministic; ignores `.p12f-wt`). Root override: `P12F_DORMANCY_ROOT`.

Tests (5): (1) no source in apps/packages/scripts (excl. packages/selective-disclosure/**, this test) has
`from`/`import`/`import()`/`require()`/`import.meta.resolve` of `@ghostpay/selective-disclosure[/...]` or a relative
specifier resolving into packages/selective-disclosure; (2) no tracked package.json except selective-disclosure's lists it in
dependencies/devDependencies/peerDependencies/optionalDependencies; (3) apps/web/vite.config.ts has no reference
(alias); (4) scanner self-test with 7 synthetic offenders (flagged) and 5 clean/exempt inputs (not flagged), plus manifest
and alias offenders; (5) apps/web/dist must not contain `ghostpay.sd.` - explicitly SKIPPED with reason when dist is absent.

## Runs (2026-12-09, Node 22)
| Command | Result |
|---|---|
| `node --test scripts/tests/p12-dormancy.test.mjs` (main tree, ed1f19d1+branch) | 5 tests: pass 4, fail 0, skipped 1 (dist absent), ~250 ms |
| `P12F_DORMANCY_ROOT=/home/user/GhostPay/.p12f-wt/831 node --test scripts/tests/p12-dormancy.test.mjs` | pass 4, fail 0, skipped 1 (dist absent), ~245 ms: PR #831 head 6065978a is dormant |
| Red demo: temp git repo (120 filler files, offending import, web package.json dep, vite alias) via `P12F_DORMANCY_ROOT` | tests 1-3 FAIL, test 4 pass, test 5 skip |

Non-flagged mentions (correct): `scripts/privacy-completion/check.mjs:127` and `scripts/privacy-test-lanes.json` name the
package as a string/workspace path, not an import.

### Lead recheck update (2026-12-09)
Independent recheck (U1) found that relative specifiers were matched only against the repo-relative prefix, so a path into
another checkout's `packages/selective-disclosure` (e.g. `scripts/p12-final/browser/sd-harness-entry.mjs` importing
`../../../.p12f-wt/831/packages/selective-disclosure/dist/index.js`) was neither flagged nor exempted. Fix in
`scripts/tests/p12-dormancy.test.mjs`: a relative target now matches any `packages/selective-disclosure` path segment, and the
mission QA harness folder `scripts/p12-final/` is an explicit, documented exemption (`QA_EXEMPT_PREFIXES`; it is never built into an
app; the dist test 5 still guards shipped output). Self-test gains a cross-checkout offender and the exempt case.
- `node --test scripts/tests/p12-dormancy.test.mjs` on the branch: 5 pass, 0 fail, 0 skip (apps/web/dist present, so test 5 ran).
- With `P12F_DORMANCY_ROOT=.p12f-wt/831` (now at dff0ddc7): 4 pass, 1 skip (no dist in that worktree).
- Red path: with the exemption list emptied, test 1 fails naming `sd-harness-entry.mjs` and the self-test fails (3 pass, 2 fail); restored.

## Limitations
- The dist test (5) did NOT run: `apps/web/dist` does not exist in either tree. Skip is not a pass; run after `npm run build -w @ghostpay/web`.
- Static regex scan: does not catch computed or template-literal specifiers (`import(x + '...')`, so `scripts/p12-final/fuzz/c5-sd-envelope.mjs` is covered only by the exemption), triple-slash references or tsconfig `paths` aliases; only vite config is checked for aliasing.
- Lint: `npx eslint --config eslint.config.js` exits 0 but reports the file as ignored (scripts/tests is in the repo ignore list); `--no-ignore` gives a TS project-service parse error, not a rule violation.

### M5 R4-03 hardening (2026-12-09)
Review R4-03 (low, confirmed) showed further gaps: only `apps|packages|scripts` were scanned (`examples/` already imports
`@ghostpay/*`), literal forms used in apps/web were missed (backtick `import()`, `new Worker(new URL(.., import.meta.url))`,
`import.meta.glob`), and the `scripts/p12-final/` prefix exemption was too wide. Changes in `scripts/tests/p12-dormancy.test.mjs`:
- scans every tracked source (`.js/.mjs/.cjs/.ts/.tsx/.jsx/.vue/.svelte/.html`) outside `packages/selective-disclosure`, with sanity
  asserts that `apps/`, `packages/`, `scripts/` and `examples/` are all seen;
- adds literal template `import()`/`require()`, `new URL(..., import.meta.url)`, `import.meta.glob` (single or array, `!` negation),
  HTML `<script src>`, triple-slash `path`/`types` references, root-absolute `/packages/selective-disclosure/...` paths, and
  `bundleDependencies`/`bundledDependencies`;
- exemptions are now file-level (`QA_EXEMPT_FILES`: `scripts/p12-final/browser/sd-harness-entry.mjs`,
  `scripts/p12-final/fuzz/c5-sd-envelope.mjs`) and must be tracked (stale-exemption assert on the own tree);
- the self-test asserts exactly one offender per synthetic case (18 offenders, including `scripts/p12-final/other.mjs` to prove the
  exemption is narrow) and that real-world benign Worker/glob/HTML forms stay clean.

Results: branch 5 pass / 0 fail / 0 skip (0.37 s); `.p12f-wt/831` (dff0ddc7) and `.p12f-wt/873` (080d22b3) 4 pass / 1 skip (no web dist).
Red path in a scratch `git clone --shared` with a staged `examples/zz/a.mjs` using `new Worker(new URL('../../packages/selective-disclosure/...', import.meta.url))`:
test 1 fails naming that file. Remaining limits: runtime-computed specifiers, tsconfig `paths`; the dist test still skips in the rest-0 CI
job (no web build), see the e2e bundle check below once added.
