# GhostPay P14 ZK Shielded Payments — Next Action

- **Next Component:** `ZK02` — Commitment and nullifier correctness
- **Worktree:** `/home/antigravity/djshellshoxxx/ghostpay-zk`
- **Branch:** `agent/zk-shielded-payments`
- **Resume Steps:**
  1. Read `test-vectors/shielded-pool.json` lines 861–1441 and inspect `packages/pool-sdk/src/{notes,poseidon,core.test}.ts` + `packages/pool-circuits/src/hash.ts`.
  2. Add cross-language Poseidon (`t=2/3/4`), note commitment, precommitment, nullifierHash, `deriveNoteSecrets` HKDF domain separation, zero-scalar retry, and field bound tests (+ 1,000-vector `CommitmentHasher` witness parity).
  3. Run `npm test -w @ghostpay/pool-sdk`, `REQUIRE_CIRCUITS=1 npm test -w @ghostpay/pool-circuits`, `forge test --root packages/pool-contracts --match-contract SharedVectorsTest`, lint/typecheck, commit & push ZK02 checkpoint.
