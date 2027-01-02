---
paths:
  - "packages/contracts/**"
  - "packages/pool-contracts/**"
  - "packages/payer-hiding-contracts/**"
---

# Contracts scoped rules

- **Immutability & safety ([CONTRACTS_SPEC.md](../../docs/CONTRACTS_SPEC.md)):** No owner, proxy, pause, rescue, fee setter, `delegatecall`, or arbitrary external call. Keep `FEE_BPS = 25`, `solc 0.8.28` pinned, `nonReentrant` on every router entry, exact ERC-20 balance-delta checks, and sweep nonce consumption before external calls.
- **Scope freeze ([OWNER_SCOPE_20261215_PPV2_HOLD.md](../../docs/ai/OWNER_SCOPE_20261215_PPV2_HOLD.md)):** `packages/pool-contracts` (custom P14) is frozen; Privacy Pools v2 is paused pending official SDK access; FHE is canceled. Do not introduce new cryptographic protocols or contracts without explicit owner approval.
- **Intentional deviations:** Check [packages/contracts/DEVIATIONS.md](../../packages/contracts/DEVIATIONS.md) (and `node scripts/agent/negative-knowledge.mjs --for-files <path>`) before flagging known behaviors (e.g., `try/catch` around `permit`, `FeeCollected` only when `fee > 0`, storage `ReentrancyGuard`, reverting `receive`/`fallback`).
- **Verification (inside the Foundry project dir):** `forge build`, `forge test`, `forge fmt --check`, `bash scripts/check-natspec.sh`, and `forge snapshot --check --no-match-test "testFuzz|invariant"` (`packages/contracts`). `packages/payer-hiding-contracts` requires `bash packages/payer-hiding-contracts/scripts/fetch-entrypoint.sh` first. Report any missing Foundry/Anvil tool as skipped, never passed.
- **Dedicated audits:** Load `ghostpay-security-invariants` first; specialized Trail of Bits contract plugins (`building-secure-contracts`, `entry-point-analyzer`, `static-analysis`) are disabled by default in `.claude/settings.json` to save startup context and can be toggled on locally for full contract audits.
