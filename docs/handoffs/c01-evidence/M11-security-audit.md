# M11 — C01 security audit

Range: `c421830afb2082118ca07a249b7d805ab302dc95..c9af874ee3c7506e65508e433573cd11277e7c8b`

## Independence caveat

The planned independent read-only research subagents (M11 and M12) both terminated with
`resource_exhausted: Individual quota reached` before returning a report. This audit was
therefore performed in-session by the implementing agent. It is not an independent review.
An independent external review is still recommended before any production claim.

## Scope actually read (diffs, line by line)

- `packages/core-crypto/src/{stealth,keys,secret,rng,metadata}.ts`
- `apps/web/src/lib/session.ts` (role-scoped key helpers, ephemeral secret tracking)
- `apps/web/src/lib/wallet.ts` (`pollReceipt`), `apps/web/src/lib/txGuard.ts`
- `packages/ux-vault/src/vault.ts` (generation fences) and `stealth-export-portable.ts` (format detection)

Everything else changed in the range (scanner, quorum, sweep, receipts, Scan/Pay/Sweep views,
chain-adapters) is covered only by the M01–M10 test evidence, not by a fresh line-by-line read here.

## Findings

| ID | Severity | Location | Finding | Status |
|---|---|---|---|---|
| S1 | Low | `apps/web/src/lib/wallet.ts` `pollReceipt` | The announcement-log check is skipped when the RPC receipt has no `logs` field, and the sender check is skipped when `from` is absent. An untrusted RPC omitting these optional fields yields a `success` receipt without those bindings. Funds are not released on this alone: spend/sweep still requires scanner verification of the announcement and address. | Accepted (low residual risk). An M13 attempt to fail closed on absent `logs`/`from` broke 20 existing tests across 3 files, including `wallet.test.ts` "verifies ERC-5564 Announcement logs ... when logs are included", which defines the optional-field contract. Change reverted; no source change made. |
| S2 | Info | `apps/web/src/lib/wallet.ts` `pollReceipt` | If `eth_getBlockByNumber` is unsupported (`-32601`) the block-hash binding is skipped. This is a deliberate compatibility fallback. | Accepted, documented. |
| S3 | Info | `apps/web/src/lib/session.ts` `withSigningKeyAsync` / `withMasterKeysAsync` | After suspend the callback keeps running with an already-zeroized buffer. secp256k1 rejects a zero scalar, so signing fails closed, and `guard()` rejects the result. | Accepted. |

No Critical or High findings in the files read.

## Verified without findings

- Scheme-1: compressed-point and infinity rejection, scalar range `[1, n-1]`, zero-hash and zero-key rejection, view-tag mismatch fail-closed, secrets zeroized in `finally` on every path, RNG failure maps to `RNG_FAILURE`, non-`Uint8Array`/non-string inputs rejected.
- Key-role isolation: `withSigningKey*`, `withMasterKeys*`, `withViewingAndSigningKey` each expose only their own secrets; `importSessionBytes` zeroizes temporary scalars; ephemeral copies are wiped on suspend/clear.
- `reviewPolicy` fails closed on manifest/chain mismatch.
- Vault: monotonic per-profile generation fences stale sessions after delete/rekey; authenticated header profile id must match slot; plaintext wiped in `finally`.
- Stealth export: unsupported versions are reported, not reinterpreted.
- November 25 dormancy: verified in live DOM (M10 `full` and `lean`) and in the Pages build scan (M07).
