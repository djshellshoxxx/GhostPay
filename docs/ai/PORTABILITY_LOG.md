# Portability log

One small, behaviour-preserving change per entry toward simpler, more efficient, more portable modules. Each entry records baseline and after checks.

## 2027-01-02 06:30 UTC: net-transport SOCKS credential hex (`packages/net-transport`)

- **Module:** `@ghostpay/net-transport` `src/credentials.ts` (`CredentialSource`, Tor stream isolation credentials).
- **Change:** removed the file's private string-concatenation `hex()` helper and used `bytesToHex` from `@noble/hashes/utils.js`, which the package already declares as a dependency and which ADR-0004 allows.
- **Why simpler / faster / portable:** one less hand-written encoder; noble's lookup-table encoder (or native `Uint8Array.prototype.toHex` where present) avoids building the string one byte at a time; same helper the rest of the core uses. Output is identical (lower-case hex); the existing deterministic-injection test pins the exact strings. No new dependency, no lockfile change.
- **Lines:** +2 / -7 (net -5) in source.
- **Checks:**
- `node scripts/agent/affected.mjs --files packages/net-transport/src/credentials.ts --run --checks typecheck,lint,test` (apps/web, packages/cli, packages/net-transport), baseline on main `8adaf129` then after, identical: typecheck and lint pass; web 8376 passed / 72 skipped (580 files); web nocov 394 passed / 6 skipped, 1 suite failed both times (`c04.backupRecovery.fuzz.nocov.test.ts` needs `packages/cli/dist`, which this fresh container had not built); cli 1638 + 25 passed; net-transport 827 passed / 2 skipped.
- After building the CLI (`npm run build -w packages/cli`), that c04 suite passes on this branch (6/6).
- `npm exec -w packages/net-transport -- vitest run src/core.test.ts --coverage=false` 59 passed; `bash scripts/scan-secrets.sh` OK; `node scripts/agent/package-map.mjs --check` current.

