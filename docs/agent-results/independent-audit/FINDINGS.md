# Independent Audit Findings

Base `main` SHA: `c421830afb2082118ca07a249b7d805ab302dc95`
Branch: `agent/independent-audit`
Last updated: 2026-12-08

Status legend: `OPEN` (confirmed unowned, queued), `FIXED` (fix committed + tested + reviewed), `DOC-ONLY` (architectural / immutable contract / non-code item), `BLOCKED-OWNED` (overlaps active PR or agent branch).

## Summary by Severity

- **P0**: 0 confirmed unowned (note: pre-existing open P0/structural items `PINNED_POLICY_DEPLOYMENTS = {}` and policy counterfactual deployability remain documented in `docs/audits/fund-recovery-register-20261203.md`).
- **P1**: 9 unowned findings (9 FIXED, 0 OPEN; plus 1 owned finding in `packages/payment-uri/src/addresses.ts` tracked under PR #846).
- **P2**: 18 unowned findings (10 FIXED, 8 OPEN; plus 2 owned findings in `packages/payment-uri` / `packages/tx-review` tracked under PR #845 / #846).
- **P3**: 21 unowned findings (7 FIXED, 14 OPEN) + 1 owned finding (`packages/i18n/src/format.ts`).

---

## P1 Findings (Security / Payment / Recovery)

| ID | Status | Scope | Location | Summary |
|---|---|---|---|---|
| AUD-P1-01 | FIXED (`3ded1d49`) | UNOWNED | `packages/external-pools-railgun/src/derive.ts:16-55`, `adapter.ts:167,227,286,374,384` | Sync `withEntropy` now rejects thenables and `withEntropyAsync` awaits async `openWallet` before wiping entropy. |
| AUD-P1-02 | FIXED (`3ded1d49`) | UNOWNED | `packages/external-pools-railgun/src/adapter.ts:135-140,165,326,344` | `verifyArtifacts` rejects undefined/empty `artifactSha256` and runs `assertArtifactHashes` before signing/openWallet/populate on entry & exit paths. |
| AUD-P1-03 | FIXED (`0010ff69`) | UNOWNED | `packages/btc-payjoin/src/sender/checks.ts:70-77,96-99` | `verifyProposal` now enforces sender input `sighashType` matches Original PSBT and is in `undefined\|0\|1` before signing. |
| AUD-P1-04 | FIXED (`0010ff69`) | UNOWNED | `packages/btc-payjoin/src/transport/v1-http.ts:87,108-138,157-163` | Timed-out `openReceiverSession` entries are spliced out of `queue` and skipped in `poll()`, preventing post-timeout UTXO disclosure. |
| AUD-P1-05 | FIXED (`153634d6`) | UNOWNED | `packages/core-crypto/src/stealth.ts:65-67,165-167,219-222`, `secret.ts:85-89,119-122,150-158` | Added `Uint8Array` & `isScalarBytes` checks in `checkAnnouncement`, `deriveStealthSecret`, `unsafeRevealSecret`, `parseCompressedPoint`, and guarded `parseAnnouncement` against nullish inputs. |
| AUD-P1-06 | FIXED (`638b8f1c`) | UNOWNED | `packages/payer-sponsor/src/sponsor/service.ts:524-579` | `SponsorService.execute` acquires `{ validated: true }` breaker permit and atomically reserves worst-case gas in `LossBudget` inside `inLane`, settling on timeout/revert and releasing otherwise. |
| AUD-P1-07 | FIXED (`426c7cf7`) | UNOWNED | `packages/relayer-guard/src/breaker.ts:184-186`, `packages/pool-relayer/src/service.ts:276-343` | Added `AcquireOptions` to `GuardedBreaker.run`; `PoolRelayerService.relayAdmitted` passes `{ validated: true }`, atomically reserves worst-case loss before broadcast, and settles on `receipt_timeout`. |
| AUD-P1-08 | FIXED (`159e54ae`) | UNOWNED | `packages/net-transport/src/request.ts:79-86`, `settings.ts:167-170` | `postOverTunnel` now passes `host: bare` to `tls.connect` (enabling IP-SAN verification); `validateRpcMode('quorum', ...)` rejects duplicate hosts across `>=3` URLs and trailing-dot equivalence. |
| AUD-P1-09 | FIXED (`377f3d39`) | UNOWNED | `packages/scan-source/src/quorum.ts:21-52` | `createQuorumSource` enforces `assertTestnetChainId`, block bounds, `OUT_OF_RANGE` when all heads precede `fromBlock`, `SOURCE_DISAGREE` on any `head.number < fromBlock` or coverage shrink, and lowercase head hashes (`best` height preserved; documented). |
| AUD-P1-OWN-01 | BLOCKED-OWNED | OWNED (PR #846) | `packages/payment-uri/src/addresses.ts:89-105` | `parseBtcAddress` splits `hrp` at first `1` without asserting `dec.prefix === hrp`. |

---

## P2 Findings (Functional / Validation / Reliability Bugs)

| ID | Status | Scope | Location | Summary |
|---|---|---|---|---|
| AUD-P2-01 | FIXED (`0010ff69`) | UNOWNED | `packages/btc-payjoin/src/transport/v1-http.ts:187-188,205-237` | `readBoundedText` rejects oversized `Content-Length` without reading and streams via `getReader()`, canceling once `total > MAX_PSBT_BASE64`. |
| AUD-P2-02 | FIXED (`0010ff69`) | UNOWNED | `packages/btc-payjoin/src/uri.ts:30-38,166-214` | `btcToSats` rejects leading zeros/`0`/`>21M BTC`; `parsePayjoinUri` rejects `#fragment` and conflicting `pj`+`req-pj`. |
| AUD-P2-03 | FIXED (`0010ff69`) | UNOWNED | `packages/btc-payjoin/src/receiver/contribute.ts:68,70,113-114`, `checks.ts:113`, `sender/checks.ts:135-136,201` | Validated `additionalFeeOutputIndex` as non-negative integer and rejected non-finite/negative fee rates with `PayjoinError('uri_invalid')`. |
| AUD-P2-04 | FIXED (`638b8f1c`) | UNOWNED | `packages/payer-sponsor/src/sponsor/http.ts:117-177` | `startHttpServer` enforces `Content-Length` pre-check and streaming chunk limit with immediate `413 BODY_TOO_LARGE`, socket destroy on flush, and HTTP timeouts. |
| AUD-P2-05 | FIXED (`638b8f1c`) | UNOWNED | `packages/payer-sponsor/src/sponsor/service.ts:464-465` | `checkUserOp` uses `decodeRouterPay(req.routerCalldata).stealth` instead of raw hex slicing, mapping short calldata to `PAYLOAD_MISMATCH`. |
| AUD-P2-06 | FIXED (`426c7cf7`) | UNOWNED | `packages/pool-relayer/src/service.ts:107-108,259-274` | `probeTimeoutMs` defaults to `receiptTimeoutMs + 60_000`; `liveGasPrice`/`liveTs` re-validated inside `this.lane`; throwing `verifyProof` maps to `400 invalid_proof`. |
| AUD-P2-07 | OPEN | UNOWNED | `apps/relayer/src/metrics.ts:101,108-119` | `Metrics.render` interleaves `integers`/`histograms` series across `Map` insertion order, violating Prometheus exposition rules. |
| AUD-P2-08 | FIXED (`974fd605`) | UNOWNED | `packages/pir-two-server/src/client.ts:41-102`, `http.ts:23-107` | `parseUrl` walks trailing dots linearly and rejects empty hosts (`https://.`); `createHttpLink` rejects creds/authority `@`/query/hash; `http.ts` returns HTTP 400 on malformed `req.url`, settles `readBody` on abort/incomplete close, and sets server timeouts. |
| AUD-P2-09 | FIXED (`54046998`) | UNOWNED | `apps/web/src/lib/useInvoiceDraft.ts:39-121` | Added `resumeSeq`/`slotRef`/`prevSlot` stale guards on async `resume()` settlement/rejection and reset form state when `slot` changes. |
| AUD-P2-10 | FIXED (`54046998`) | UNOWNED | `apps/web/src/lib/sanitize.ts:7-28` | Extended `INVISIBLE` with `Default_Ignorable_Code_Point`, non-tab/LF controls (`\p{Cc}` incl. `\r`), and `\p{Cs}` lone surrogates before `.normalize('NFC')`. |
| AUD-P2-11 | FIXED (`54046998`) | UNOWNED | `apps/web/public/ghostpay-embed-v2.js:148-158,270` | `say()` returns early when `!el || !el.parentNode`, preventing `TypeError` from dropping `ghostpay:done` events on detached buttons. |
| AUD-P2-12 | DOC-ONLY | UNOWNED | `apps/web/src/features/policy/withdrawalState.ts:17,93,209` | `MAX_PAGES = 50` hard-bricks policy withdrawal scan >50,000 blocks from `deploymentStartBlock` (experimental default-off feature; architecture change logged in `SECURITY.md`). |
| AUD-P2-13 | OPEN | UNOWNED | `packages/address-safety/src/address.ts:52` | `parseStrictAddress` rejects valid EIP-55 addresses whose checksum happens to be all-uppercase (e.g., `0x...000A`). |
| AUD-P2-14 | OPEN | UNOWNED | `packages/address-safety/src/meta.ts:57-61` | `payeeTrust` checks `!inv.signatureValid` (fails open on truthy non-boolean strings) and omits input guards. |
| AUD-P2-15 | OPEN | UNOWNED | `packages/invoice-schema/src/merchantProfile.ts:46,93` | `FORBIDDEN` omits `\p{Cs}` lone surrogates. |
| AUD-P2-16 | OPEN | UNOWNED | `packages/chain-adapters/src/permit.ts:57-63,84,91`, `verify.ts:204-210` | `splitPermitSignature` omits `0<r<N`/`0<s<=N/2` bounds; `classifyPermit` lacks `domain` bounds; `verifyDeployment` skips `policy.implementation` bytecode hash. |
| AUD-P2-17 | OPEN | UNOWNED | `packages/ux-vault/src/keystore-portable.ts:190-210,325,405`, `tag-archive-portable.ts:163,215-218` | Unbounded passphrase length and non-string crash; `decodeArchive` checks `signal.aborted` after `scryptAsync`. |
| AUD-P2-18 | OPEN | UNOWNED | `packages/plugin-api/src/registry.ts:325-326`, `packages/sdk/src/merchant.ts:163-169`, `packages/tron-adapter/src/scan.ts:101-116,150-154`, `packages/hops/src/{execute,plan}.ts`, `packages/external-pools-privacypools/src/relayer.ts:183-192` | Unhandled timeout rejection in `PluginRegistry.invoke`; unvalidated `createMerchantApi` URL/CR-LF `apiKey`; 0-amount TRC-20 spam & NaN `pageSize` throw; unvalidated `hops` quote fields & integer-division fee cap; `allowCustomRelayer` allows non-HTTPS URLs. |
| AUD-P2-OWN-01 | BLOCKED-OWNED | OWNED (PR #846) | `packages/payment-uri/src/addresses.ts:37` | `parseEvmAddress` checks `all_uppercase` before valid EIP-55 checksum. |
| AUD-P2-OWN-02 | BLOCKED-OWNED | OWNED (PR #845) | `packages/payment-uri/src/invoice-link.ts:8-9`, `packages/tx-review/src/decode.ts:103,170-206` | Case-insensitive `#GPI=V1.` match and unhandled `TypeError` on malformed `decodeTx`/`decodeTypedData`. |

---

## P3 Findings (Minor Gaps / Hygiene / Edge Cases)

| ID | Status | Scope | Location | Summary |
|---|---|---|---|---|
| AUD-P3-01 | FIXED (`153634d6`) | UNOWNED | `packages/core-crypto/src/metadata.ts:27-31,95-102` | `parseMetadata` & `tagByte` validate `instanceof Uint8Array` and fail with `GhostPayCryptoError` instead of `TypeError`. |
| AUD-P3-02 | FIXED (`377f3d39`) | UNOWNED | `packages/scan-source/src/validate.ts:130-144` | `setHash` copies fixed 32-byte digests into a preallocated `Uint8Array`, preventing stack overflow on `>=140k` announcements. |
| AUD-P3-03 | FIXED (`0010ff69`) | UNOWNED | `packages/btc-payjoin/src/transport/v1-http.ts:175` | `sendOriginal` now rejects `uri.pj` containing `#` before appending query parameters. |
| AUD-P3-04 | FIXED (`159e54ae`) | UNOWNED | `packages/net-transport/src/profiles.ts:226-263` | `runProbe` now races `t.send` against `opts.signal`, checks synchronous abort, prevents unhandled rejections, and cleans up event listeners in `finally`. |
| AUD-P3-05 | OPEN | UNOWNED | `packages/chain-adapters/src/registry.ts:185-189` | `verifyRegistry` omits `MAX_CODE_HEX` cap on `eth_getCode`. |
| AUD-P3-06 | OPEN | UNOWNED | `packages/address-safety/src/text.ts:41-44` | `allowZwjEmoji: true` allows consecutive `\u200D`/`\uFE0F` and standalone `\uFE0F`. |
| AUD-P3-07 | FIXED (`54046998`) | UNOWNED | `apps/web/src/lib/walletDisclosure.ts:132-227`, `qrClassify.ts:146`, `public/ghostpay-embed-v2.js:161-189,227-244,321` | Replaced raw `JSON.parse` with `parseSafeTypedDataJson`; added `\u00AD\u061C\u180E` & tag chars to `FORBIDDEN_CHARS`; made `teardown` idempotent and wired to `holdPage`/`releaseHeld`. |
| AUD-P3-08 | FIXED (`54046998`) | UNOWNED | `apps/web/src/features/policy/withdrawalState.ts:23-24,127-132`, `guard.ts:23-71` | Replaced raw hex string comparisons with numeric `sameQty`; sorted `fetchAccountEvents` by `(block, logIndex)`. |
| AUD-P3-09 | FIXED (`54046998`) | UNOWNED | `apps/web/scripts/embed-sri.mjs:10-34`, `embed-sri.d.mts` | `emitEmbedSri` emits content-addressed `v2` SRI artifact + `_headers` rule when `ghostpay-embed-v2.js` exists, preserving `v1`-only schema when absent. |
| AUD-P3-10 | OPEN | UNOWNED | `apps/relayer/src/{abuse,clientip,metricsServer}.ts` | `destinationMax: 0` inserts empty LRU entries; `normalizeIp` misses hex `::ffff:xxxx:yyyy`; `metricsServer` fails on `?query`. |
| AUD-P3-11 | OPEN | UNOWNED | `packages/ops-monitor/src/{w2,w6}.ts` | `w6` compares `eth_chainId` hex string case-sensitively; `w2` classifies RPC transport errors as `page`. |
| AUD-P3-12 | OPEN | UNOWNED | `packages/external-pools/src/vault.ts:191-195,228,237` | `Vault.derive` leaves passphrase bytes unwiped; `create`/`open` miss `v.lock()` on error. |
| AUD-P3-13 | OPEN | UNOWNED | `packages/external-pools-privacypools/src/adapter.ts:430,434-435,502` | `BigInt(s[i] ?? '-1')` throws `SyntaxError` instead of `PROOF_INVALID` on non-numeric signals. |
| AUD-P3-14 | OPEN | UNOWNED | `packages/amount-blur/src/split.ts:137` | `denomDraft` checks `o.kMax` instead of `k` on 3-way split. |
| AUD-P3-15 | OPEN | UNOWNED | `packages/hops/src/{plan,store}.ts` | `validatePlan` misses `expectedFee >= 0n`; `parsePlan` omits `assertNoPresign`. |
| AUD-P3-16 | OPEN | UNOWNED | `packages/hygiene/src/{verify,buffer}.ts` | `uniform` unbounded `for (;;)` loop; `dustWorthSweeping` lacks `bigint` runtime check. |
| AUD-P3-17 | OPEN | UNOWNED | `packages/i18n/src/ux/catalog.ts:76-80` | Invalid catalog key fallback unescaped under `escape: 'html'`. |
| AUD-P3-18 | OPEN | UNOWNED | `packages/cli/src/commands/export.ts:31-43` | Unchecked optional string fields (`customer`/`status`/`taxMinor`/`paidMinor`) and negative `taxRateBps`. |
| AUD-P3-19 | OPEN | UNOWNED | `packages/merchant-billing/src/csv.ts:107-115` | `csvEscapeCell`/`assertNoFormula` misses `\n`/`\uFEFF` leading triggers. |
| AUD-P3-20 | OPEN | UNOWNED | `packages/btc-silent-payments/src/scan/blindbit.ts:136-151`, `packages/chain-evm-extra/src/cli-lib.ts:32-39` | `BlindBitClient.get` timeout does not abort underlying `fetch`; `createFetchRpc` lacks `redirect: 'error'` and response byte cap. |
| AUD-P3-21 | DOC-ONLY | UNOWNED | `packages/payer-hiding-contracts/src/RouterCall.sol:22-24` | `MIN_POLICY` is `4 + 8 * 32` instead of `4 + 9 * 32` (9 head words); immutable contract / `forge` absent in VM; reverted cleanly in router ABI decoder anyway. |
| AUD-P3-22 | DOC-ONLY | UNOWNED | `scripts/beta/acceptance.sh:102`, `scripts/verify-tag.sh:90` | Single-quoted `$ROOT` in `bash -c` (safe under repo paths; minor shell hygiene). |
| AUD-P3-OWN-01 | BLOCKED-OWNED | OWNED (PR #842/#835) | `packages/i18n/src/format.ts:32-44` | Unbounded `ruleCache` `Map` keyed by unvalidated `locale`. |
