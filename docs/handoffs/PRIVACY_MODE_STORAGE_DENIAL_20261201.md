# Privacy mode with denied browser storage — 2026-12-01

Work in progress; no completion, hosted CI or release claim.

- Base: main `0934ea094cb1db90293b74d2d1e9d9324e09a883`.
- Branch: `fix/privacy-mode-storage-denial-20261201`.
- Scope: the preference reader in `apps/web/src/lib/privacyMode.tsx`, focused regression tests, additive ownership and this handoff.
- Existing acceptance: unreadable or invalid saved privacy preference fails closed to masked (ACTIVE_WORK global masking entry).

The localStorage property getter can throw SecurityError when an origin is opaque or storage is denied by policy, as specified by the [HTML Standard](https://html.spec.whatwg.org/multipage/webstorage.html#dom-localstorage-dev). The current helper collapses that failure into the same undefined value used for no window; the preference reader then turns masking off. The exact-base preference source reproduced true before getter denial and false afterward in an in-memory TypeScript/VM probe. The native Vitest regression below is required before changing production.

Plan: create a regression for getter denial and its rendered preference consumer, verify it fails for the expected shown-versus-masked behavior, make the smallest reader change preserving server and explicit-override behavior, then run native focused/adjacent tests and applicable original checks. Do not modify controls, settings, payments or other workers.

## Ownership and reproduction checkpoint

The coordinator received explicit no-objection replies from both live privacy coordinators. The current changed-file inventories of #766 (63 files) and #818 (149 files) contain neither privacyMode runtime nor its test paths. This is a narrow current collision check, not exhaustive clearance of all historical branches.

Native RED used Node 22.23.5 from the invoice-fragment task runtime. Command from apps/web: `node ../../node_modules/vitest/vitest.mjs run src/lib/privacyMode.test.tsx src/lib/privacyMode.storage-denial.test.tsx --coverage=false --maxWorkers=1`. Exit 1, duration 221.70 s: the new suite ran 6 cases, with 4 expected failures and 2 passes. Getter denial returned false instead of true and the rendered consumer showed `shown` instead of `masked`. The original privacyMode suite did not run because its separate fork startup timed out during severe host memory pressure. That unhandled infrastructure error is retained separately from the four genuine regression failures. No production file had changed when RED ran.

## Verified local checkpoint

Production changes only `readPrivacyMode`: an explicit no-window guard retains the server fallback, then both the localStorage property read and getItem call occur inside the fail-closed catch. The `storage` helper, save behavior and listener behavior are unchanged.

The new six-case suite covers initial property denial, losing access to a saved mask, the real preference hook/provider consumer, deliberate unsaved on/off choices with false persistence results, restored access without an override, and the no-window fallback. Existing suites continue to cover readable absent/0/1, malformed saved text, getItem denial, quota denial, temporary-reveal revocation and actual masking/controls in the shell.

GREEN command from apps/web: `node ../../node_modules/vitest/vitest.mjs run src/lib/privacyMode.storage-denial.test.tsx src/lib/privacyMode.test.tsx src/components/SensitiveContent.test.tsx src/AppShell.masking.test.tsx --coverage=false --maxWorkers=1`. **Exit 0: 4 files, 35 tests passed, no failures; 246.13 s.** Runner and sole worker were confirmed exited afterward. This invocation includes the existing PrivacyControls behavior through the shell suite. No test, timeout, threshold or assertion was weakened.

Runtime: `C:/Users/new/Desktop/newghostpay/wt-invoice-fragment-20261201/.integration-fixtures/node22-ci/node-v22.23.5-win-x64/node.exe`, independently executed and reported `v22.23.5`. An isolated root node_modules junction reuses the coordinator checkout's installed dependencies and built workspace packages; no install, lock or shared dependency modification was performed. The worktree source starts at exact current-main baseline.

## Remaining qualification

Coverage, full app typecheck, lint, build, browser acceptance and hosted exact-head CI are not yet run on this checkpoint. Heavy local checks are serialized by the coordinator on the 4 GiB host; the initial fork-start timeout is not suppressed. Independent diff review and GitHub publication/integration remain with the coordinator. No remote write, deployment, live transaction, integration-lock mutation or main merge was performed by this worker.
