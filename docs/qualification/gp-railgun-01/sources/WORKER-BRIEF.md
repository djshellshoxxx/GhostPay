# GP-RAILGUN-01 shared worker brief (read fully before acting)

Mission: implement, test, qualify RAILGUN as an ALTERNATIVE, DORMANT, DISABLED-BY-DEFAULT confidential settlement
provider for GhostPay. Coexists with (never replaces / never edits) Privacy Pools v1/v2 work.

## Repo facts (verified by coordinator 2026-12-16)
- GhostPay checkout (coordinator): /home/user/ghostpay, integration branch `nodata/quirky-franklin-vz6apa`,
  base main `d428dffc57472149bf64bfced016965a972e3b7a`. Node 22.23.5, npm 10.9.9. Deps installed, libs built.
- Rules: /home/user/ghostpay/CLAUDE.md, AGENTS.md (read them). Skill `.claude/skills/ghostpay-security-invariants/SKILL.md`
  MUST be read before touching crypto/keys/signing/deps/user-facing claims.
- Foundry 1.8.5 (sha256-verified): /home/user/tools/{forge,anvil,cast,chisel}. `export PATH=/home/user/tools:$PATH`.
- RAILGUN contract fixtures (Railgun-Privacy/contract @36bcf5ed, solc 0.8.28, OZ 4.9.6) built by
  `node scripts/integration/prepare-external-fixtures.mjs` -> `/home/user/ghostpay/.integration-fixtures/paths.json`
  (`RG_CONTRACTS_OUT`, gitignored). Checkout of upstream contract source: `.integration-fixtures/railgun-contract`.
- Existing dormant RAILGUN exit adapter: `packages/external-pools-railgun` (shield + unshield exit via injected
  `RailgunWalletPort`, 28 pass + 1 anvil test). DO NOT EDIT it (PR #996 and #1009 own changes there). Import/reuse only.
- Shared external-pool interface: `packages/external-pools` (`ExternalPoolAdapter`, manifest, vault, planner,
  `reviewShieldedPayment`). DO NOT EDIT (GP-CS-01 coordinator, PR #1007 own it). Import/reuse only.
- Prior evaluation (authoritative evidence, read): `docs/qualification/gp-cs-01/{README,PROTOCOL,EVIDENCE,AUDIT}.md`.
- Owner decisions: GP-CS-001 rev3 (commit 0799da94, `git show 0799da94a6fb0d4af85570ee7b616238bf2e48d3:docs/ai/GP-CS-001-OWNER-DECISIONS-REV3.md`).
  D1: "Evaluate RAILGUN; block activation pending independently verified BN254 security resolution."
  Owner scope 2026-12-15 (open PR #1008): Privacy Pools v2 selected (paused), RAILGUN deferred, FHE canceled,
  custom P14 crypto frozen. The owner's 2026-12-16 mission explicitly directs dormant RAILGUN evaluation/integration
  as an independent alternative -> recorded as owner decision to ratify; NOTHING may be activated.
- Network egress is open through a proxy: npm registry, raw.githubusercontent.com, IPFS gateway https://ipfs-lb.com,
  Sepolia JSON-RPC https://ethereum-sepolia-rpc.publicnode.com (READ-ONLY calls only). api.github.com only via `gh api`.
- Context7 MCP works: library ids `/railgun-community/wallet`, `/websites/railgun`, `/websites/deepwiki_railgun-community_wallet`
  (load via ToolSearch "select:mcp__Context7__query-docs"). Verify against installed `.d.ts` / source as final truth.
- Upstream npm latest (2026-12-16): @railgun-community/wallet 11.3.5, engine 9.9.1, shared-models 8.2.3,
  waku-broadcaster-client-web 10.0.1, poseidon-hash-wasm 1.0.3, curve25519-scalarmult-wasm 0.1.5, snarkjs 0.8.0.

## Hard restrictions (violations = mission failure)
- Non-custodial, client-side signing; static hosting; NO GhostPay backend/relayer/database; NO new smart contracts
  (deploying UNMODIFIED upstream RAILGUN contracts on a LOCAL anvil 31337 for synthetic tests is allowed, as the repo
  already does); NO custom cryptography (no EC arithmetic, hashes, proof systems — use upstream libs only);
  testnet/synthetic assets only; NEVER broadcast to any public chain (Sepolia = read-only eth_call/getCode/getLogs);
  NEVER mainnet; NO FHE; do not touch Privacy Pools packages; keep RAILGUN disabled by default; never weaken proof
  verification, PPOI/eligibility, or security params for speed/compat; no secrets in code/logs; synthetic mnemonics only.
- Do not edit files outside your owned paths. Do not `git commit`, `git push`, or change branches unless your brief
  says so. Do not edit package-lock.json except as your brief allows. No force operations.
- New runtime deps inside `packages/*` are FORBIDDEN in this mission (licence gate D7: engine imports GPL-3.0
  circomlibjs; RAILGUN circuits have no licence). The real SDK lives ONLY in the isolated harness
  `tools/railgun-qualification/` (own package.json + own lockfile, not an npm workspace, never shipped to Pages).
- Never claim unrun checks passed. Mark unverified facts [UNVERIFIED]. Cite sources (URL + commit/version) for facts.
- Do not claim anonymity/untraceability. Tor compatibility != on-chain confidentiality.

## Package conventions (copy from packages/external-pools-railgun)
ESM, TypeScript 5.9.3, vitest 5.0.5 + @vitest/coverage-v8 5.0.5, fast-check 4.10.2, eslint 10.15.0 +
typescript-eslint 8.73.0, @types/node 22.20.5, prettier 3.9.10 (all already in root lockfile). `UNLICENSED`, `private`.
Coverage thresholds >= statements 95 / branches 90 / functions 95 / lines 95. Add README.md + DEVIATIONS.md.
New workspaces are auto-included by CI rest shards. Regenerate package map only if coordinator asks.

## Report format (caveman, compact). Final message = report, nothing else:
TASK | SCOPE (owned paths touched) | RESULT | EVIDENCE (exact commands + actual pass/fail counts + timings) |
FINDINGS (severity, evidence) | UNVERIFIED | BLOCKERS | OWNER DECISIONS NEEDED | FILES CHANGED (list)
