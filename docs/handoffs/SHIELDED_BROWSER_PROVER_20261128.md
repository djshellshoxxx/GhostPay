# Shielded pool browser prover continuation

Date: 2026-11-28 Pacific. Owner requested continued work on a future privacy feature, with shielded payments the first privacy priority and reuse of suitable existing code.

## Source and scope

- Base main: `0934ea094cb1db90293b74d2d1e9d9324e09a883`.
- Branch: `feat/shielded-browser-prover-20261128`.
- Published implementation: `e33e607ac2bdf0a871e0b3905607dc71a9c3f69b`.
- Implementation Git tree: `439456c854c2fac318110053d353ef3c0f9953ef`, identical to the locally tested implementation tree. Publication used the repository connector after ordinary Git push lacked credentials; tree identity was checked before creating the branch.
- Owned paths: `packages/pool-prover/**`, the new isolated browser smoke and its fixtures under `apps/web/e2e`, this handoff and the additive `docs/ai/ACTIVE_WORK.md` claim.
- Current main and all 176 open PR titles/bodies were inspected for apparent ownership overlap. No pool-prover claim was found in the active-work registry. Main remained at the base SHA on the pre-publication recheck. This is not a claim that every unpublished worker or every historical branch was inspected.

The milestone is the browser host/transport layer of the existing native shielded-pool prover. It is outside the released application's routes and imports. No contract, hosted relayer, dependency version, circuit, chain-scope or release activation was changed. The ten stopped products remain outside this task.

## Implemented behavior

1. `proveInWorker` creates a dedicated ES module worker, accepts an AbortSignal and a bounded deadline, and attempts termination on every terminal path. It handles pre-abort and factory-startup races, messaging failures, crashes, malformed replies, timeouts and concurrent jobs. Terminal paths clear the timer and remove listeners/handlers.
2. Request routing is checked before worker startup. Public-signal expectations are copied before dispatch, so caller mutation cannot change the acceptance criteria while a job runs.
3. Shared result validation checks dimensions and decimal-string shapes, circuit-specific signal counts and any expected-signal values. It returns copied proof/signal arrays and excludes unknown fields. This is transport validation, not cryptographic proof verification.
4. The browser worker uses a fetch-only artifact loader. Relative paths resolve against the emitted worker URL; only its own HTTPS or loopback HTTP origin is permitted. It rejects other schemes, including same-origin blob URLs, and refuses credentials, fragments and redirects. Requests omit cookies/referrers and request no-store caching. Existing SHA-256 and ceremony-label checks still apply to the exact downloaded bytes.
5. The built worker has an explicit package export and a side-effect declaration. The README documents ES module worker bundling, artifact URL resolution, error codes, lifecycle ownership and qualification limits.

Witness inputs are caller-owned and are not erased by this API. Terminating a worker does not establish physical memory erasure. Artifact hosting still sees ordinary requests. The shared module retains its existing dynamic Node filesystem import; browser builds externalize it and use the browser loader at runtime.

## Reuse

The implementation continues GhostPay's already-pinned `snarkjs@0.7.6` Groth16 engine and existing artifact checks. It adapts the existing dedicated-worker lifecycle pattern from `apps/web/src/features/btc/scanWorkerClient.ts` without importing Bitcoin behavior. No new third-party source or dependency was added. Existing third-party notices and the pool's GPL distribution decision remain applicable and unresolved by this change.

## Executed verification

Environment: Node 24.22.3, npm 11.19.1. `npm ci --ignore-scripts --no-audit --no-fund` succeeded with 722 packages. No extra Python libraries were needed.

| Check | Actual outcome |
| --- | --- |
| Baseline pool-prover suite | 8/8 passed before implementation |
| `npm test -w @ghostpay/pool-prover` | 152/152 passed: 8 existing, 101 worker-client and 43 browser-loader cases |
| Existing coverage gates | Passed unchanged; 99.4% statements, 96.57% branches, 100% functions and lines |
| `npm run typecheck -w @ghostpay/pool-prover` | Passed |
| `npm run lint -w @ghostpay/pool-prover` | Passed |
| `npm run build -w @ghostpay/pool-prover` | Passed |
| `npm run build:libs` | Passed across the repository's library build |
| `npm run typecheck -w apps/web` | Passed |
| ESLint for the new browser spec and fixture entry | Passed |
| Isolated Vite production bundle of the real package/worker fixture | Passed; existing Node-filesystem externalization warning retained |
| `npm run ci:scan-secrets` after staging all new files | Passed |
| `git diff --check` | Passed |

Independent source review found an artifact-scheme check gap and an overbroad browser-test title. Both were corrected; the scheme fix has two additional no-fetch regressions. Re-review reported no remaining actionable findings in this change. This is an AI source review, not an external cryptographic audit.

## Browser execution and remaining gates

Three actual-browser cases were added: hash rejection with no credential/referrer headers; cancellation while artifact requests are pending and the page remains responsive; and sanitized failure after artifact hashes pass. They use the real default Worker and the built package with deliberately invalid synthetic bytes. They do not demonstrate a valid proof or a shielded payment.

Local Chromium execution stopped before page creation because `/usr/bin/chromium` points at a missing `/usr/lib/chromium/chromium` binary. The standard Playwright Chromium download was attempted and blocked with HTTP 403 by the environment's network policy. **No browser-runtime assertion passed locally.** This record was written before hosted PR CI; inspect the final PR head and its actual jobs for later evidence. The existing CI discovers the spec in both full and lean desktop runs; no workflow change was made.

Before activation, remaining work includes:

1. Execute the new browser transport checks on the final revision and fix any actual runtime failures.
2. Use approved, source-pinned test artifacts to generate valid commitment and withdrawal proofs in a real browser, independently verify them and measure runtime/memory on supported devices. The invalid-artifact smoke does not prove successful engine import or initialization.
3. Qualify cancellation during actual proving and the pinned engine's nested-worker/CSP requirements. The current smoke's CSP is not an approved production proving policy.
4. Complete shielded-note persistence/backup/recovery and the full payment journey, plus the outstanding artifact, ceremony and license decisions.

Keep this experimental package outside the released interface until those acceptance gates are met. No deployment, live-chain action or merge into main was performed as part of this implementation record.
