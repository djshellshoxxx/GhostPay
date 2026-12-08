# Tests (code head `39345768`, base main `c421830a`; Linux, 2 CPU, Node 22)

| Suite | Command (cwd apps/web unless noted) | Result |
|---|---|---|
| Red check | `vitest run src/lib/clipboardPrivacy.test.ts` with fix stashed | FAIL as expected: 2 of 33 (retry-at-click, retry-after-refused-write). The 3 negative-safety tests pass without the fix by design. |
| Clipboard unit | same, with fix | PASS 33/33 |
| Related component unit | `vitest run` SensitiveClipboard, CopyButton.clipboard.fuzz, SecretBackup, Common | PASS (SecretBackup.views failed to resolve a not-yet-built lib in the first run; covered by the full run) |
| Full web unit | `npx vitest run` | 4853 passed, 49 skipped, **1 FAIL**: `scannerCore.fuzz.test.ts` "one million generated wire logs" timed out at 180 s on this 2-CPU box. Unrelated to clipboard, file untouched, not re-run on a larger machine. |
| nocov unit | `vitest run --config vitest.nocov.config.ts` | PASS 3/3 |
| typecheck | `npm run typecheck -w @ghostpay/web` (root) | PASS |
| lint | `npm run lint -w @ghostpay/web` (root) | PASS |
| web build | `npm run build` via Playwright webServer incl. scan-bundle | PASS |
| E2E Chromium (repo config) | `playwright test --project=desktop e2e/sensitive-clipboard.spec.ts e2e/invoice-link-clipboard.spec.ts` | PASS 6/6 (before the new e2e test was added) |
| E2E Chromium+Firefox+WebKit | same specs, temporary uncommitted config using Playwright-bundled browsers | PASS 21/21 (7 tests x 3 browsers, incl. the new retry test) |

Not run: other repo e2e specs, mobile/device projects, repo-wide `npm test`, mutation testing, Mythril/contract gates (no contract change), real-OS clipboard behavior (browsers used a mocked clipboard; real unfocused-tab behavior is not exercised). The new e2e test was not run red against the old code; the unit tests were. Native Firefox/WebKit lane is not in the repo config (PR #843).

Coverage of requested scenarios by existing + new tests: copy and clear, newer content preserved, repeated/overlapping copies, denied/missing read and write, component unmount, preference revoke, pending native writes, backup Hide/Lock/leave, fuzz of recopy deadlines (CopyButton.clipboard.fuzz).
