# GhostPay P14 ZK Shielded Payments — Next Action

- **Next Component:** `ZK04` — Circuit constraints: value conservation and range checks
- **Worktree:** `/home/antigravity/djshellshoxxx/ghostpay-zk`
- **Branch:** `agent/zk-shielded-payments`
- **Resume Steps:**
  1. Create `packages/pool-circuits/test/circuit-constraints.test.ts` testing real `Withdraw(32)` + `CommitmentHasher` witness & Groth16 proof boundaries (wrap-around, `>= 2^128` overflow, exact `2^128-1` boundary, reused nullifier, label mutation, stray ASP fields when `aspEnabled=0`, `aspEnabled=2`, wrong depth/index/siblings, `>= SNARK_SCALAR_FIELD` public signals, cross-proof `pi_a`/`pi_b`/`pi_c` splicing).
  2. Run `REQUIRE_CIRCUITS=1 npm test -w @ghostpay/pool-circuits`, `forge test --root packages/pool-contracts --match-contract RealProofTest`, `git diff --exit-code packages/pool-circuits/SHA256SUMS packages/pool-circuits/vkeys packages/pool-circuits/verifiers`, lint & typecheck.
  3. Update ledger, commit, and push ZK04 checkpoint (`#859` `proof-boundary.security-acceptance.test.ts` full port follows once hardened `verify()`/`terminateProver` land in ZK06/ZK07).
