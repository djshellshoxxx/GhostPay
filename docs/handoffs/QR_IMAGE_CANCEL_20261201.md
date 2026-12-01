# Cancel uploaded QR image decoding — 2026-12-01

Status: implemented, locally tested, independently source-reviewed and pushed. Bounded Chromium qualification passed; hosted CI and integration remain open. This is not release acceptance or application-wide qualification.

## Source and ownership

- Baseline: `0934ea094cb1db90293b74d2d1e9d9324e09a883`; repair checkpoint: `027d5858d31f27e98fef51e677f23a86850245fb`.
- Branch/worktree: `fix/qr-image-cancel-20261201`, `wt-qr-image-cancel-20261201`. Reader blob qualified before/after the final run: `e0129d0071cd9ccb1a304270953240b3dd02196b`.
- Runtime change only in `packages/qr-exchange/src/readers.ts`; new regression file `readers.image-cancel.test.ts`, additive ownership entry and this evidence-only handoff. The refreshed 196-PR head/base census found no reader overlap or unique unintegrated donor repair. Recovery, invoice-link publication and other active owners remain separate.

## Behavior and limits

The decoder previously awaited native QR capability probing and image detection after allocating an image bitmap. Aborting during an unresolved native promise could keep the bitmap allocated and later start detection or expose a result.

The helper now stops awaiting these operations when aborted, observes late resolution/rejection, detaches abort listeners, refuses subsequent native construction/detection or software fallback, and reaches the single bitmap cleanup path. Reentrant cancellation at native startup, construction and bitmap cleanup is covered. Abort reasons are not forwarded; rejection uses the fixed `ABORTED` code. Ordinary native/software decoding, camera-reader behavior and existing MIME/size/header/pixel limits remain intact.

Browser-native work already underway cannot be forcibly canceled, and closing the function-owned bitmap does not prove immediate erasure of browser-internal copies. Header reads, initial `createImageBitmap`, lazy software-module import and synchronous JavaScript remain subject to their existing cooperative cancellation behavior. Absolute cross-render importer ownership and downstream callbacks are outside this patch's qualification. No crypto, network, dependency, route, deployment, contract or dormant-feature change.

## Evidence

Node 22.23.5, TypeScript 5.9.3, Vitest 5.0.5; existing pinned dependency installation reused through an ignored local junction.

| Check | Actual outcome |
| --- | --- |
| Focused regression before/after repair | 8 failed / 1 passed, then all 9 passed. |
| Final focused reader/camera run | 4 files, 53 passed. |
| Final full QR package run with coverage | 15 files, 286 passed, zero failed/skipped; reader blob unchanged throughout. |
| Coverage | Statements 97.06%, branches 94.45%, functions 100%, lines 98.79%; thresholds unchanged. |
| Full package typecheck, lint and build | Passed on the final frozen source. |
| Exported-API cancellation sweep | 256 controlled interleavings, eight concurrent operations per batch, passed. Includes both native phases, late resolve/reject, variable microtask delays, single close, no later decoding/fallback, detached abort listeners and fixed errors for custom abort reasons. |
| Secret and whitespace scans | Passed. |
| Separate source/QA review | No actionable findings; no tests executed by that reviewer. |
| Canonical security diff | `10177916-d55a-49f3-b189-77924c84d77d` completed and sealed with zero findings and no required deferred work, exact `0934ea09..027d5858`, all three changed files accounted for. Source-only AI-assisted review, not a third-party or native-engine audit. This later evidence-only handoff and the later ACTIVE_WORK qualification update are outside that range. |
| Full lean web build | Full web typecheck, Vite build and bundle scan passed; 385.62 seconds on this Windows host. |
| Chromium image round trip | 1/1 passed, zero retries, 37.9 seconds total: software decoding with BarcodeDetector disabled, generated invoice QR read from a real image, malformed image and unsupported QR payload refused, explicit navigation to review, no unexpected page requests. Existing journey copied only to change its helper import and local transport port. |
| Chromium Stop/resource check | 1/1 passed, zero retries, 23.9 seconds total: real ImageBitmap and component AbortSignal wiring, controlled pending capability probe, close observed before native probe settlement; late settlement caused no constructor/detection, invoice delivery or double close. |

From `packages/qr-exchange`, using Node 22:

```powershell
node ../../node_modules/vitest/vitest.mjs run src/readers.image-cancel.test.ts --coverage=false --maxWorkers=1
node ../../node_modules/vitest/vitest.mjs run --coverage --maxWorkers=2
```

From the repository root:

```powershell
npm run typecheck -w @ghostpay/qr-exchange
npm run lint -w @ghostpay/qr-exchange
npm run build -w @ghostpay/qr-exchange
node .integration-fixtures/qr-image-cancel-20261201/cancellation-sweep.mjs
& 'C:\Program Files\Git\bin\bash.exe' scripts/scan-secrets.sh
git diff --check
```

Disposable scripts/logs are in ignored `.integration-fixtures/qr-image-cancel-20261201/`. Native QR capability/detection operations in the cancellation tests are controlled synthetic promises; the UI check uses real ImageBitmap creation. No real camera, private image, public RPC, wallet or funds are used.

The browser uses Playwright 1.64.1 and Chromium 156.0.8078.4. The first attempt found port 4173 occupied and left it untouched. A separate-port attempt then exceeded the existing 180-second build/server-readiness deadline before browser launch; neither attempt is a pass. The full application build was completed separately, then a fixture-only Vite rebuild and bundle scan passed before preview-only runs on localhost:51879. Original browser test timeouts and assertions were retained.

After preparing that development fixture bundle, the two browser commands from the repository root were:

```powershell
# Node 22, lean profile, PLAYWRIGHT_NO_COPY_PROMPT=1, GHOSTPAY_CHROMIUM set to the installed full Chromium executable;
# GP_COMMIT is unset for the public synthetic signing key, as required by the existing build-mode policy.
node node_modules/@playwright/test/cli.js test --config .integration-fixtures/qr-image-cancel-20261201/playwright.image.config.ts
node node_modules/@playwright/test/cli.js test image-cancel-ui.spec.ts --config .integration-fixtures/qr-image-cancel-20261201/playwright.image.config.ts
```

The first invocation selected only the original port-adapted round-trip spec at execution time; the temporary cancellation spec was added afterward and selected explicitly by the second invocation. Both actual logs report one passed case with zero retries; no unselected browser suite is claimed. Preparation scripts, adapted specs, configuration and logs are retained in the same ignored directory.

The production manifest guard correctly rejected the published synthetic signing key when a full `GP_COMMIT` tagged that fixture as a release. The successful synthetic browser build follows the existing Playwright convention with `GP_COMMIT` unset; its build-info commit is truthfully `unknown`. Source identity is recorded independently above. No production guard was weakened, and nothing was deployed. The real-browser cancellation check uses a controlled capability-probe promise; it is not acceptance of a stalled OS-native detector or a real camera/device. Firefox/WebKit and the whole-web suite were not run for this patch.

Exact 19-file development fixture artifact fingerprint: `d06f9ddca90e9d6ab9d76b9eae9e242984f7190e71e7ad91ff2789fba3ff855a`. This hashes sorted relative file names, a NUL separator, each file's SHA-256 and a newline. The complete file inventory and build metadata are retained locally in `.integration-fixtures/qr-image-cancel-20261201/browser-artifact.json`. This identifies the tested local E2E artifact, not a Pages release artifact.

## Checkout and remaining gates

The initial full run had 281 passes and five existing provenance failures: this Windows checkout converted the pinned vendor module, Apache license and browser notice from LF to CRLF. Each was verified otherwise identical to its Git HEAD blob before restoring its exact checked-in bytes. Vendor SHA-256 `59aacb21b5dbb23ef246e504992dcf1b3ca4567d2b1523c9e51835bd32aeb368` and license SHA-256 `c6596eb7be8581c18be736c846fb9173b69eccf6ef94c5135893ec56bd92ba08` then matched their existing pins. The final 286-case run passed. No vendor content, assertions, repository attributes or global configuration were changed; the commit has no vendor diff.

Next: publish this evidence checkpoint and obtain exact-head hosted checks. The invoice-link PR form already awaits the user's Submit action; do not replace it with a second form or claim either PR exists prematurely. Main and the integration lease were freshly rechecked: main remains `0934ea09`, generation 79 remains held at `489f8d50b8382433381b981d00ad9b170197d7e2`. No merge without legitimate lease reconciliation; expiry alone is insufficient. Preserve all source refs and keep deferred products dormant.
