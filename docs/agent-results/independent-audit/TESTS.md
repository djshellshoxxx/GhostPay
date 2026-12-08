# Independent Audit Test Evidence

| Scope | Command | Result | Notes |
|---|---|---|---|
| Env setup | `npm ci --ignore-scripts && npm run build:libs` | PASS | All library workspaces compiled (`c421830a`) |
| Secrets scan | `bash scripts/scan-secrets.sh` | PASS | No committed env files or key material |
| Action pinning | `bash scripts/check-actions-pinned.sh` | PASS | 120 `uses:` references pinned to full SHAs |
| Solidity `tx.origin` | `bash scripts/check-tx-origin.sh` | PASS | 40 Solidity files clean |
| Package map | `node scripts/agent/package-map.mjs --check` | PASS | `PACKAGE_MAP.md` current |
| Foundry / Anvil suites | `forge test` / `REQUIRE_ANVIL=1` | SKIP | `forge` and `anvil` binaries not installed in VM |
| Fix 1 RED baseline (`railgun`) | `npx vitest run src/audit-regressions.test.ts --coverage=false` | FAIL (expected RED) | 4/4 failed: async `openWallet` saw `0x00...00`, sync `withEntropy` accepted Promise, `prepareEntry` skipped `artifactDigests()` |
| Fix 1 verify (`railgun`) | `npm run typecheck -w @ghostpay/external-pools-railgun && npm run lint -w @ghostpay/external-pools-railgun && npm run build -w @ghostpay/external-pools-railgun && npm test -w @ghostpay/external-pools-railgun` | PASS | 5 files / 28 passed, 1 skipped (`anvil.integration.test.ts`); seed `0x52474131` (50 fuzz + 32 concurrent); cov 99% stmts / 95.16% branches / 98.07% funcs / 100% lines |
| Fix 1 secrets scan | `bash scripts/scan-secrets.sh` | PASS | Clean on `3ded1d49` |
| Fix 1 PR #875 verify | `@ghostpay/external-pools-railgun` full checks + `scan-secrets.sh` | PASS | PR branch `fix/audit-railgun-entropy-artifacts` @ `72201f7b` (`anvil` suite skipped) |
| Fix 2 RED baseline (`btc-payjoin`) | `npx vitest run src/audit-regressions.test.ts --coverage=false` | FAIL (expected RED) | 5/5 failed: `verifyProposal` accepted `SIGHASH_NONE\|ANYONECANPAY`, timed-out session leaked UTXO in `poll()`, unbounded `res.text()`, invalid BTC/fragment URIs & negative fee rates |
| Fix 2 verify (`btc-payjoin`) | `npm run typecheck -w @ghostpay/btc-payjoin && npm run lint -w @ghostpay/btc-payjoin && npm run build -w @ghostpay/btc-payjoin && npm test -w @ghostpay/btc-payjoin` | PASS | 11 files / 164 passed, 0 failed/skipped (cov 97.08% stmts / 92.36% branches / 96.82% funcs / 99.31% lines; `pro` review `5272028b` `APPROVED`) |
| Fix 2 secrets scan | `bash scripts/scan-secrets.sh` | PASS | Clean on `0010ff69` |
