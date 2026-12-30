# `packages/chain-adapters` Scoped Engineering Guide

Load this file only when working inside `packages/chain-adapters/`. Global rules and owner directives live in root [AGENTS.md](../../AGENTS.md).

## Role & dependents

Core EVM adapter for GhostPay (`@ghostpay/chain-adapters`, lean Pages beta core). Depends on `@ghostpay/core-crypto` and `@ghostpay/invoice-schema`. Consumed by `apps/web`, `apps/relayer`, `packages/tx-review`, `packages/ux-vault`, `packages/net-transport`, `packages/cli`, `packages/ops-monitor`, and several optional packages — rebuild `dist/` after edits before testing dependents.

## Source layout (`packages/chain-adapters/src/`)

- **RPC transport & fail-closed boundaries:** `rpc.ts`, `errors.ts`
- **ERC-5564 log scanning & range-limit splitting:** `logs.ts`, `deepscan.ts`
- **Router calldata & payment verification:** `router.ts`, `payments.ts`, `permit.ts`, `fees.ts`
- **Sweep EIP-712 typed data & execution:** `sweep.ts`
- **Reference price quotes (Chainlink):** `quote.ts` (note: F13 fiat conversion/off-ramp is permanently archived; reference quotes preserve exact arithmetic only)
- **Deployment manifests & signature verification:** `deployments.ts`, `deploymentsVerify.ts`, `deploymentsSignature.ts`, `config/`
- **ERC-6538 registry & ENS helpers:** `registry.ts`, `registryDelegation.ts`, `registryEns.ts`, `adapter.ts`
- **ABIs & docs:** `abi/`, `README.md`, `DEVIATIONS.md` (update when changing intentional spec departures), `TODO-VERIFY.md` (unverified chain/feed parameters)

## Invariants

- Fail closed on unknown chains, unverified manifests, mismatched chain IDs, malformed receipts/blocks, and RPC URL/transport disagreement.
- Keep `decodePaymentCalldata` / `buildPaymentTx` and sweep typed-data checks aligned with `packages/tx-review/src/decode.ts`.
- Never embed unverified mainnet deployment addresses or bypass manifest signature checks.

## Targeted checks

```bash
# Single test file (fast iteration, no coverage)
npm exec -w packages/chain-adapters -- vitest run src/logs.test.ts --coverage=false

# Workspace checks (note: Anvil-backed tests skip without ANVIL_BIN + solc 0.8.28; CI sets REQUIRE_ANVIL=1)
npm run build -w packages/chain-adapters
npm run typecheck -w packages/chain-adapters && npm run lint -w packages/chain-adapters
npm test -w packages/chain-adapters

# Downstream impact check (rebuilds dist/ and tests affected consumers)
node scripts/agent/affected.mjs --files packages/chain-adapters/src/logs.ts --run --checks typecheck,lint,test
```

Always report Anvil skips explicitly — a skipped Anvil test is not a pass.
