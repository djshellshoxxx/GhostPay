# C10 native browser qualification

Recorded 2026-12-08 Pacific. **Partial qualification: Firefox passed; WebKit retains an existing CSP gate failure; Chromium remains unverified.** No failed gate was removed, weakened or counted as a pass.

## Final results and source attribution

The worktree contains current main `ed1f19d13cb45c31cc42dff7f79a1c326bfa1cb3`. The final production source is `97e9bf6b9ffcb04b9d33307aa46729ba840dec2e`, with signed receipt source blob `7e3a2d345662c9a7bb97654252e0f72cca1cc1b5`.

| Selection | Production source | Firefox | WebKit | Duration |
| --- | --- | --- | --- | --- |
| Full: six cases per engine | `a8189721170458d380d23c9b78b9904d1d574c90` | 6 passed | 5 passed, 1 failed | 92.074 seconds |
| Lean: six cases per engine | `97e9bf6b9ffcb04b9d33307aa46729ba840dec2e` | 6 passed | 5 passed, 1 failed | 92.778 seconds |
| Full: four C10-specific cases per engine after the final schema diagnostic repair | `97e9bf6b9ffcb04b9d33307aa46729ba840dec2e` | 4 passed | 4 passed | 66.507 seconds |

The two complete selections cover **24 distinct engine/profile cases: 22 passed, 2 failed, 0 skipped, 0 flaky**. The final-source full follow-up repeats eight cases; it does not expand distinct coverage or clear the broader CSP gate. This final campaign executed 32 cases total: 30 passed and 2 failed. Earlier smoke, five-case and supplemental runs are historical and excluded from these totals.

The full six-case selection preceded the final reflection-error diagnostic repair. Its signed receipt blob was `20c6f560fa3a3847867eed43555727b39976009e`. The repair changes handling of hostile in-memory reflection failures, without changing ordinary JSON or signature vectors. All four C10-specific full-profile workflows were rerun after that repair. The broader full CSP assertion was not rerun; its failure remains open. The lean complete selection uses the final production source.

The new spec and runner were uncommitted during execution; their exact Git blobs identify the tested files: `receipt-c10.spec.ts` is `7479765085ec13f01d807ef2f49f20bd09a6f853`; `playwright.c10.config.ts` is `bec1a33ec81a016d295b4c3c7632e3b8c7661f4a`. No result is falsely attributed to an earlier commit containing those new files.

Per-case statuses, durations, failure text, lifecycle observations and raw reporter hashes are preserved in [full results](browser-final-full.json), [lean results](browser-final-lean.json) and [final-source full follow-up](browser-final-full-followup.json). [Machine-readable summary](browser-results.json) retains historical evidence separately.

## Behavior verified

The existing `flows.spec.ts` journey is reused unchanged. It creates a signed invoice, finds and verifies a synthetic transfer through the real built Web Worker, requires signing consent, generates and downloads a seller receipt, imports the downloaded file into Pay, rejects altered JSON, and displays the limited attestation guarantee. The existing `receipt-lean.spec.ts` still verifies the manual-digest distinction between full and lean builds.

The four added native cases verify:

- Actual application generation, cryptographic signing, native download, downloaded-file import and binding to the invoice-signing key. An invoice link with an arbitrary remote host is parsed locally without fetching that host.
- Rejection of correctly signed receipts for another invoice, chain, asset, amount or signer. A public key contained in the receipt does not establish trust. An explicit trusted-key import retains the statement that the receipt is not independent payment proof.
- Repeated local import with unavailable RPC, without an RPC request or payment send. Unexpected invoice URL properties are rejected without fetching their contents. Native Space and Enter activation works, and the receipt region fits a 390 × 844 viewport in both actual engines.
- A delayed synthetic file read cannot display acceptance or a stale error after the invoice or explicitly trusted key changes. Only the synthetic `File.text` completion is delayed; production signature verification and UI code remain in use.

The generation case checks the receipt recipient and transaction hash against the staged verified transfer. The Pay import negative cases do not supply independent expected recipient or transaction-hash facts. These tests therefore do not claim that receipt import alone confirms those on-chain facts. Strict binding requires trusted expected facts when these optional checks are used.

The separate narrow signing journey was added because WebKit's broader existing journey stops at its CSP assertion before invoice-bound export/import. It preserves CSP observations explicitly and does not claim the broader gate passed. All transactions, keys and invoices are synthetic fixtures. This is neither deployed-chain testing nor a real-device or native assistive-technology qualification.

## Builds, quality and environments

Full and lean application builds passed on final production source, including TypeScript checking and the postbuild bundle scan. The final full scan covered 21 files; lean covered 19. New spec and runner passed scoped typed ESLint. The runner uses the CLI's one-file `allowDefaultProject` option; no shared TypeScript or lint configuration changed. A standalone web typecheck also passed before the final reflection-only repair. Commands and bounded evidence are in [browser-quality.txt](browser-quality.txt).

Both profiles collect 24 cases across four projects: Chromium, Firefox, WebKit and mobile Chromium. Collection is not execution. The two Chromium projects represent **24 unexecuted cases across both profiles**, recorded as unverified rather than successful tests or Playwright skips.

Playwright is pinned to 1.64.1. Native Firefox 157.0, revision 1555, and native WebKit 27.2, revision 2370, were executed. The ordinary installer obtained them through supported official endpoints. WebKit required user-local libraries from official Debian packages; their digests and setup are recorded in [native-runtime.md](native-runtime.md). Normal host validation remained enabled. No system library, manifest, lockfile, browser version or shared configuration changed.

Pinned Chromium revision 1248 repeatedly returned HTTP 403 at the official CDN. The system Chromium launcher has no usable binary. No alternate version or mirror was substituted. Chromium and mobile Chromium remain unverified.

## Failed and incomplete gates

WebKit fails the unchanged zero-CSP-events assertion at `flows.spec.ts:815` in both profiles: seven `style-src-attr|inline` events in full and six in lean. Firefox passes the same assertion. The narrow full/lean receipt journeys preserve the same WebKit issuer events and zero importer events.

A minimal local page, without React, GhostPay or axe, reproduces one event when creating a native `select`, before append. Firefox records none. This supports an engine/native-control cause, but does not establish whether an internal style is blocked or only reported. See [the minimal reproduction](browser-csp-reproduction.md) and [observed values](browser-csp-reproduction.json). An authorized owner must reproduce it in the required CI environment and approve a resolution. No CSP relaxation or event allowlist was applied.

[Accessibility evidence](browser-accessibility.json) contains 26 observed states: 18 in Firefox and 8 in WebKit. No automated axe violations were reported. Every state leaves `label-content-name-mismatch` incomplete. WebKit's broader journey stops before later receipt states receive axe checks; no later-state accessibility pass is claimed. Native assistive-technology review remains unverified.

Combined partial, late and expired settlement behavior, durable archive recovery, and account/session isolation still require qualification with their owning dependency PRs. These bounded browser tests do not qualify those unmerged changes. The completed independent source review is recorded separately in `final-review.md`; composed-feature review, exact-head CI and integration authority remain coordinator gates.

## Reproduction commands

```sh
# Installed, verified user-local WebKit dependencies for this environment.
export LD_LIBRARY_PATH=/workspace/scratch/0d3243ee1417/c10-native-runtime/sysroot/usr/lib/x86_64-linux-gnu

# Each command builds and serves the actual selected application profile.
GHOSTPAY_LOCAL_BUILD_PROFILE=full npm exec -w apps/web -- playwright test --config playwright.c10.config.ts --project=c10-firefox --project=c10-webkit
GHOSTPAY_LOCAL_BUILD_PROFILE=lean npm exec -w apps/web -- playwright test --config playwright.c10.config.ts --project=c10-firefox --project=c10-webkit

# Bounded full follow-up used after the reflection-diagnostic repair.
GHOSTPAY_LOCAL_BUILD_PROFILE=full npm exec -w apps/web -- playwright test --config playwright.c10.config.ts --project=c10-firefox --project=c10-webkit --grep 'C10:'
```

Actual recorded runs added `--reporter=json` and separate `--output` directories. The compact per-case artifacts preserve substantive results; SHA-256 hashes identify the complete raw reports retained outside Git. These compact artifacts omit screenshots, traces and real payment information.
