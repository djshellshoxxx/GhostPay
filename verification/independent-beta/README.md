# Independent beta payment-state verification (W5)

A standalone black-box harness that drives the **unmodified, built** GhostPay web app (lean Pages profile) in
Chromium with two tabs of one browser profile, a mock EIP-1193/EIP-6963 wallet and a synthetic JSON-RPC chain, then
checks requirement-derived safety invariants. It does not import production modules, edit production code or tests,
or add dependencies. Ordinary CI does **not** run it; a green CI run is no evidence that this harness ran.

- Safety model, requirement citations, payer invariants I1–I8 / ambiguities A1–A6 and seller invariants SI1–SI12 /
  ambiguities SA1–SA10: [SAFETY_MODEL.md](SAFETY_MODEL.md)
- Results, findings and routing to other workers: [HANDOFF.md](HANDOFF.md); summaries live under `results/<run>/SUMMARY.md`. Per Owner Decision D7b (Option A), the 11 raw `results/<run>/run.json` records (17,134,685 bytes total) are intentionally omitted from this trimmed import and preserved on branch `nodata/elegant-tesla-kpeojx` at commit `429dc6e4ae4a539c4be5c2c50b97f3e00e2df867` ([PR #665](https://github.com/djshellshoxxx/GhostPay/pull/665), [results tree](https://github.com/djshellshoxxx/GhostPay/tree/429dc6e4ae4a539c4be5c2c50b97f3e00e2df867/verification/independent-beta/results)). The `results/m3-a13a2bb9/` run had no `SUMMARY.md` on that commit, so only its preserved [run.json](https://github.com/djshellshoxxx/GhostPay/blob/429dc6e4ae4a539c4be5c2c50b97f3e00e2df867/verification/independent-beta/results/m3-a13a2bb9/run.json) exists there.
- Positive controls P1 (payer: fresh profile, outside the accepted guarantee) and P2 (seller: a stale RPC hides a
  reorg) must be detected, or the run is a harness error;
  a scenario with no wallet handoff at all is also a harness error (vacuity guard)

## What it exercises (milestone 1)

One EVM chain/asset (Base Sepolia 84532, native ETH, via the repository's signed fake E2E deployment), one payment
intent **X** and an unrelated control intent **C**, both 0.5 ETH fixed-price invoices from a fresh seller key.
Each scenario runs in a fresh persistent browser profile (its own Chromium process): a seller tab creates the invoices and closes, then payer tabs **A** and
**B** act. Steps include interrupted wallet replies (hang with/without broadcast, error after broadcast, rejection),
reload, tab close/reopen, account and chain changes, RPC outages, mining, drops, reorgs, explicit status checks and
deliberate clears (accepted or dismissed) and genuine browser restarts (persistent profile relaunched). Every sequence ends with a fixed judgement suffix: retry X in both tabs,
pay C once, re-check X.

## Isolation

- App served by `harness/serve.mjs` on `127.0.0.1` only (origin `http://localhost:4173`, or `W5_PORT`). Chromium's
  resolver maps `localhost` to 127.0.0.1 and every other name to NOTFOUND.
- The RPC (`https://rpc.e2e.test`, plus `https://rpc2.e2e.test` for the seller's second provider) is answered by
  Playwright request interception inside the browser process; every other off-origin request is aborted, recorded and
  makes the run a harness error, as does an RPC method the mock does not implement.
- No live wallet, key with value, funds, third-party host or unbounded fuzzing. Generated runs are capped at 200
  sequences of at most 8 random steps; minimization is capped at 4 failures per run and 24 replays per failure.

## Run

Prerequisites: `npm ci --ignore-scripts && npm run build:libs` (repository setup), pre-installed Chromium at
`/opt/pw-browsers/chromium` (override with `GHOSTPAY_CHROMIUM`). From the repository root:

```bash
node --test verification/independent-beta/harness/selftest.test.mjs
```

Bounded property stress (scale 1–20; 10 runs 3000 random chain sequences):

```bash
W5_PROPERTY_SCALE=10 node --test verification/independent-beta/harness/selftest.test.mjs
```

```bash
node verification/independent-beta/harness/build.mjs --profile lean
```

```bash
node verification/independent-beta/harness/run.mjs --named --concurrency 3 --candidate origin/main
```

```bash
node verification/independent-beta/harness/run.mjs --seeds 1-24 --concurrency 3 --minimize
```

Milestones 2–3 (seller-side reconciliation; named M1–M15, P2 and seeded SG-*):

```bash
node verification/independent-beta/harness/seller-run.mjs --named --seeds 1-24 --concurrency 3 --candidate origin/main
```

`build.mjs` refuses to build when any production path differs from `HEAD`, builds exactly like
`apps/web/playwright.config.ts` (ephemeral signed fake manifest, public test key, no release commit) and fingerprints
`apps/web/dist`. `run.mjs` refuses to run if the bundle changed since that fingerprint or if any production path
differs from `--candidate` (default `origin/main`), and records source SHAs,
production-path diff against the pinned main, environment, command, seeds, every wallet handoff, chain log, dialog,
RPC method gaps, per-step observations, violations and ambiguities in `results/<run>/run.json` (generated locally; per Owner Decision D7b, do not commit raw `run.json` files to `main`). Exit status: 0 no
product-defect candidates, 1 candidates found, 2 harness error.

## Layout

| File | Role |
|---|---|
| `harness/chain.mjs` | synthetic chain: mempool, blocks, fork-tagged hashes, reorg, drop, truth |
| `harness/rpc.mjs` | JSON-RPC answers over the chain, outage mode, off-origin deny guard |
| `harness/wallet.mjs` | EIP-6963 shim + Node controller: scripted send behaviours, account/chain events, handoff log |
| `harness/app.mjs` (disclosure shim) | approves or, on request, cancels the app's "Review wallet disclosure" dialog by visible text; records each |
| `harness/app.mjs` | UI driver by accessible names / en.json text; generic storage observation |
| `harness/oracle.mjs` | invariants I1–I8, ambiguity classification |
| `harness/scenarios.mjs` | named scenarios N1–N15, control P1 and the seeded generator |
| `harness/run.mjs` | runner, bounded ddmin minimizer, run record |
| `harness/router-model.mjs` | contract model: `payNative` rules and events from `docs/CONTRACTS_SPEC.md` §1 |
| `harness/seller.mjs`, `seller-oracle.mjs`, `seller-scenarios.mjs`, `seller-run.mjs` | seller driver, invariants SI1–SI12, scenarios M1–M15 and P2, runner (second RPC, seller restart, backup, manual link) |
| `harness/selftest.test.mjs` | harness self-audit: chain/RPC/contract-model properties, oracle sensitivity to planted violations, review and audit regression fixtures, generator determinism |
