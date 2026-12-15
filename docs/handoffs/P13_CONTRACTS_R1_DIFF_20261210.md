# P13 Confidential Contracts R-1 & Differential Qualification (2026-12-10)

- **Branch:** `feat/p13-contracts-r1-differential` (PR `#982`)
- **Initial Base (`origin/main`):** `b4e7ff157efadf82139ae7f6e8b4c522c96f2851` (merged current `origin/main` `3fca20d7` at `ef71a3e7`)
- **Scope:** Close gap `P13-49(1)` in `packages/confidential-amounts/DEVIATIONS.md` by adding and executing real `solc 0.8.28` + `@fhevm/hardhat-plugin` tests for `R-1` (empty-proof, corrupted-proof, and handle/proof replay defenses) and the on-chain vs `CleartextLedger` differential corpus, without altering Solidity contracts, package manifests, or dormant activation status. Fixed Hardhat `ProviderError` / unrecognized custom error hex decoding in `customErrorName` (`differential.test.ts`) so raw revert selectors decode cleanly across `GhostPayConfidentialRouter`, `GhostPayConfidentialToken`, and `MockERC20`.

## Added Tests

1. [`packages/confidential-contracts/test/r1-replay.test.ts`](../../packages/confidential-contracts/test/r1-replay.test.ts)
   - Confirms `finalizeUnwrap` rejects empty (`0x`), flipped-byte corrupted proofs, and wrong cleartext amounts **before** consumption without consuming the valid `UnwrapRequested` request (legitimate `finalizeUnwrap` subsequently succeeds), and rejects both empty (`0x`) and exact proof replay **after** consumption.
   - Confirms `payConfidential` rejects empty (`0x`) and truncated (`0xdeadbeef`) `inputProof` values on fresh handles.
   - Confirms `payConfidential` rejects cross-sender replay of `(handle, inputProof)` and `(handle, 0x)`, and confirms that even **after** legitimate payment grants ACL on the handle to `GhostPayConfidentialRouter`, subsequent `0x` empty-proof calls from either an attacker or the original payer revert.
2. [`packages/confidential-contracts/test/differential.test.ts`](../../packages/confidential-contracts/test/differential.test.ts)
   - Exercises identical clock-pinned boundary vectors (`NotOperator`, `Expired`, `FlushTooEarly`, dust `< 400`, `400`, silent-zero insufficient balance, epoch-aligned `flushFees`) and `12` seeded multi-actor sequences (`wrap`, `setOperator`, `payConfidential` incl. injected boundary faults, `flushFees`, 3-arg ERC-7984 `unwrap(from, to, amountHandle)`, `finalizeUnwrap` + consumed replay refusal) across compiled Hardhat fhEVM and `@ghostpay/confidential-amounts` `CleartextLedger`.
   - Verifies exact decrypted balance parity, underlying ERC-20 parity, conservation of value (`sum(confidential balances) == totalWrapped - totalUnwrapped`), ACL handle parity, and custom-error parity at every step (including unit tests for `customErrorName` across named strings, raw return data, nested object fields, and safe fallback).

## Verification

Executed on `solc 0.8.28` (`evm target: cancun`):
- `npm run typecheck -w @ghostpay/confidential-contracts`
- `npm run test:quick -w @ghostpay/confidential-contracts` (42 passing across `router.test.ts`, `fuzz.test.ts`, `r1-replay.test.ts`, `differential.test.ts`; 9 `chainGuard.test.ts` cases remain pending locally where `anvil` is absent and run in CI where `foundry v1.8.5` is installed)
- `node scripts/agent/package-map.mjs --check`, `bash scripts/scan-secrets.sh`, `npm run ci:check-tx-origin`

## Remaining (unchanged in `P13-49`)

- `chainGuard.test.ts` live Anvil suite requires `anvil` (available on GitHub Actions CI runners via `foundry v1.8.5`, absent in local dev VM).
- Items `(2)` (`@fhevm/sdk` KAT generator), `(3)` (`ZamaBackend` open timeouts), and `(4)` remain recorded in `packages/confidential-amounts/DEVIATIONS.md`.
