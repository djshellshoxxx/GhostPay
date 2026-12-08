# Independent Audit Test Evidence

| Scope | Command | Result | Notes |
|---|---|---|---|
| Env setup | `npm ci --ignore-scripts && npm run build:libs` | PASS | All library workspaces compiled (`c421830a`) |
| Secrets scan | `bash scripts/scan-secrets.sh` | PASS | No committed env files or key material |
| Action pinning | `bash scripts/check-actions-pinned.sh` | PASS | 120 `uses:` references pinned to full SHAs |
| Solidity `tx.origin` | `bash scripts/check-tx-origin.sh` | PASS | 40 Solidity files clean |
| Package map | `node scripts/agent/package-map.mjs --check` | PASS | `PACKAGE_MAP.md` current |
| Foundry / Anvil suites | `forge test` / `REQUIRE_ANVIL=1` | SKIP | `forge` and `anvil` binaries not installed in VM |
