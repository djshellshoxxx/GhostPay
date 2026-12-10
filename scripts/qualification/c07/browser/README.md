# C07 Playwright qualification

Run from the repository root with the lockfile dependencies, built workspace libraries, Node build tooling, and Playwright's Chromium, Firefox and WebKit browser binaries available. The repository's fixture builder and preview server use localhost port 4173. Run other fixture servers on a separate port or at another time.

```sh
node --test scripts/qualification/c07/browser/contract.test.mjs
GHOSTPAY_LOCAL_BUILD_PROFILE=lean node node_modules/playwright/cli.js test --config scripts/qualification/c07/browser/playwright.config.mts
```

Use `GHOSTPAY_LOCAL_BUILD_PROFILE=full` for the full Pages profile. Optional `GHOSTPAY_CHROMIUM`, `GHOSTPAY_FIREFOX` and `GHOSTPAY_WEBKIT` select a compatible executable for the correspondingly named engine. The browser proxy permits loopback only. The unchanged C07 spec provides the synthetic wallet and RPC.

The default reporter checks four exact test titles in each of six engine/viewport combinations. It rejects filtered runs, skips, expected failures, retries, missing cases and duplicate cases, and prints aggregate counts only. Preserve the configured reporter when collecting qualification. The 390 × 844 cases exercise a narrow viewport. They provide no physical-device or Tor Browser evidence.

The runner builds the fixture with Vite, scans the bundle and serves it with the repository's loopback Pages server. Type checking is a separate repository gate. The upstream spec's request observation uses URL-prefix matching. A pass here does not independently certify network privacy.
