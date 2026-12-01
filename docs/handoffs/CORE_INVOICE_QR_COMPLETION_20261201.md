# Shared-core invoice and QR composition — 2026-12-01

Status: **locally composed; fresh package and consumer qualification pending the coordinator's serialized test window**. No hosted CI, integration approval, release acceptance or deployment is claimed.

## Source and ownership

- Branch/worktree: `integration/core-completion-20261201`, `C:/Users/new/Desktop/newghostpay/wt-core-completion-20261201`.
- Main baseline: `0934ea094cb1db90293b74d2d1e9d9324e09a883`.
- Exact released invoice donor: `c5dab3d1216522a15fc79e6eb372f90cd5829e5c`; runtime `ae35e2f1d9b158fbe6d4c8134af3313e28fb3324`.
- Exact released QR donor: `856e768e5afb3484355c4d7ce25c89c0b281b2c9`; runtime `027d5858d31f27e98fef51e677f23a86850245fb`.
- Pre-handoff composition: `7b4283e274c82e6e90332daab9c3c4900adfa1d5`, tree `76c0159d1894ffaf3ad84718d99a8f8ddc7f95f5`. This handoff is an evidence-only addition after that source checkpoint.
- The owner explicitly transferred publication/integration-candidate ownership of both exact donors to this task. Original source refs remain unchanged. Preserve the already prepared invoice PR form; this task does not replace it or assert that a PR exists.
- Own this composition, the additive ACTIVE_WORK entry and this handoff only. CP-5 consent, qualification tooling, scanner, journal, other recovery work and the integration lease remain with their existing owners. All ten stopped products remain excluded and dormant.

## Composition and preservation

The dedicated worktree is registered on the intended branch. Its interrupted initial checkout finished cleanly; no hard reset was necessary. The ownership claim was committed before source composition at `58c8e421`. Invoice and QR histories were merged without rewriting donor refs (merge checkpoints `afe29a99` and `6f0328a3`); `7b4283e2` restores two blank registry separators removed by the conflict markers' shared context.

Fresh Git-object checks establish that main and both exact donors are ancestors, all four donor runtime/test blobs are identical, the full original main registry is a verbatim suffix, and both complete donor registry additions remain verbatim. Only the registry conflicted. The main-relative source delta is limited to the two runtime files, their two new regression files, both inherited handoffs, the additive registry entry and this handoff. No contract, workflow, dependency, activation, supported-chain, network-service or deployment change is included.

| File | Preserved Git blob |
| --- | --- |
| payment-uri/src/invoice-link.ts | `cf01aa6f2b3bc1c8a7a744e9e83b472e1e87ba8e` |
| payment-uri/src/invoice-link.fragment-case.test.ts | `c6003277fc1e5303c8882e16a85e096debcb3259` |
| qr-exchange/src/readers.ts | `e0129d0071cd9ccb1a304270953240b3dd02196b` |
| qr-exchange/src/readers.image-cancel.test.ts | `4ae7b9deeb0b19529ca55407e1236ae8c29996ce` |

The parser correction preserves literal invoice-fragment prefixes, and the image reader promptly rejects cancellation while awaiting native capability/detection operations. See the exact donor [invoice](INVOICE_FRAGMENT_CASE_20261201.md) and [QR](QR_IMAGE_CANCEL_20261201.md) handoffs for behavior and historical qualification; their reported results are not fresh qualification of this composition.

## Environment and integrity preflight

- Verified runtime: Node `v22.23.5` at `C:/Users/new/Desktop/newghostpay/wt-invoice-fragment-20261201/.integration-fixtures/node22-ci/node-v22.23.5-win-x64/node.exe`.
- Existing pinned dependencies are reused through an ignored worktree-local node_modules junction; this checkout's package-lock bytes match the existing installation's repository lock. Vitest 5.0.5, TypeScript 5.9.3 and ESLint 10.15.0 were read from that installation. No installation or dependency update occurred.
- Ignored apps/web/node_modules/@ghostpay overrides target this checkout's payment-uri and qr-exchange packages; build those local packages before the exported consumer tests. Vite also aliases qr-exchange directly to this checkout's source.
- The fresh checkout's three pinned jsQR files initially differed from main only by LF-to-CRLF conversion. This was detected before tests by comparing complete bytes to exact Git blobs, not by weakening provenance tests. Only this worktree's bytes were restored to those original blobs; an index-stat refresh produced no staged content delta. No Git configuration, attributes, vendor content or test assertion changed.

| Pinned file | SHA-256 after byte restoration |
| --- | --- |
| packages/qr-exchange/src/vendor/jsqr-1.4.0.mjs | `59aacb21b5dbb23ef246e504992dcf1b3ca4567d2b1523c9e51835bd32aeb368` |
| packages/qr-exchange/vendor/LICENSE | `c6596eb7be8581c18be736c846fb9173b69eccf6ef94c5135893ec56bd92ba08` |
| apps/web/public/licenses/jsqr-1.4.0.txt | `8b2f1c4a56d9d35cb7c47a0b590b79f69dce0c14cba6227ac6e8d238614520b0` |

## Review and qualification plan

The coordinator relayed independent worker `invoice_qr_review`'s approval of exact `c5dab3d1` / `856e768e`: no blocking findings, 1,536 in-memory invoice cases and 27 QR cases, no unhandled rejection, with a baseline control confirming delayed cancellation. This is an independent AI-assisted source/probe review, not execution of the final composed package suites or a formal human approval. The four reviewed source/test blobs are unchanged in the composition.

The coordinator requested a resource hold before any heavy tests because the host was under memory pressure. **No test, build, typecheck or lint child has been started for this composition at this checkpoint.** Commands are prepared in ignored `.integration-fixtures/core-invoice-qr-20261201/qualify.mjs`, one explicit step at a time, with one Vitest worker and unchanged assertions, test deadlines and coverage thresholds. Local preflight JSON is in the same ignored directory.

1. Run the complete payment-uri and qr-exchange suites with coverage on Node 22.23.5. Preserve each package's existing 95/90/95/95 statement/branch/function/line thresholds.
2. Run both packages' typecheck, typed lint and build scripts with the same Node runtime; no shared package artifacts are written because local builds target this checkout's dist directories.
3. Verify exported payment-uri resolution targets this checkout, then run qrClassify, requestFileInterop and all six CameraImporter test files against the combined source. This focused consumer pass intentionally has coverage disabled; it does not replace the full package coverage gates or claim full-web coverage.
4. Run the existing secret scan and Git whitespace checks, verify source preservation and exact heads again, record actual results, and commit the evidence update. Stop and investigate failures without weakening gates.

From the worktree root, set a task-specific PowerShell variable and select explicit serialized steps:

```powershell
$qualificationNode = 'C:/Users/new/Desktop/newghostpay/wt-invoice-fragment-20261201/.integration-fixtures/node22-ci/node-v22.23.5-win-x64/node.exe'
& $qualificationNode .integration-fixtures/core-invoice-qr-20261201/qualify.mjs payment-tests
& $qualificationNode .integration-fixtures/core-invoice-qr-20261201/qualify.mjs qr-tests
& $qualificationNode .integration-fixtures/core-invoice-qr-20261201/qualify.mjs payment-typecheck qr-typecheck payment-lint qr-lint payment-build qr-build
& $qualificationNode .integration-fixtures/core-invoice-qr-20261201/qualify.mjs web-consumers
```

The runner invokes the repository-pinned Vitest, TypeScript and ESLint CLIs with each package's existing arguments, writes actual command/exit/log records, and stops at a failing command. It never installs dependencies or changes source. Do not launch the heavy steps until the coordinator grants the serialized window.

## Remaining gates

Fresh local package/consumer verification, final evidence update and hosted exact-head checks remain pending. Browser results in donor handoffs remain historical donor evidence; this checkpoint does not newly qualify Chromium, Firefox/WebKit, a stalled OS-native detector, real camera/device behavior, external wallets, public RPCs or live Tor. Initial image allocation and other documented cooperative-cancellation boundaries are unchanged.

The coordinator retains all remote publication and shared-main decisions. No main, integration-lock, donor-ref or remote write, PR creation, release or deployment was performed by this worker.

## Authorized additional privacy donor — pre-merge checkpoint

The coordinator expanded this local composition to exact owner-released `cbdfc2aade0bc70fef04bf60d69dc04058d54ff8` on `integration/privacy-core-donors-20261201`. Preserve its ancestry and all 15 changed paths. Runtime changes are confined to the standalone ux-core network reducer: reconnect clears obsolete skew evidence, and failed retries cannot renew stale success. The package has no current app consumer; this is library correctness, not new Pages functionality. The app addition is a 14-case quick-hide donor test. Its pipeline/toolkit source-review documents remain preserved historical evidence; no pipeline or toolkit runtime is imported.

Independent reviewer approved exact cbdf versus `0934ea09` without blockers. The coordinator freshly reran complete ux-core coverage on Node 22.23.5: **140/140 passed, 11 files**, original thresholds retained; log `C:/Users/new/Desktop/newghostpay/consolidation-evidence-20261201/core-completion-ux-core-node22.log`. This is attributed coordinator evidence, not a run by this worker. Add quick-hide tests and adjacent privacy tests to the eventual focused web consumer selection. The host resource hold remains in force; no heavy child is running here.

The claim and handoff were extended before this merge. Only additive ACTIVE_WORK union is authorized; preserve source blobs and original refs. A separate privacyMode repair may be added only after its own green test, review, commit and explicit coordinator instruction.

## Expanded composition checkpoint

Exact post-merge source checkpoint: `5f40c4a56a16ebe2d87629c79696ea9c680503bf`; tree `e5ab3735f934c3102bc2e057852de2b6be910b5b`. Main and all three released heads are ancestors. Only ACTIVE_WORK conflicted; its complete main suffix and all three donor additions are verbatim. The ux-core runtime blob is exactly `2f96c8ba095617421fc7b2d6ae5b482073c87d2d`; the recovered quick-hide test blob is exactly `7425cbe3842903fba5ffb57f446c6d77f1165337`. Invoice/QR runtime and regression blobs remain those listed above. Git status was clean before this evidence-only update; all original refs remain unchanged.

The prepared web-consumers selection now includes `PrivacyControls.donor300`, `SensitiveContent`, `privacyMode` and `AppShell.masking` in addition to invoice/QR consumers. No heavy command has been executed by this worker, and the coordinator resource hold remains in force.

## Authorized final masking donor — pre-merge checkpoint

The source owner completed, cleaned and released exact `b661c47c0e253000579ec2538965375968d9cdca` for this composition. Its storage-getter denial repair preserves masking when access to `window.localStorage` throws. The coordinator relayed independent approval of runtime blob `bf460f9ac86853bdf08dc91f5e169e133440fa59` and new regression blob `d6aba652781f53ed626c7e7774befd9466876d24`. Source-owner verification: four expected failures before the fix, then 35/35 green cases across four files; no active source-owner child remains. These are attributed source results, not this composition's verification.

The claim was extended before this exact merge. Preserve the appended donor ownership entry plus the full original main block and all preceding donor claims. Source rewrites, remote/main/lease writes and a duplicate invoice PR remain out of scope. The final focused consumer selection will have 12 files: retain both invoice consumers, five behavior/lifecycle/multipart/visibility/general CameraImporter suites, four existing masking/quick-hide suites and the new storage-denial suite; the unrelated CameraImporter translation-only suite is outside this focused selection. Full package coverage gates remain unchanged.

Heavy tests remain held until the coordinator grants the resource window; the toolkit owner currently has its serialized window.
