# `@ghostpay/ux-connect` Completion, Security Hardening & Qualification Handoff

- **Mission:** `GP-CORE-INDEPENDENT`
- **Branch:** `feat/ux-connect-wallet-security`
- **Base `origin/main`:** `27b2acd0ea2098636ec3c8c69916eb649faa5bf1`
- **Status:** `MILESTONE_1_BASELINE` (in progress)
- **Authoritative Specs:**
  - `docs/remote/usability/specs/smart-wallet-compat.md` (`SMART-1`..`SMART-5`, `T-1`..`T-3`)
  - `docs/remote/usability/specs/hw-signer.md` (`HWSIG-1`..`HWSIG-4`, `T-1`..`T-2`)
  - `docs/remote/usability/specs/wallet-connect.md` (`WALLE-1`..`WALLE-6`, `T-1`..`T-4`)
  - `docs/remote/usability/wiring/ux-connect.md`
- **Stop-Work & Architectural Compliance:**
  - Respects `docs/ai/STOP_WORK_20261125.md` (`F01/F02/F04/F08/F09/F11/F12/F13/F14/P07` excluded; `P13/P14/F18` untouched).
  - Non-custodial, client-side pure ESM TypeScript, zero runtime dependencies added, no hard-coded relay or project ID, no backend/relayer/DB/contract changes, static GitHub Pages & Tor/HTTPS compatible.
  - Remains cleanly decoupled from `apps/web` to preserve zero file overlap with active workers (`C01`–`C13`, `#906`, `#907`, `#925`).

## 1. Baseline Status (Verified on `27b2acd0e`)

- `npm run typecheck --workspace @ghostpay/ux-connect`: PASS
- `npm run lint --workspace @ghostpay/ux-connect`: PASS
- `npm run build --workspace @ghostpay/ux-connect`: PASS
- `npm test --workspace @ghostpay/ux-connect`: **8/8 files, 173/173 tests PASS**
  - V8 coverage: `99.63%` statements, `99.34%` branches, `100%` functions, `100%` lines (thresholds: `95/90/95/95`).
- Context7 MCP documentation queried for lockfile-pinned `vitest@5.0.5` (`/vitest-dev/vitest`) and `fast-check@4.10.2` (`/dubzzz/fast-check`).

## 2. Exact Missing Spec Functionality & Confirmed Baseline Defects

### Missing Spec Functionality
1. **WalletConnect v2 Opt-In EIP-1193 Provider Adapter (`wcprovider.ts`, `wallet-connect.md` `WALLE-1`..`WALLE-4`, `wiring/ux-connect.md:45`):**
   - Pure transport-injected `createWcProvider` exposing an EIP-1193 compatible surface (`request`, `on`, `removeListener`, `close`, `uri`, `redactedUri`, `activeChain`, `session`).
   - Enforces `relayGate(settings) === 'ok'` before any transport connect (`T-4`), strict 5-method allowlist returning `{ code: 4200 }` (`T-1`), session/origin/chain/account/signature validation (`T-2`/`T-3`), per-request timeout + `AbortSignal` cancellation, replay rejection, bounded concurrency, and fail-closed `close()` cleanup.
2. **Hardware Signer Boundary & Reviewed Signing Orchestrator (`signer.ts`, `hw-signer.md` `HWSIG-1`, `HWSIG-2`, `HWSIG-4`):**
   - `createGuardedSigner`: builds and validates `SigningDisplay` before invoking any underlying `Signer`, enforces explicit review + blind-signing confirmation when `display.blind === true`, enforces session timeouts & `AbortSignal` cancellation, discards late signatures, validates 65-byte low-s signatures & optional recovered address, classifies errors safely, and fails closed after `destroy()`.
   - `createInMemorySigner`: closure-held 32-byte key copy with zero key exposure (`HWSIG-2`), output signature validation catching accidental key return, and explicit zeroization on `destroy()`.
3. **Smart-Wallet Pending Proposal Resolution Lifecycle (`compat.ts`, `smart-wallet-compat.md` `SMART-2`, `SMART-3`):**
   - `createPendingWait`, `resolvePendingProposal`, `advancePendingWait`: enforces that off-chain `safeTxHash` / `userOpHash` proposals cannot reach `'confirmed'` or `'reverted'` until resolved to a single validated 32-byte `txHash` (preventing hash-substitution/equivocation and premature payment confirmation).
4. **Package Deviations Record (`packages/ux-connect/DEVIATIONS.md`):**
   - Required by all three specs; records verified vs unverified device/relay boundaries honestly.

### Confirmed Baseline Security & Correctness Defects (to Fix via Red-First TDD)
1. **`hwsigner.ts` — Prototype lookup & `BigInt` DoS / precision-loss chainId spoofing (`parseTypedData`):**
   - `!(primaryType in types)` allows inherited prototype keys (`toString`, `constructor`).
   - `r.chainId` not validated as positive safe integer.
   - `Number(BigInt(dc))` has no length cap (CPU DoS) and silently rounds integers above `Number.MAX_SAFE_INTEGER`.
   - Object-form `typedData` lacks depth/node-count/circular-reference and `__proto__` own-key guards.
   - `domain.verifyingContract` is not address-validated when present.
2. **`hwsigner.ts` — Clear-signing line injection, BiDi spoofing & hex Permit bypass (`describeTx`, `describeTypedData`):**
   - Unsanitized `\n`, `\r`, control chars, and Unicode BiDi overrides (`\u202E`, `\p{Cf}`) in `domain.name`, `primaryType`, message keys/values, `nativeSymbol`, `tokenSymbol` allow spoofing hardware review lines in `display.text`.
   - Hex `Permit.value` (e.g. `0xffff...` or `0x8000...`) and DAI-style `allowed: true` bypass `unlimited-approval` detection.
   - Invalid `opts.tokenDecimals` throws `RangeError` instead of returning `Result.err`.
   - Runtime non-object `TxSignRequest` / `TypedDataSignRequest` throws instead of returning `Result.err`.
3. **`hwsigner.ts` — Clock `NaN`/rollback expiry bypass & `expectedAddress` omission bypass (`advance`, `createSignSession`, `classifyHwError`):**
   - Non-finite or rolled-back `nowMs` in `advance` makes `nowMs >= deadlineMs` false, bypassing expiry.
   - Providing `expectedAddress` while omitting `ev.from` skips account verification; non-string `ev.from` throws `TypeError`.
   - Unbounded `raw.message` in `classifyHwError` allows large-string allocation/split DoS.
4. **`wcsession.ts` — `parseChainId` null cast, clock `NaN` bypasses, JSON-RPC response framing, tx bounds, URI redaction, `relayGate` URL validation:**
   - `validateParams` / `checkResult` cast `parseChainId(chain) as number`, crashing or matching `null` on invalid chains.
   - `settleSession` skips validation of `nowSec`, `requested`, duplicate chains/methods/accounts, and array bounds.
   - `validateParams` (`eth_signTypedData_v4`) lacks `Object.hasOwn(types, primaryType)`, depth/proto guards, and safe `chainId` parsing; (`eth_sendTransaction`) lacks `MAX_DATA_BYTES`, `maxPriorityFeePerGas <= maxFeePerGas`, zero-gas refusal, `nonce` safe-int bound, and conflicting `gas`/`gasLimit` refusal.
   - `buildRequest` lacks `ttlMs` upper bound and pending table capacity cap (`MAX_PENDING_REQUESTS`).
   - `acceptResponse` fails to validate `nowMs` (`NaN` bypasses expiry), checks prototype chain via `'error' in r`, allows responses with both or neither `error`/`result`, and leaves raw control/BiDi chars in `error.message`.
   - `sweepExpired` fails open on `NaN` `nowMs`.
   - `parsePairingUri` allows `#fragment` smuggling in `methods`; `redactPairingUri` is case-sensitive and misses percent-encoded `symKey`.
   - `relayGate` regex accepts invalid hostnames (`wss://...`, `wss://-bad`), invalid ports (`:0`, `:99999`), path traversal (`..`), and unbounded URLs.
5. **`compat.ts` — Bytecode DoS, EIP-7702 zero-address delegation, matrix spoofing & `evaluateWait` `NaN` hang:**
   - `classifyAccount` has no bytecode length bound and classifies `0xef0100` + 20 zero bytes as `'delegated-eoa'`.
   - `validateMatrix` has no profile-count cap and allows control/BiDi characters in wallet names.
   - `evaluateWait` hangs on `NaN` / negative / non-finite `elapsedMs`.
   - `assessAccount` throws if `rdns` is non-string at runtime.
6. **`hex.ts` — Runtime `formatUnits` guard & shared sanitization/uint256 helpers.**

## 3. Ownership Boundaries & Definition of Done

- **Owned:** `packages/ux-connect/**`, `docs/handoffs/UX_CONNECT_COMPLETION_20261209.md`, `docs/handoffs/ux-connect-evidence/summary.json`, additive claim in `docs/ai/ACTIVE_WORK.md`.
- **Definition of Done:**
  1. Red-first TDD tests for all confirmed defects and all missing spec functionality.
  2. All 173 existing tests pass unchanged + full new unit/integration/negative/boundary/state-transition/cancellation/concurrency suites pass with >= 95/90/95/95 V8 coverage.
  3. Dedicated stress suite (`>= 25,000` operations) with recorded metrics.
  4. Dedicated seeded `fast-check` fuzz suite (`>= 50,000` generated cases) with reproducible seeds.
  5. Independent security audit (separate read-only reviewer subagent) with all Critical/High/Medium findings fixed and verified.
  6. Independent correctness/bug audit (separate read-only reviewer subagent) against all three specs with all findings fixed and verified.
  7. Native browser QA executing compiled ESM bundle in real Chromium, Firefox, and WebKit (desktop + mobile viewport, offline/degraded mode, strict CSP, zero network egress), with honest boundary notes for Tor Browser / physical hardware devices / live relays.
  8. Clean `typecheck`, `lint`, `build`, `ci:scan-secrets`, `package-map`, and green hosted GitHub Actions CI on exact merge candidate.
  9. Re-verified ownership & zero regressions, merged into `main`, post-merge CI verified, and branch/worktree cleanup.
