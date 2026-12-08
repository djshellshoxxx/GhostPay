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
| Fix 2 PR #876 verify | `@ghostpay/btc-payjoin` full checks + `scan-secrets.sh` | PASS | 11 files / 164 passed on `fix/audit-btc-payjoin-sighash-queue` @ `fbb68ce7` |
| Fix 3 RED baseline (`core-crypto`) | `npx vitest run src/audit-regressions.test.ts --coverage=false` | FAIL (expected RED) | 6/6 failed (`RangeError`/`TypeError`/no throw on zero scalar, nullish announcement, bad `unsafeRevealSecret`, non-`Uint8Array` metadata/tag) |
| Fix 3 verify (`core-crypto`) | `npm run typecheck -w @ghostpay/core-crypto && npm run lint -w @ghostpay/core-crypto && npm run build -w @ghostpay/core-crypto && npm test -w @ghostpay/core-crypto` | PASS | 11 files / 82 passed (seed `0x434f5247` fuzz 100 runs + 500-key SDK differential; cov 98.08% stmts / 97.69% branches / 100% funcs / 97.68% lines; `pro` review `f5cad21f` `APPROVED`) |
| Fix 3 downstream checks | `npm run build:libs`, `typecheck` on `ux-vault`, `chain-adapters`, `policy-scheme`, `hops`, `tron-adapter`, `tx-review`, `qr-exchange`, `apps-relayer`, `web`; `test` on `chain-adapters`, `policy-scheme`, `hops`, `tron-adapter`, `tx-review`, `qr-exchange` | PASS | All listed downstream workspaces passed; full multi-package chain run with `ux-vault` timed out at 600s after `ux-vault` stealth-export/keystore/reconciliation suites passed |
| Fix 3 secrets scan | `bash scripts/scan-secrets.sh` | PASS | Clean on `153634d6` |
| Fix 3 PR #877 verify | `@ghostpay/core-crypto` full checks + `scan-secrets.sh` | PASS | 11 files / 82 passed on `fix/audit-core-crypto-scalar-validation` @ `62d35fae` |
| Fix 4A RED baseline (`payer-sponsor`) | `npx vitest run src/sponsor/audit-regressions.test.ts --coverage=false` | FAIL (expected RED) | 5/6 failed (`AUD-P1-06a` half-open lock, `AUD-P1-06b/c` concurrent `LossBudget` bypass, `AUD-P2-04` stream stall, `AUD-P2-05` `UNAVAILABLE` instead of `PAYLOAD_MISMATCH`) |
| Fix 4A verify (`payer-sponsor`) | `npm run typecheck -w @ghostpay/payer-sponsor && npm run lint -w @ghostpay/payer-sponsor && npm run build -w @ghostpay/payer-sponsor && npm test -w @ghostpay/payer-sponsor` | PASS | 15 passed / 1 skipped (`e2e.anvil.test.ts`), 150 passed / 4 skipped (seed `0x505301` burst fuzz; cov 98.51% stmts / 97.05% branches / 98.18% funcs / 99.04% lines; `pro` review `2de7dbd0` `APPROVED`) |
| Fix 4A secrets scan | `bash scripts/scan-secrets.sh` | PASS | Clean on `638b8f1c` |
