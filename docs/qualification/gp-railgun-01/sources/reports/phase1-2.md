TASK | W2: built the portable settlement provider contract, a new zero-dependency workspace `@ghostpay/settlement-provider`. Written test-first; nothing committed.

SCOPE | New files in `packages/settlement-provider/**` only, plus the two workspace-link entries in the root `package-lock.json`. No other repo files edited. external-pools, external-pools-railgun and the Privacy Pools packages are untouched and not imported.

RESULT | All requested modules are done: errors, provider, network, fees, eligibility, lifecycle, journal, recovery, runtime, activation, conformance and index. I added two files the brief did not list:
- `mock.ts` holds the MockProvider and the portable fixtures (chain 31337, synthetic 6-decimal tUSD, fixed clock 1800000000).
- `input.ts` is an internal guard that refuses arrays with holes.

Behaviour that matters for adapters:
- **Off by default:** providers are disabled unless an owner approval record exists, and never on a mainnet.
- **Chains:** mainnets are refused with MAINNET_REFUSED; the allowlist is 31337, Sepolia and Base Sepolia.
- **No silent no-ops:** an unsupported capability has no method.
- **Submission modes per operation:** each operation lists which submission modes it accepts. This lets a RAILGUN shield or a Privacy Pools deposit/ragequit be self-submit only while withdrawals can be relayed.
- **Guarantees:** declared per operation and submission mode.
- **Binding:** `assertPreparedOperation` ties the provider's output to the intent digest, operation, mode, asset and gross amount. It requires a complete, conserving fee disclosure, with a broadcaster fee component when relayed.
- **Eligibility:** only a fresh `verified` authorizes, or `not-required` on a chain the provider explicitly declared; everything else fails closed.
- **Intent digest:** canonical encoding v1 hashed with WebCrypto SHA-256. The test vector matches `node:crypto`: `sha256:3ce19744e8d97b3464ea85298746a086b442cabd6784a13e6d2fb96824ca7e29`.
- **Journal:** `SettlementGuard` allows one authorization per digest, ever, using putIfAbsent/compare-and-set. Moving to `submitted` must be saved before anything leaves the device. Leaving submitted/included needs chain reconciliation.
- **Recovery:** a spend gate blocks until every mandatory item is verified; chain and service state can never be marked offline-capable.
- **Runtime:** a simulated Tor-Browser-safer-like profile (WebAssembly disabled) fails closed with an explanation.

Size: 1,741 src lines including JSDoc (1,276 code lines), against the ~1,500 target.

EVIDENCE | All commands run in `/home/user/wt/w2-provider` with Node 22.23.5:
- `npm run build -w @ghostpay/settlement-provider`: pass, 0.81s. The build excludes node types, and dist contains no `node:` imports.
- `npm run typecheck -w @ghostpay/settlement-provider`: pass, 1.41s.
- `npm run lint -w @ghostpay/settlement-provider`: pass, 0 problems, 3.11s.
- `npm test -w @ghostpay/settlement-provider`: 13 files, **117/117 passed**, about 1.1s.
- Coverage: statements 99.04%, branches 98.38%, functions 98.47%, lines 99.83% (thresholds 95/90/95/95).
- Seeded fast-check: 16,500 cases across parsers, state machine, journal interleaving, fees, eligibility and activation, plus 7,600 arbitrary-input robustness cases. Total **24,100**.
- Dist smoke: `node /tmp/claude-0/s/075276588083/scratchpad/w2-dist-smoke.mjs` ran conformance on the built dist; passed, 19 checks, 0 failures. Default activation came back disabled with PROVIDER_DISABLED.
- Lockfile: `npm ci --ignore-scripts --prefer-offline` re-ran cleanly (726 packages). `git diff package-lock.json` shows +20 lines, only the new workspace entries.
- Secrets: the repo's secret patterns, applied directly to the new package, found nothing. `scan-secrets.sh` itself only scans tracked files, so it never looked at these untracked files.
- I checked by deliberately breaking code that the import-cycle test catches a cycle.

FINDINGS |
- LOW, fixed: a sparse array (with holes) passed validation in 12 of 13 validators, because `map`/`some` skip holes. Found by a new test that failed first; `input.ts` now refuses holes and caps arrays at 1024 items.
- LOW, fixed: a runtime import cycle between `provider.ts` and `lifecycle.ts` crashed module loading (`OPERATIONS is not iterable`). The operation vocabulary moved to `lifecycle.ts`, and a static cycle test was added.
- LOW, pre-existing: the root lockfile is out of step with `packages/pool-circuits/package.json` (its devDeps `@ghostpay/pool-prover` and `@ghostpay/pool-sdk` are missing). `npm install` adds them; I reverted that hunk.
- INFO: `node scripts/agent/package-map.mjs --check` now reports PACKAGE_MAP.md as stale. I did not regenerate it, per the brief.

UNVERIFIED |
- Privacy Pools v2 capabilities are not characterized.
- RAILGUN self-broadcast unshield back to the original shielder (exit-to-origin) comes only from docs quoted in W1's research.
- Whether RAILGUN self-submission can spend funds that are not yet PPOI-valid.
- Tor Browser behaviour at each security level; the runtime profiles are simulations.
- The RAILGUN and Privacy Pools rows in the README are expectations for adapters, not tested evidence.

BLOCKERS | None.

OWNER DECISIONS NEEDED |
1. GhostPay service fee policy (D5). It must be disclosed explicitly; the mock uses 0.
2. How an owner approval record is authenticated. It is plain data; the 90-day maximum validity is my default.
3. The PPOI/ASP freshness window (`maxAge`) to use at authorization.
4. Whether any asset becomes `owner-approved` on Sepolia. Without that, resolution works only on 31337.
5. Coordinator: regenerate the package map.

FILES CHANGED | `package-lock.json` (+20, workspace link only), plus everything new under `packages/settlement-provider/`:
- Docs and config: `README.md`, `DEVIATIONS.md`, `package.json`, `tsconfig.json`, `tsconfig.build.json`, `vitest.config.ts`
- Source: `src/{activation,conformance,eligibility,errors,fees,index,input,journal,lifecycle,mock,network,provider,recovery,runtime}.ts`
- Tests: `src/{activation,conformance,eligibility,errors,fees,journal,lifecycle,network,portability,provider,recovery,robustness,runtime}.test.ts`