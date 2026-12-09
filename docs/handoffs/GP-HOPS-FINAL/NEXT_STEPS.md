# GP-HOPS-FINAL next steps and gated successor record

## Continue this lane (if the session ends)
1. `git fetch origin nodata/laughing-ride-iz0niv && git checkout nodata/laughing-ride-iz0niv`; read `STATUS.md` (last checkpoint) and `FINDINGS.md`.
2. Setup: `npm ci --ignore-scripts && npm run build -w packages/core-crypto -w packages/invoice-schema -w packages/chain-adapters`; Foundry v1.8.5 (`infra/integration/Dockerfile.runner` URL + SHA-256), `cd packages/contracts && forge build`.
3. Verify: `cd packages/hops && REQUIRE_ANVIL=1 npx vitest run --coverage && npm run lint && npm run typecheck`.
4. Campaigns: `HOPS_FUZZ=full npx vitest run src/fuzz.campaign.test.ts --coverage=false`; `HOPS_STRESS=full npx vitest run test/stress.campaign.test.ts --coverage=false`.

## Gated items (need an owner or coordinator decision; not done here)

| Item | Why gated | Owner / approval | Difficulty |
|---|---|---|---|
| Run `packages/hops` anvil tests in hosted CI: add `packages/hops` to the anvil workspace list in `.github/workflows/ci.yml` (`rest-*` shard, next to `packages/chain-adapters`/`packages/policy-scheme`) so it runs with `REQUIRE_ANVIL=1` after `forge build` | CI workflow is shared tooling outside this lane's paths | integration coordinator | S |
| Merge PR #917 | no integration lease held; this worker merges nothing | integration coordinator / owner | S |
| hygiene `HopAddressSource` adapter (HOPS-SEC-3): hygiene exposes `next().withSecret`, hops needs `withSecretAt(index)` + optional `isUsed`, and index persistence across restarts | `packages/hygiene` and app wiring are other owners' code | hygiene owner + app lead | M |
| Cross-tab exclusion for the hops `PlanStore` (Web Locks or single-realm execution) | app-side store implementation | app lead | M |
| Rollback resistance for a sealed hops `PlanStore` (monotonic counter outside the blob store; HOPS-EXT-3 residual) | app-side store implementation | app lead | S |
| `ChainReader.nonceUsed` at a final block tag on public testnets (HOPS-REC-7) | app-side RPC adapter | app lead | S |
| Real relayer HTTP adapter, HOP-RLY-3 proxy, AT-HOP-RLY-1 relayer log tests | `apps/relayer` and app transport | relayer owner | M |
| Sweep UI wiring (HOP-UX-1..4 rendering, fingerprint display N3, weak badge, overdue notice) and any activation | dormant-feature rule; needs explicit owner approval for a release | owner | L |
| Pool handoff contract tests with EP-M mock pool (spec test 5) | external-pools package and pool mock owned elsewhere | external-pools owner | M |
| External security audit | AI review is not an audit | owner | L |

Nothing in this record authorizes activation, deployment, mainnet support or public relayer infrastructure.
