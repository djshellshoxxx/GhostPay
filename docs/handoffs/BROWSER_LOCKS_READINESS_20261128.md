# Browser readiness: Web Locks completion

Date: 2026-11-28 Pacific. PR: [#798](https://github.com/djshellshoxxx/GhostPay/pull/798).
This is an implementation and qualification record, not a beta release authorization or an independent external audit.

## Source and ownership

- Main base: `0934ea094cb1db90293b74d2d1e9d9324e09a883`.
- Published implementation: `e5d96cc512ae5c23ffadbf50ccb6e27f88173db1`.
- Implementation tree: `590cfead32dfe0f18edaa819e9120390c0889478`.
- Existing digest deadline donor #767: `7534b8a656de126bf0f233912ed3b184e3cb1b60`, preserved as a commit parent. Its branch and PR were not changed.
- Runtime `browserChecks.ts` blob: `c964e936bdf299ab1ea36623d9c142085a4df561`.
- Worker: ChatGPT coordinator `2302baf8c372`; remote branch `feat/browser-web-locks-self-check-20261128`.
- The published Git tree was verified byte-for-byte against the local implementation. A fresh read-only fetch then confirmed an empty source diff, and the browser acceptance ran on the published implementation SHA.

## Completed behavior

The existing self-checks tested secure context, SHA-256, localStorage and IndexedDB, but omitted Web Locks. The payment-attempt journal already refuses new transaction requests without Web Locks, so an otherwise passing footer did not identify that missing prerequisite before checkout.

The fifth check requests an exclusive lock with a cryptographically random diagnostic name and a `:locks` suffix. Its callback returns immediately. A pass requires both a matching acquisition callback and resolution of the request promise, after release. The five-second deadline aborts queued acquisition; late completion cannot change the settled result.

| Result | Meaning |
| --- | --- |
| Passed | A matching exclusive diagnostic lock was acquired and the request resolved after release. |
| Unavailable | The API is absent, inaccessible or not callable, or cryptographic randomness for an isolated probe name is unavailable. |
| Failed | The request throws/rejects, acquisition evidence is missing or malformed, or the acquisition/release does not complete within five seconds. |

The footer adds an accessible label and distinct failed/unavailable explanations in the four existing catalogs. Explanations retain reviewed/source fallback; unreviewed translations were not approved. The advice preserves backups and pending transaction hashes before changing browsers.

The probe does not inspect or acquire application locks, access payment records, request a wallet, or make a network request. Existing journal guards and the self-check limitations remain unchanged. No contract, dependency, hosted service, chain scope, stopped product, deployment or payment-execution change was made.

## Executed validation

Node `24.22.3`; repository-locked Vitest `5.0.5` and Playwright `1.64.1`; local Chromium `158.0.8127.0`.

| Check | Result |
| --- | --- |
| New lock-probe regression against the pre-implementation source | 18 failed, demonstrating the missing result. |
| Same lock-probe regression with implementation | 18 passed. Covers absent/denied providers, random names, native receiver binding, release completion, invalid callbacks, throws/rejections, timeout, abort, late completion and cleanup. |
| Focused existing/new unit and component suites | 5 files, 204 tests passed: `browserChecks.test.ts`, `browserChecks.locks.test.ts`, `BrowserChecks.test.tsx`, `securityKeys.test.ts`, `walletJournal.adversarial.test.ts`. |
| Library build | `npm run build:libs`: exit 0. |
| Full web typecheck | `NODE_OPTIONS=--max-old-space-size=4096 npm run typecheck -w @ghostpay/web`: exit 0. |
| Full web lint | `NODE_OPTIONS=--max-old-space-size=4096 npm run lint -w @ghostpay/web`: exit 0. |
| Lean production build, bundle scan and native browser acceptance | 3/3 passed using the normal Playwright configuration and `GHOSTPAY_LOCAL_BUILD_PROFILE=lean`. |
| Full production build, bundle scan and native browser acceptance | 3/3 passed using the normal Playwright configuration and `GHOSTPAY_LOCAL_BUILD_PROFILE=full`. |
| Catalog validation | `node scripts/i18n/check.mjs`: 4 catalogs, 0 errors, 995 warnings. Existing catalog metadata retained. |
| Secret scan | `bash scripts/scan-secrets.sh`: exit 0; no committed env files or key material found. |
| Whitespace validation | `git diff --check`: exit 0. |
| Independent AI-assisted source review | No blocking correctness, lifecycle, accessibility or localization finding. Runtime blob above was reviewed; this is not an external audit. |

Focused test command, from `apps/web`:

```sh
npm exec -- vitest run src/lib/browserChecks.test.ts src/lib/browserChecks.locks.test.ts src/components/BrowserChecks.test.tsx src/i18n/securityKeys.test.ts src/lib/walletJournal.adversarial.test.ts --coverage=false
```

Browser command, from the repository root, run once with each profile:

```sh
NODE_OPTIONS=--max-old-space-size=4096 \
GHOSTPAY_CHROMIUM=/tmp/chromium \
GHOSTPAY_LOCAL_BUILD_PROFILE=lean \
npm run test:e2e -w @ghostpay/web -- e2e/browser-checks.spec.ts --project=desktop
```

The three browser cases verify the five checks throughout the main views, native temporary-lock cleanup, the existing diagnostic failures, and missing Web Locks while the other four checks pass. The attention states pass axe and reflow assertions at 320 CSS pixels. The missing-locks case observes no wallet requests, foreign-origin requests, non-GET requests or WebSocket requests.

## Execution limitations and corrected attempts

The original execution workspace ran out of disk space and was restored from an earlier snapshot. The source and isolated branch were reconstructed from the same pinned main and donor; the restored workspace had sufficient space.

Dependency installation succeeded. Initial full lint/typecheck attempts ran before all library outputs existed and did not qualify. Two browser-test casts and three lock-fixture lint findings were corrected. The default-heap full lint exhausted its Node heap; the complete rerun with a 4 GiB heap passed.

The normal Playwright Chromium download was blocked. A temporary, separately installed `@sparticuz/chromium@158.0.0` supplied the working native Chromium binary. It was not added to the repository, manifests or lockfile. This is Chromium acceptance, not evidence for Playwright's preferred Chromium revision, Firefox, WebKit, Tor Browser, physical devices, public testnet providers or external wallets.

The builds emitted stylesheet-at-build-time, chunk-size and import warnings. Both production builds and their bundle scans completed successfully. No real funds or external transaction was used.

## Integration handoff

Implementation and local acceptance are complete for this bounded feature. Hosted checks on the current PR revision remain a separate merge gate; inspect them afresh and do not treat queued or skipped jobs as passes.

The inventory covered 176 open PRs before this PR was created. #766's `ControlTip` wrappers are separate from this change's `BrowserChecks` label/explanation maps. Preserve both workers' locale, security-key and ownership additions when composing them. The original #767 history is already retained here.

No integration lock was acquired, no PR was merged into main, and no site was deployed. Integration still requires current-head checks, refreshed overlap review and the repository's integration-lock protocol.


## Integration review — 2026-12-02 UTC (Claude Code lead `newghostpay-a5`)

Head `72048e7c` merged #767's final head `2166116b` with ancestry; the stalled-digest browser test is #818's
five-result adaptation. An independent AI-assisted read-only review (no tests run by the reviewer) of
`apps/web` against main `0934ea09` reported no blocker or should-fix finding: deadline/abort paths clear their
timers, a late digest or lock grant cannot relabel a settled result, pass requires the exact probe lock name and
exclusive mode, the probe name cannot collide with `ghostpay:durable-wallet-attempts:v1`, and all three
`app.checks.locks*` keys exist in en/es/ja/ar and in `securityKeys.ts`.

Fixed: the first stalled-digest e2e assertion now allows 15 s (5 s deadline plus a real IndexedDB round trip on
WebKit). Accepted nits, not release-blocking: two "late reply does not relabel" unit assertions re-read an already
returned array and the in-callback abort guard is unobservable; `src/test/locks.ts` calls callbacks without a
`Lock`, so a jsdom render of the real component would show Web Locks as failed (no current assertion depends on
it); a `SecurityError` rejection reports fail rather than unavailable, as specified; `privacy.html` does not list
the temporary lock, which persists nothing.
