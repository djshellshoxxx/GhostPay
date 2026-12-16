TASK: fix worker A. R1 remediation for wp-A (W6-04, W6-09, W6-13, W6-07, W6S-10, RG-REC-05) and the Extra items REMEDIATION.md gives to A (W1c INFO abandon, W6-08 QUOTE_CHANGED code, W3 contract gaps, W5 CSP probe).

SCOPE: worktree /home/user/wt/fix-a, branch nodata/quirky-franklin-vz6apa-fix-a. Edits only in packages/settlement-provider/**. settlement-railgun was read-only: rebuilt and tested, not edited. Nothing outside the owned path changed (checked with `git diff 0bec6764 -- . ':!packages/settlement-provider'`, empty). No new deps, package-lock.json not touched, nothing pushed.

RESULT: all wp-A ids and A's Extra items addressed. Every API change is additive. Legacy `evaluateActivation`/`assertActivated` keep their signatures and stay unbound, so the railgun tests still pass. One local commit, **83af3d8a** "fix(settlement-provider): R1 remediation of W6 lifecycle, journal and activation findings" (15 files, +1570/-88), on top of 0bec6764.

EVIDENCE:
- TDD red phase: src/remediation-r1.test.ts run against the base sources (stashed, then restored) gave 38 failed / 1 passed of 39. The pass is the non-regression guard "W6-04: an intent abandoned before submission stays final". Log: /tmp/claude-0/s/075276588083/scratchpad/fixa-red.log
- settlement-provider:
  - `npm run build`: exit 0, 1.3s.
  - `typecheck`: exit 0, 2.2s.
  - `lint`: exit 0, 0 problems after one test-file fix.
  - `npm test` (coverage): 14 files, 156/156 passed (baseline 117 + 39 new). Duration 1.38s.
  - Coverage: All files 99.07 stmts / 98.33 branch / 98.46 funcs / 99.87 lines. Thresholds are 95/90/95/95; baseline was 99.05/98.38/98.47/99.83. Lowest file is journal.ts at 96.63/95.79/92.59/100 (its functions figure is below 95, but the gate is the all-files total).
  - R1 file alone: 39/39. Log: /tmp/claude-0/s/075276588083/scratchpad/fixa-sp-test.log
- settlement-railgun, after rebuilding settlement-provider dist:
  - `build`: exit 0, 7.4s.
  - `typecheck`: exit 0, 2.9s.
  - `lint`: exit 0, 4.7s.
  - `npm test` (coverage): 13 files, 199/199 passed, Duration 50.20s (50.7s real). Coverage 98.84/96.53/99.42/99.92, identical to baseline. Log: /tmp/claude-0/s/075276588083/scratchpad/fixa-rg-after.log
- Repo checks, run from /home/user/wt/fix-a after the commit:
  - `node scripts/agent/package-map.mjs --check`: "PACKAGE_MAP.md is current", exit 0.
  - `bash scripts/scan-secrets.sh`: OK, exit 0.
  - `bash scripts/check-tx-origin.sh`: OK (40 Solidity files), exit 0.
- No skips anywhere.

| ID | STATUS | TEST (src/remediation-r1.test.ts unless noted) | NOTE |
|---|---|---|---|
| W6-04 | FIXED + ACCEPTED-RESIDUAL | "W6-04: …" ×5; the R1 lifecycle property; lifecycle.test.ts state-table test | `submitted→abandoned` needs `{reconciled:true, abandonEvidence}`. An intent abandoned after submission keeps everSubmitted, is classified `watch-late-inclusion`, is never released, and can still go `→included→confirmed` or `→failed`. Residual: a signed tx held by a wallet or broadcaster has no deadline, so a retry after abandoning can double-pay a deposit. Disclosed in README and DEVIATIONS R1-W6-04. The old lifecycle.test.ts assertions (terminal exits empty, `canTransition('submitted','abandoned')===false`) pinned the bug; they changed because the behaviour change is the fix. The existing fuzz test is unchanged and passes. |
| W1c INFO (deposit stuck in submitted) | FIXED (contract side) | same as W6-04 | Deposit evidence needs `nullifiersUnspent: null`. B must build the evidence and the UI acknowledgement. |
| W6-13 | FIXED | "W6-13: …" ×3; property test | `lifecycleInvariantViolation`. `transition`, `assertRetryAllowed`, `classifyRecord` and the journal reader `checked()` (get/open/advance) fail closed: RECONCILIATION_REQUIRED, or INVALID_INPUT from the journal. |
| W6-09 | FIXED (opt-in) + ACCEPTED-RESIDUAL | "W6-09: …" ×7, including an HMAC known-answer test vs node:crypto, the race and the post-insert check | `intentContentKey` (HMAC-SHA-256 via WebCrypto) and `acquire(…, {contentKey, exclusive})`. Checks run before and after the insert; a loser self-abandons. Residual: only as atomic as the journal port; a Web Lock is stricter. The option is opt-in, so B must pass it. |
| W6-07 | FIXED (new bound API) | "W6-07: …" ×2 | `issuedAt` rule (not in the future, at most 90 days to expiresAt), also applied by the legacy path when present. `evaluateBoundActivation` binds `providerVersion` and `deploymentDigest`; off 31337 the status must be `owner-approved`. |
| W6S-10 | FIXED (bound API) + ACCEPTED-RESIDUAL | "W6S-10: …" ×3 (Ed25519 example verifier from node:crypto in the test only) | Off 31337 an injected `ApprovalVerifier` over `encodeApprovalRecord` bytes is required; a throw or anything but `true` refuses. The record is read once (snapshot), so getters cannot pass one check and fail another. Residual: legacy `evaluateActivation` stays unauthenticated until B/F switch. |
| RG-REC-05 | FIXED | "RG-REC-05: …" ×4; property test | `reconciliationPath`, `transitionTo`, `SettlementGuard.advanceTo`. Every restore outcome is applied on a real InMemoryIntentJournal. Impossible targets write nothing. A race lost mid-path leaves a legal intermediate state plus JOURNAL_CONFLICT. |
| W6-08 (code for B) | FIXED (contract side) | "W6-08: …" ×2 | `QUOTE_CHANGED`, `assertQuoteUnchanged`, `encodeFeeDisclosure`, `feeDisclosureDigest`. B must call it before the journal write. |
| W3-D3 per-op recipients | FIXED | "W3-D3: …" | `ConformanceFixtures.recipients?`; SYNTHETIC_FIXTURES unchanged. |
| W3-D2 guarantees chainId | FIXED | "W3-D2: …" | `guarantees(op, mode, chainId?)`; conformance passes `fx.chainId`; the mock checks it. |
| W3-D7 'unavailable' code | FIXED | "W3-D7: …"; errors.test.ts README table | `DEPENDENCY_UNAVAILABLE` (and `QUOTE_CHANGED`, `RECIPIENT_INVALID`) appended to the closed enum. |
| W3-D10 zero-address code | FIXED | "W3-D10: …" | `canonicalRecipientAddress` → RECIPIENT_INVALID. `canonicalAddress` keeps ASSET_INVALID for assets; its message text changed slightly, and no consumer matches on it. |
| W5 CSP false positive | FIXED (async API) + ACCEPTED-RESIDUAL | "W5: …" ×6 | `detectRuntimeAsync` instantiates WASM, with an optional blob-worker probe, timeouts and cleanup. New `strict-csp-like` profile. Sync `detectRuntime` is unchanged; its false positive is pinned by a test and documented as a hint. |
| W5 proving hang (B's) | N/A for A | — | The code B needs, `DEPENDENCY_UNAVAILABLE`, exists. |

FINDINGS (new, for B/C/F):
1. `AbandonEvidence.chainId`/`operation` are not bound to the intent: LifecycleRecord has no chain. The adapter must fill them from the intent itself.
2. The content key hashes `recipient` text verbatim. B must canonicalize the recipient (lowercase 0x via `canonicalRecipientAddress`) before `createIntent`, or the same payment written in a different case will not collide.
3. railgun recovery/inventory.ts NOT_SENT requires `everSubmitted:false` for `abandoned`. C must handle `abandoned+everSubmitted` as watched, not as "not sent".
4. railgun ui-model-status uses `classifyInterruption(state)`. For a watched abandoned record that returns 'none', so F should use `classifyRecord(record)`.
5. railgun provider.ts:414 still uses the legacy unbound `assertActivated`. B must switch.
6. `DEPLOYMENT_NOT_APPROVED` in railgun errors is dead code (B's).

UNVERIFIED:
- Real browser CSP behaviour (wasm-unsafe-eval, worker-src blob:) and Tor Browser per-level behaviour. Only simulated profiles plus real Node WASM instantiation were tested. [UNVERIFIED]
- IndexedDB port linearizability for the race guard. [UNVERIFIED]

BLOCKERS: none.

OWNER DECISIONS NEEDED (recorded in DEVIATIONS.md):
- R1-W6S-10: approval signature scheme and pinned key. The verifier is injected; nothing is implemented here.
- R1-W6-07: contents of the deployment digest (adapter-defined; `digestFields` is available). `testnet-candidate` is refused off 31337 in bound mode.
- R1-floor: `MIN_PUBLIC_TESTNET_CONFIRMATIONS = 12` as the abandon-evidence floor off 31337.
- R1-W6-04: accept the residual double-pay risk after abandoning a deposit, with a UI acknowledgement.
- When to remove or deprecate the legacy unbound `evaluateActivation`.

FILES CHANGED (all under packages/settlement-provider/, commit 83af3d8a):
- src/lifecycle.ts, src/journal.ts, src/activation.ts, src/fees.ts, src/runtime.ts, src/network.ts, src/errors.ts, src/provider.ts, src/mock.ts, src/conformance.ts
- src/remediation-r1.test.ts (new, 39 tests)
- src/lifecycle.test.ts (state-table expectation)
- src/portability.test.ts (export list extended)
- README.md, DEVIATIONS.md (R1 table)

API FOR B/C (import from '@ghostpay/settlement-provider'; all additive)

errors.ts
- `SETTLEMENT_ERROR_CODES` adds, appended in this order: `'QUOTE_CHANGED' | 'DEPENDENCY_UNAVAILABLE' | 'RECIPIENT_INVALID'`.
  - QUOTE_CHANGED: re-quote differs from the reviewed one.
  - DEPENDENCY_UNAVAILABLE: for adapters, when an RPC, wallet engine, broadcaster, POI node or prover is unreachable or timed out (use it for the proving watchdog).
  - RECIPIENT_INVALID: bad recipient address.

lifecycle.ts
- `TRANSITIONS`: `submitted: ['included','failed','abandoned']`, `abandoned: ['included','failed']`. Other rows are unchanged. TERMINAL_STATES is unchanged and still includes 'abandoned'.
- `export const PRE_SUBMISSION_STATES: readonly SettlementState[]` (draft, quoted, authorized, proving, proved)
- `export const ON_CHAIN_PENDING_STATES: readonly SettlementState[]` (submitted, included)
- `export const MIN_PUBLIC_TESTNET_CONFIRMATIONS = 12`
- `export interface DigestPort { digest(algorithm: 'SHA-256', data: Uint8Array): Promise<ArrayBuffer> }`
- `export async function sha256Digest(bytes: Uint8Array, subtle?: DigestPort | null): Promise<string>`
  - Returns 'sha256:'+64hex. Throws RUNTIME_UNSUPPORTED.
- `export async function digestFields(tag: string, fields: readonly string[], subtle?: DigestPort | null): Promise<string>`
  - SHA-256 of UTF-8 JSON `[tag, ...fields]`; tag `^[a-z0-9][a-z0-9.-]{0,63}/v[1-9][0-9]{0,3}$`.
  - At most 1024 dense string fields of at most 4096 chars each.
  - Throws INVALID_INPUT or RUNTIME_UNSUPPORTED.
  - Use it for `ActivationBinding.deploymentDigest`, e.g. tag 'ghostpay.railgun-deployment/v1'.
- `export function encodeIntentContent(raw: SettlementIntent): Uint8Array`
  - JSON `["ghostpay.settlement-content/v1", providerId, operation, submission, chainId, asset, amount, recipient]`; no id and no times.
- `export interface HmacPort { importKey(format: 'raw', keyData: Uint8Array, algorithm: { readonly name: 'HMAC'; readonly hash: 'SHA-256' }, extractable: false, usages: ['sign']): Promise<unknown>; sign(algorithm: 'HMAC', key: unknown, data: Uint8Array): Promise<ArrayBuffer> }`
- `export async function intentContentKey(intent: SettlementIntent, secret: Uint8Array, subtle?: HmacPort | null): Promise<string>`
  - Returns 'hmac-sha256:'+64hex.
  - secret is 16..256 bytes, wallet-private (e.g. derived from the vault key), never stored.
  - Throws INVALID_INPUT or RUNTIME_UNSUPPORTED.
- `export function lifecycleInvariantViolation(r: { readonly state: unknown; readonly everSubmitted: unknown; readonly released?: unknown }): string | null`
  - Returns null if consistent. Rules:
    - The state must be known.
    - everSubmitted must be a boolean, true exactly for submitted, included and confirmed (and allowed on abandoned or failed).
    - released must be a boolean, only on a terminal state, and never on abandoned with everSubmitted.
- `export interface AbandonEvidence`:
  - `chainId: number`
  - `operation: Operation`
  - `submittedAtBlock: number`
  - `checkedAtBlock: number`
  - `minConfirmations: number`
  - `receiptFound: false`
  - `nullifiersUnspent: true | null`
  - `userAcknowledged: true`
- `export function validateAbandonEvidence(raw: unknown): AbandonEvidence` (returns a frozen copy). Throws:
  - RECONCILIATION_REQUIRED: missing evidence; off 31337 with minConfirmations < 12; checkedAtBlock - submittedAtBlock < minConfirmations; receiptFound !== false; nullifiersUnspent not null for a deposit or not true for a spend.
  - CONSENT_REQUIRED: userAcknowledged !== true.
  - INVALID_INPUT: bad operation, blocks, or minConfirmations outside 1..10000.
  - MAINNET_REFUSED / CHAIN_NOT_ALLOWED: chain not allowed.
- `export interface TransitionOptions { readonly reconciled?: boolean; readonly abandonEvidence?: AbandonEvidence }`
- `transition(r: LifecycleRecord, to: SettlementState, opts?: TransitionOptions): LifecycleRecord` (signature widened). Checks:
  - Not in TRANSITIONS → ILLEGAL_TRANSITION.
  - Inconsistent record → RECONCILIATION_REQUIRED.
  - Leaving abandoned without everSubmitted → ILLEGAL_TRANSITION.
  - Leaving submitted, included or a watched abandoned without `reconciled:true` → RECONCILIATION_REQUIRED.
  - submitted→abandoned also runs validateAbandonEvidence.
- `export function reconciliationPath(from: Pick<LifecycleRecord, 'state' | 'everSubmitted'>, to: SettlementState): readonly SettlementState[] | null`
  - Returns `[]` if already there, `[to]` for a direct edge, `['included','confirmed']` for confirmed from submitted or a watched abandoned.
  - Returns null when there is no legal path or the record is inconsistent.
- `export function transitionTo(r: LifecycleRecord, to: SettlementState, opts?: TransitionOptions): LifecycleRecord`
  - Pure; applies the path. Throws ILLEGAL_TRANSITION if there is no path.
- `InterruptionClass.action` adds `'watch-late-inclusion'`.
- `export function classifyRecord(r: Pick<LifecycleRecord, 'state' | 'everSubmitted'>): InterruptionClass`
  - Inconsistent record → reconcile-chain (mustReconcileBeforeRetry true).
  - abandoned+everSubmitted → watch-late-inclusion (false).
  - Otherwise → classifyInterruption(state).
- `assertRetryAllowed(r)` now also throws RECONCILIATION_REQUIRED for an inconsistent record.

journal.ts
- `JournalRecord` adds `readonly contentKey?: string` (`^[a-z0-9-]{1,32}:[0-9a-f]{32,128}$`).
- `export interface AcquireOptions { readonly contentKey?: string; readonly exclusive?: boolean }`
- `SettlementGuard.acquire(intentDigest: string, payload: Uint8Array, opts?: AcquireOptions): Promise<JournalRecord>`
  - Without opts it behaves as before.
  - With contentKey: DUPLICATE_AUTHORIZATION while another unreleased record with the same key is pre-submission, submitted/included, or confirmed.
  - With exclusive: DUPLICATE_AUTHORIZATION while any other record is pre-submission; RECONCILIATION_REQUIRED while any may be on chain.
  - Pre- and post-insert check; a loser moves its own record to abandoned (version 2) and throws.
  - Port failure → JOURNAL_UNAVAILABLE.
- `SettlementGuard.advance(intentDigest: string, expectedVersion: number, to: SettlementState, payload: Uint8Array, opts?: TransitionOptions): Promise<JournalRecord>` (opts type widened).
- `SettlementGuard.advanceTo(intentDigest: string, expectedVersion: number, to: SettlementState, payload: Uint8Array, opts?: TransitionOptions): Promise<JournalRecord>`
  - Walks reconciliationPath with one CAS per step; already there → no write.
  - Throws ILLEGAL_TRANSITION if there is no path, plus advance codes (a mid-path race leaves the last legal state and throws JOURNAL_CONFLICT).
  - Use it for the restore `recommendedState`.
- `release()` now throws RECONCILIATION_REQUIRED for abandoned+everSubmitted (never released).
- `open()` uses classifyRecord and throws INVALID_INPUT on an inconsistent stored record.

activation.ts
- `OwnerApprovalRecord` adds optional fields:
  - `issuedAt?: number`
  - `deploymentDigest?: string` ('sha256:'+64hex)
  - `providerVersion?: string` (x.y.z)
  - `signature?: string` (`^[A-Za-z0-9+/=:._-]{1,4096}$`)
  - When issuedAt is present, the legacy path also enforces "not in the future" and "at most 90 days to expiresAt".
- `ActivationDecision` adds `authenticated?: boolean`.
- `export function encodeApprovalRecord(approval: OwnerApprovalRecord): Uint8Array`
  - UTF-8 JSON `["ghostpay.owner-approval/v1", approvalId, scope, chainIds.join(','), String(issuedAt), String(expiresAt), deploymentDigest, providerVersion]`; the signature is excluded.
  - Throws INVALID_INPUT if a bound field is missing.
- `export type ApprovalVerifier = (canonical: Uint8Array, record: OwnerApprovalRecord) => boolean | Promise<boolean>`
- `export type ApprovedDeploymentStatus = 'synthetic' | 'testnet-candidate' | 'owner-approved'`
- `export interface ActivationBinding { readonly deploymentDigest: string; readonly deploymentStatus: ApprovedDeploymentStatus; readonly verifier?: ApprovalVerifier }`
- `export async function evaluateBoundActivation(d: ProviderDescriptor, chainId: number, approval: OwnerApprovalRecord | undefined, nowSeconds: number, binding: ActivationBinding): Promise<ActivationDecision>`
  - Never throws. Applies the legacy rules plus all of:
    - issuedAt, deploymentDigest and providerVersion present.
    - `providerVersion === d.version`.
    - `deploymentDigest === binding.deploymentDigest`.
    - Off 31337: status 'owner-approved', and a verifier that returns exactly `true`.
  - Enabled → `{enabled:true, reason, approvalId, authenticated}`.
- `export async function assertBoundActivation(…same params…): Promise<ActivationDecision>`
  - Throws PROVIDER_DISABLED, ACTIVATION_REFUSED or MAINNET_REFUSED.
- `evaluateActivation`/`assertActivated` are unchanged (unbound, legacy). B and F must switch to the bound form.

fees.ts
- `export function encodeFeeDisclosure(raw: FeeDisclosure): Uint8Array` (components in FEE_KINDS order).
- `export async function feeDisclosureDigest(raw: FeeDisclosure, subtle?: DigestPort | null): Promise<string>`
- `export function assertQuoteUnchanged(reviewedRaw: FeeDisclosure, currentRaw: FeeDisclosure, nowSeconds: number): FeeDisclosure`
  - Returns the validated current disclosure.
  - QUOTE_EXPIRED if `now >= reviewed.expiresAt`.
  - QUOTE_CHANGED if any of these differ: asset, gross or net amount, a later expiry, the component set; per kind payer, asset, bps, deduction or source; an exact amount changed; a bounded amount outside the reviewed bounds; an unknown amount.

network.ts
- `export function canonicalRecipientAddress(address: unknown, checksum?: ChecksumValidator): string`
  - Returns a lowercase 0x address.
  - Throws RECIPIENT_INVALID for 'native', malformed, zero, or mixed case without a valid checksum.
- `canonicalAddress` behaviour is unchanged (ASSET_INVALID).

provider.ts / mock.ts / conformance.ts
- `SettlementProvider.guarantees: (operation: Operation, submission: SubmissionMode, chainId?: number) => PrivacyGuarantees`. A per-chain provider must refuse chains it does not serve.
- `ConformanceFixtures.recipients?: Readonly<Partial<Record<Operation, string>>>` (falls back to `recipient`).
- `runProviderConformance` passes `fx.chainId` to guarantees. CONFORMANCE_CHECK_IDS is unchanged.

runtime.ts
- `RuntimeGlobals` adds optional `Blob`, `URL`, `setTimeout`, `clearTimeout`.
- `export interface RuntimeProbeOptions { readonly blobWorker?: boolean; readonly timeoutMs?: number }` (blobWorker default false; timeoutMs default 3000, range 1..60000).
- `export async function detectRuntimeAsync(g?: RuntimeGlobals, opts?: RuntimeProbeOptions): Promise<RuntimeReport>`
  - `webassembly` is true only if the empty module instantiates.
  - With `blobWorker: true`, `web-worker` is true only if a blob: worker replies.
  - Never rejects; throws INVALID_INPUT for bad options.
  - B/F/D should use it with `blobWorker:true` before authorization.
- `RUNTIME_PROFILES` adds `'strict-csp-like'`: validate passes, instantiate rejects, Worker throws.

Usage notes:
- B (provider.ts):
  - `await assertBoundActivation(descriptor, chainId, approval, now, {deploymentDigest: await digestFields('ghostpay.railgun-deployment/v1', […]), deploymentStatus, verifier})` in place of the line-414 assertActivated.
  - `canonicalRecipientAddress` before createIntent, then `acquire(digest, payload, {contentKey: await intentContentKey(intent, secret), exclusive: true})`.
  - `assertQuoteUnchanged(reviewed, requote, now)` before the journal write.
  - `DEPENDENCY_UNAVAILABLE` for the watchdog and unreachable dependencies.
  - Abandon via `advance(d, v, 'abandoned', p, {reconciled: true, abandonEvidence})` with the intent's own chainId and operation; reconcile watched abandoned records for late inclusion.
  - Pass per-op recipients in the conformance test.
- C (restore/inventory):
  - Apply `recommendedState` with `advanceTo`.
  - Treat abandoned+everSubmitted as watch-late-inclusion (not NOT_SENT).
  - Use PRE_SUBMISSION_STATES / ON_CHAIN_PENDING_STATES / MIN_PUBLIC_TESTNET_CONFIRMATIONS.