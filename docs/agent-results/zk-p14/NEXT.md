# GhostPay P14 ZK Shielded Payments — Next Action

- **Next Component:** `ZK06` — Real browser-compatible witness and proof generation
- **Worktree:** `/home/antigravity/djshellshoxxx/ghostpay-zk`
- **Branch:** `agent/zk-shielded-payments`
- **Resume Steps:**
  1. Adopt `#816` + `#859` `pool-prover` worker/browser files (`prover.ts`, `workerClient.ts`, `browserArtifacts.ts`, `worker.ts`, `index.ts`, `snarkjs.d.ts`, `package.json`, `README.md`, `DEVIATIONS.md`) and unit/worker/witness-capture tests.
  2. Adopt `#859` `packages/pool-circuits/test/prover-witness.security-acceptance.test.ts` (verifying `pool-circuits` workspace dep resolution cleanly without corrupting `package-lock.json`).
  3. Run `npm run build -w @ghostpay/pool-prover`, `REQUIRE_CIRCUITS=1 npm test -w @ghostpay/pool-prover`, lint & typecheck, real Node + real headless Chromium (`/opt/ms-playwright/chromium-1255/chrome-linux64/chrome`) Web Worker Groth16 proving harness, commit & push ZK06 checkpoint.
