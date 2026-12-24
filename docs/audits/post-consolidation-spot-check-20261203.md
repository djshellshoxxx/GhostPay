# Post-consolidation findings: still-open spot check (2026-12-03)

Source: the 49-item `security_findings.json` from PR #205 (written against `7a620ff1`, 2026-11-18). Only items that bear on current beta scope were re-read against main `09af80e3` and the live `npm audit` database. Source inspection and `npm audit` only: no test, browser or deployment run, and **not an independent audit**. All other #205 items (including the package zip and execution prompts, which predate the owner stop-work record) are dropped as historical or superseded.

| ID | Original claim | Status on `09af80e3` |
|---|---|---|
| SEC-02 | `main` unprotected | **Still open.** `GET branches/main/protection` returns `404 Branch not protected`. Owner runbook: [BRANCH_PROTECTION.md](../handoffs/consolidation-20261118/BRANCH_PROTECTION.md). |
| SEC-19 | `wss://` RPC URLs accepted but no transport supports them | **Still open.** `chain-adapters/src/rpc.ts` `checkRpcUrl` returns `wss:` URLs; `settings.test.ts` asserts that. Not re-checked against `net-transport`. |
| SEC-23 | No in-app "erase all GhostPay data" | **Still open.** No non-test `deleteDatabase` / `localStorage.clear` call found in `apps/web/src` (the only hits are the browser-check probe and a test double). |
| SEC-25 | npm audit: dev-tree only, production 0 | **Changed, now worse.** See below. |
| SEC-32 | Release trust roots empty | **Still true.** `releaseKeys.ts` yields `[]` unless a build defines `__GHOSTPAY_RELEASE_KEYS__`; payments stay disabled without an accepted manifest. |
| SEC-13 | BTC/Solana/TRON views expose raw seeds with clipboard copy (full profile) | **Not re-verified.** The lean entry point excludes those views per the stop-work containment notes, but the file-level evidence was not re-read. |

## npm audit (picomatch advisory GHSA-fc5q-39xc-vjpf, #232)

- Installed `picomatch` is `4.0.7` (via vite/vitest/tinyglobby). `npm audit --json` on 2026-12-03 **does not report `picomatch`** and no GHSA-fc5q-39xc-vjpf entry appears, so the advisory is **not currently flagged** for this lockfile. Treat the old "14 high picomatch" note as stale.
- Separate finding: `npm audit --omit=dev --audit-level=high` (the CI `ts-check` gate in `.github/workflows/ci.yml`) **exits 1 today** with 14 high production-tree advisories (total 33 including dev: 11 low, 21 high, 1 critical). The direct advisory in the chain is `ws` ([GHSA-37g9-w4hg-h9qr](https://github.com/advisories/GHSA-37g9-w4hg-h9qr)), reached through `isows`/`viem`/`ethers`/`@solana/*`/`@zk-kit/*`/`@0xbow/privacy-pools-core-sdk`/`@zama-fhe/sdk`/`@fhevm/sdk`. `package-lock.json` last changed 2026-11-25, so this appears to be a newly published advisory rather than a lockfile change. It was **not** reproduced against a CI run and no dependency was changed here. Resolving it is dependency work for the lead (exact pins and a `THIRD_PARTY.md` entry are required by project rules).
