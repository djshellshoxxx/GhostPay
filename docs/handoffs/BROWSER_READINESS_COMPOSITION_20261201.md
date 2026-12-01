# Browser readiness composition — 2026-12-01

## Outcome and source

The Web Locks readiness candidate now retains the missing real-browser regression from the final digest-deadline candidate. This completes the source integration requested in [#798 comment 7252882918](https://github.com/djshellshoxxx/GhostPay/pull/798#issuecomment-7252882918); hosted execution of the combined candidate remains required.

- Main baseline: `0934ea094cb1db90293b74d2d1e9d9324e09a883`.
- Web Locks donor #798: `d8ee7ac062df0905e5616b1440371fce01865caf`.
- Digest qualification donor #767: `2166116b98931f631ecc75ea8cf230fcc56c7ef6`.
- Local claim: `adc73228`; implementation merge: `eefe239fae84d36822c7a3b0456b831073490b1a`, tree `4851454741e132ce0458a343ce024defcd40631e`.
- Branch: `test/browser-readiness-composition-20261201`. Both authentic donor heads are ancestors. No original branch or archive ref was rewritten.

The only executable-file delta from #798 is the additional stalled-digest case in `apps/web/e2e/browser-checks.spec.ts`. All #798 spec bytes remain unchanged. The #767 case retains all seven assertions; its two result arrays each gain one final `Passed` for the Web Locks row. The known-answer digest alone is delayed, the late response still uses native WebCrypto, and both storage-cleanup assertions remain. The three existing #798 cases are unchanged. No production, catalog, dependency, contract, workflow, payment activation or excluded-product changes were made.

The `ACTIVE_WORK.md` conflict was resolved by retaining both source claims and the new composition claim. The existing digest-deadline handoff is preserved verbatim from #767, including its original evidence and limitations.

## Verification

All results below concern implementation `eefe239fae84d36822c7a3b0456b831073490b1a`; this handoff adds documentation only. Node was `24.22.3`, repository-locked Playwright `1.64.1`, and Vitest `5.0.5`.

| Check | Result |
| --- | --- |
| Authentic ancestry and spec preservation | Passed: both source heads retained; exact #798 text plus exact donor case with only the two stated array extensions. |
| Focused Vitest | 4 files, 58 tests passed, 0 failed or skipped. |
| Changed-file typed ESLint | Passed. |
| Library build | Passed. |
| Full web typecheck | Passed, exit 0. |
| Full build and original bundle scan | Not qualified here. The original Playwright command reached its unchanged 180-second web-server deadline before tests. A direct build was then cancelled at the coordinator's request to avoid duplicating the final combined candidate's build. |
| Lean build and original bundle scan | Not run on this subtree; reserved for the final combined candidate. |
| Local browser acceptance | Blocked. Independent direct Playwright launch confirmed `/usr/lib/chromium/chromium` is missing behind `/usr/bin/chromium`; browser exited 127. Zero application browser assertions executed. |
| Independent source review | Separate agent approved the exact implementation head; no blocking source finding. This is not a formal GitHub approval or runtime qualification. |

Commands, run from the repository root unless a web-workspace prefix is shown:

```sh
npm run build:libs
NODE_OPTIONS=--max-old-space-size=4096 npm run typecheck -w @ghostpay/web
# From apps/web:
NODE_OPTIONS=--max-old-space-size=4096 ../../node_modules/.bin/vitest run --coverage=false src/lib/browserChecks.test.ts src/lib/browserChecks.locks.test.ts src/components/BrowserChecks.test.tsx src/i18n/securityKeys.test.ts
NODE_OPTIONS=--max-old-space-size=4096 ../../node_modules/.bin/eslint --config ../../eslint.config.js e2e/browser-checks.spec.ts
GHOSTPAY_CHROMIUM=/usr/bin/chromium GHOSTPAY_LOCAL_BUILD_PROFILE=full NODE_OPTIONS=--max-old-space-size=4096 ../../node_modules/.bin/playwright test e2e/browser-checks.spec.ts --project=desktop --grep 'a stalled digest' --reporter=list
```

The original browser command failed with `Timed out waiting 180000ms from config.webServer`; its timeout was not raised. A separate `chromium.launch({ executablePath: '/usr/bin/chromium', headless: true, args: ['--no-sandbox'] })` failed with `/usr/bin/chromium: 153: exec: /usr/lib/chromium/chromium: not found`. These are retained failures, not passing browser or build evidence. The follow-up full `npm run build -w @ghostpay/web` was interrupted with exit 130 before a terminal build result, because root had already composed this work and was reserving full/lean qualification for that combined source. The standalone successful typecheck remains valid evidence of that check alone.

Focused unit output:

```text
Test Files  4 passed (4)
     Tests  58 passed (58)
  Duration  6.63s
```

## Integration handoff

Root owns publication of a consolidated draft candidate. Recheck remote heads, combined-source checks and legitimate integration ownership before any main merge. Generation 79 was still held during this work; no lease takeover, deployment or main merge was performed by this worker. The November 25 stop-work directive and all ten product exclusions remain intact.

The next worker should execute all four browser-checks cases on both full and lean profiles using the combined candidate, preserve the missing-support/no-wallet/no-egress checks and late-digest/storage-cleanup assertions, and record the exact checkout SHA and original reports. A browser-launch failure must remain an environment failure, never a passing application test. Preserve #766's separately owned ControlTip work during later integration. Do not close either donor merely because this local candidate exists.
