# Independent Audit Progress

- **Repository**: `https://github.com/djshellshoxxx/GhostPay`
- **Branch**: `agent/independent-audit`
- **Worktree**: `../ghostpay-audit` (`/home/antigravity/djshellshoxxx/ghostpay-audit`)
- **Base `main` SHA**: `c421830afb2082118ca07a249b7d805ab302dc95`
- **Sync Status**: SYNCED (continuous checkpoint updates pushed after each fix)
- **Merge Authority**: Hold as draft PRs for coordinator (`main` has no branch protection; PR #380 holds `external lease generation81`).

## Exclusion Map (Verified 2026-12-08)

- **180 open PRs** fetched via GraphQL + REST pagination; non-Dependabot modified paths excluded from fixes.
- **Active agent branches & recent PRs excluded**:
  - `agent/clipboard-protection` (#286): `apps/web/src/lib/clipboardPrivacy.*`
  - `agent/zk-shielded-payments` (P14 ZK, #859, #816, #805): `packages/pool-circuits/**`, `packages/pool-prover/**`, `packages/pool-sdk/**`, `packages/pool-contracts/**`
  - FHE / P13 (#414, #872, #442, #866, #868): `packages/confidential-amounts/**`, `packages/confidential-contracts/**`
  - P12 durable receipts / selective disclosure (#873, #861, #831): `packages/ux-vault/src/reconciliation-portable.ts`, `packages/ux-vault/src/reconciliation-receipts*`, `packages/selective-disclosure/**`
  - PR #871 (`apps/web/e2e/accessibility-targeted-states.spec.ts`), PR #869 (`CLAUDE.md`, `THIRD_PARTY.md`, `docs/ai/HANDOFF.md`, `packages/btc-silent-payments/src/scan/proto/indexing_server_pb.ts`), PR #867 (`docs/audits/ai-assisted-code-audit-20261206.md`), PR #856/#855/#854/#852/#847/#846/#845/#800/#796/#380.
- **Stopped/deferred scope excluded (`docs/ai/STOP_WORK_20261125.md`)**: F01 GhostTips, F02 GhostStore, F04 Merchant dashboard, F08 GhostID, F09 GhostPOS (`examples/pos-terminal/`), F11 GhostTeams, F12 GhostBridge, F13 Fiat conversion, F14 Multi-chain routing, P07 Device sync.

## Whole-Repo Audit Coverage Matrix (11/11 Domains Audited)

| # | Domain / Workspaces | Status | Notes / Limitations |
|---|---|---|---|
| 1 | `core-crypto`, `secret-box`, `invoice-schema`, `address-safety`, `tx-review`, `payment-uri` | AUDITED | Unowned files inspected; PR #845/#846 files excluded from edits. |
| 2 | `apps/web` unowned (`src/lib`, `public/`, `components/`, `AppLean.tsx`, `views/About.tsx`, `i18n/`, `scripts/`) | AUDITED | 107 unowned `src/` files + 7 `public/` + 3 `scripts/` inspected. |
| 3 | `chain-adapters`, `scan-source`, `pir-two-server`, `net-transport`, `net-harness`, `qr-exchange`, `ux-vault` (unowned) | AUDITED | Excludes `reconciliation-portable.ts` / `reconciliation-receipts*` (PR #873) & PR #847/#854/#796 files. |
| 4 | `apps/relayer` (unowned), `relayer-guard`, `payer-sponsor`, `ops-monitor`, `pool-relayer` | AUDITED | Excludes `relayer-guard/{index,limiter}.ts` (PR #218) & PR #847 `apps/relayer` files. |
| 5 | `contracts`, `payer-hiding-contracts`, `policy-scheme`, `apps/web/src/features/policy/` | AUDITED | Static Solidity & TS review only; `forge`/`anvil` unavailable in VM (`SKIP`). Contracts immutable. |
| 6 | `btc-silent-payments`, `btc-payjoin`, `btc-family`, `solana-stealth`, `chain-solana`, `tron-adapter`, `chain-tron`, `chain-evm-extra`, web `btc`/`solana`/`tron` | AUDITED | Skipped PR #846/`#869`/`#251` owned files. |
| 7 | `.github/workflows/`, `scripts/`, `deploy/`, `infra/`, repo-wide `TODO/FIXME` | AUDITED | Static checks (`scan-secrets.sh`, `check-actions-pinned.sh`, `check-tx-origin.sh`) PASS. |
| 8 | `external-pools*`, `hops`, `hygiene`, `amount-blur`, `plugin-api`, `sdk`, `donation` | AUDITED | Excludes owned #796/#840/#864 files. |
| 9 | `cli`, `merchant-billing`, `merchant-hooks`, `merchant-ledger`, `merchant-multisig`, `sandbox`, `i18n` | AUDITED | Checked strictly for security & stop-work dormancy; no stopped product activation. |
| 10 | All 16 `packages/ux-*` workspaces | AUDITED | Clean; `ux-fiat` checked for shared exact-amount safety & containment only. |
| 11 | `tools/portable-hosting-kit`, `deployments`, `examples` (excl. `pos-terminal`), `integrations` | AUDITED | Clean. |

## Completed Fixes & Draft PRs

1. **Fix 1 [P1] `packages/external-pools-railgun` (`AUD-P1-01`, `AUD-P1-02`)**: Commit `3ded1d49` on `agent/independent-audit`; independent `pro` review `APPROVED` (`8724c559`); Draft PR #875 (`https://github.com/djshellshoxxx/GhostPay/pull/875`, branch `fix/audit-railgun-entropy-artifacts` @ `72201f7b`).
2. **Fix 2 [P1/P2/P3] `packages/btc-payjoin` (`AUD-P1-03`, `AUD-P1-04`, `AUD-P2-01..03`, `AUD-P3-03`)**: Commit `0010ff69` on `agent/independent-audit`; independent `pro` review `APPROVED` (`5272028b`); Draft PR #876 (`https://github.com/djshellshoxxx/GhostPay/pull/876`, branch `fix/audit-btc-payjoin-sighash-queue` @ `fbb68ce7`).
3. **Fix 3 [P1/P3] `packages/core-crypto` (`AUD-P1-05`, `AUD-P3-01`)**: Commit `153634d6` on `agent/independent-audit`; independent `pro` review `APPROVED` (`f5cad21f`); Draft PR #877 (`https://github.com/djshellshoxxx/GhostPay/pull/877`, branch `fix/audit-core-crypto-scalar-validation` @ `62d35fae`).
4. **Fix 4A [P1/P2] `packages/payer-sponsor` (`AUD-P1-06`, `AUD-P2-04`, `AUD-P2-05`)**: Commit `638b8f1c` on `agent/independent-audit`; independent `pro` review `APPROVED` (`2de7dbd0`); Draft PR #878 (`https://github.com/djshellshoxxx/GhostPay/pull/878`, branch `fix/audit-payer-sponsor-budget-breaker-http` @ `aee35dcd`).
5. **Fix 4B [P1/P2] `packages/relayer-guard/src/breaker.ts` + `packages/pool-relayer` (`AUD-P1-07`, `AUD-P2-06`)**: Commit `426c7cf7` on `agent/independent-audit`; independent `pro` review `APPROVED` (`718745db`); Draft PR #879 (`https://github.com/djshellshoxxx/GhostPay/pull/879`, branch `fix/audit-pool-relayer-budget-breaker` @ `abde473a`).
6. **Fix 5 [P1/P3] `packages/net-transport` (`AUD-P1-08`, `AUD-P3-04`)**: Commit `159e54ae` on `agent/independent-audit`; independent `pro` review `APPROVED` (`37625ffc`); Draft PR #880 (`https://github.com/djshellshoxxx/GhostPay/pull/880`, branch `fix/audit-net-transport-tls-quorum-probe` @ `880e9f3e`).
7. **Fix 6A [P1/P3] `packages/scan-source` (`AUD-P1-09`, `AUD-P3-02`)**: Commit `377f3d39` on `agent/independent-audit`; independent `pro` review `APPROVED` (`84b98ea2`); Draft PR #881 (`https://github.com/djshellshoxxx/GhostPay/pull/881`, branch `fix/audit-scan-source-quorum-sethash` @ `930afbb8`).
8. **Fix 6B [P2] `packages/pir-two-server` (`AUD-P2-08`)**: Commit `974fd605` on `agent/independent-audit`; independent `flash` review `APPROVED` (`09134a58`); Draft PR #883 (`https://github.com/djshellshoxxx/GhostPay/pull/883`, branch `fix/audit-pir-two-server-url-http` @ `273748c5`).
9. **Fix 7 [P2/P3] `apps/web` (`AUD-P2-09..11`, `AUD-P3-07..09`)**: Commit `54046998` on `agent/independent-audit`; independent `flash` review `APPROVED` (`50384f5d`); isolated draft PR queued on `fix/audit-web-unowned-hardening`. Next: Fix 8A (`address-safety`, `invoice-schema/merchantProfile`).

