# Tests (base main `c421830a`; Linux, 2 CPU, Node 22)

## Current D2-fix head checks
| Suite | Command (cwd apps/web unless noted) | Result |
|---|---|---|
| D2 red check | `vitest run src/lib/clipboardPrivacy.test.ts` before `clipboardPrivacy.ts` edit | FAIL as expected: 2 of 35 (non-activating `keydown` for recovery & timed copy). |
| Clipboard + related unit | `vitest run src/lib/clipboardPrivacy.test.ts src/components/SensitiveClipboard.test.tsx src/components/CopyButton.clipboard.fuzz.test.tsx src/components/SecretBackup.test.tsx src/components/Common.test.tsx` | PASS 89/89 (5 files; 35/35 in `clipboardPrivacy.test.ts`). |
| SecretBackup views unit | `vitest run src/components/SecretBackup.views.test.tsx` | PASS 5/5. |
| typecheck | `npm run typecheck -w @ghostpay/web` (root) | PASS. |
| lint | `npm run lint -w @ghostpay/web` (root) | PASS. |
| E2E Chromium+Firefox+WebKit | `playwright test -c playwright.xbrowser.tmp.config.ts e2e/sensitive-clipboard.spec.ts e2e/invoice-link-clipboard.spec.ts` (temp uncommitted config) | PASS 21/21 (7 tests x 3 browsers, incl. Escape/Shift ignore and newer-content preservation on click retry). |

## Prior head (`fa4a7233` / `39345768`) checks
| Suite | Command (cwd apps/web unless noted) | Result |
|---|---|---|
| Hosted CI (PR #874 at `fa4a7233`) | GitHub Actions | PASS 42/42 (4 deploy/merge-queue jobs skipped as expected for PR), incl. `ts-test (web)`, `e2e (full)`, `e2e (lean)`, `Pages artifact on anvil (browser)`, `beta acceptance`, `CodeQL`, `contracts-*`, `CLI`. |
| D1 red check (`39345768`) | `vitest run src/lib/clipboardPrivacy.test.ts` with fix stashed | FAIL as expected: 2 of 33 (retry-at-click, retry-after-refused-write). |
| Full web unit (`39345768`) | `npx vitest run` | 4853 passed, 49 skipped, **1 FAIL**: `scannerCore.fuzz.test.ts` "one million generated wire logs" timed out at 180 s on this 2-CPU box (known container flake documented in `scripts/dev/README.md:52`; passed in hosted CI `ts-test (web)`). |
| nocov unit (`39345768`) | `vitest run --config vitest.nocov.config.ts` | PASS 3/3. |
| E2E Chromium (repo config, `39345768`) | `playwright test --project=desktop e2e/sensitive-clipboard.spec.ts e2e/invoice-link-clipboard.spec.ts` | PASS 6/6. |

Not run on current D2 head: full 364-file local unit suite (covered by focused 6-file unit suite + upcoming hosted CI `ts-test (web)`), other repo e2e specs, mobile/device projects, repo-wide `npm test`, mutation testing, Mythril/contract gates (no contract change), real-OS clipboard behavior (browsers used a mocked clipboard). Native Firefox/WebKit lane is not in the repo config (PR #843).

Coverage of requested scenarios by existing + new tests: copy and clear, newer content preserved (including on retry), repeated/overlapping copies, denied/missing read and write, non-activating `Escape`/modifier keys ignored, component unmount, preference revoke, pending native writes, backup Hide/Lock/leave, fuzz of recopy deadlines (`CopyButton.clipboard.fuzz`).
