# Testnet runbook (local devnet and public testnets)

Sections 1 and 2 use a local Anvil chain. The [devnet log](devnet-e2e-log.md) is historical local evidence.
Section 3 is for a human operator after explicit owner approval of the target testnet and actions. This candidate
has no signed public testnet deployments. Keep payments disabled and the release unsigned while qualification
is pending. The payments-disabled Pages demo does not authorize a deployment or broadcast.

See the [deployment runbook](deployment-runbook.md) for fee-recipient and signing requirements and the
[chain matrix](chain-matrix.md) for the evidence required on each testnet.

## 0. Prerequisites

- Node 22, `npm ci`, `npm run build:libs`.
- Foundry 1.8.5 (`forge`, `cast`, `anvil`) on your `PATH`. `packages/contracts/foundry.toml` pins solc 0.8.28.
- Run `(cd packages/contracts && forge build)` once for the Anvil tests and rehearsal. Run other commands from the repository root.

## 1. Local devnet (no wallet, no coins, no network)

```sh
bash scripts/devnet/up.sh        # anvil :8545 chain 31337 + announcer, router, sweep relayer, USDC/DAI (permit) and USDT (plain) mocks
node scripts/devnet/e2e.mjs      # add --write-log to rewrite docs/operators/devnet-e2e-log.md
bash scripts/devnet/down.sh      # stop anvil, delete generated manifest/state
```

`up.sh` reuses existing state when it finds router code. Fresh setup writes
`deployments/31337.json` and `scripts/devnet/.state/devnet.json`, and removes the legacy public copy.
It never stages the unsigned manifest in the web app. Chain 31337 is absent from the client registry.
Use an isolated checkout because `down.sh` removes these generated files. Keep local changes to the tracked
31337 fixture out of release commits.

Check for the final `E2E OK` line. The script uses public Anvil accounts and starts the local
`apps/relayer` process. It checks balances for ETH, a USDC permit and USDT and DAI approvals. The scanner
finds all four payments. The script sweeps ETH directly and funds gas before sweeping USDT.
It uses permits for the relayer sweeps of USDC and DAI. A replay must return `409 nonce_used`. These local mock assets
do not establish token support on any public chain.

The router fee comparison requires Anvil. Run `REQUIRE_ANVIL=1 npm test -w @ghostpay/chain-adapters -- src/router.anvil.test.ts`.
Check manifest generation with `node --test scripts/testnet/make-manifest.test.mjs`.

## 2. Rehearse a public-testnet deployment locally (still no wallet)

Use a nonzero local test recipient distinct from the Anvil deployer for `LOCAL_FEE_RECIPIENT`.

```sh
FEE_RECIPIENT="$LOCAL_FEE_RECIPIENT" bash scripts/testnet/deploy.sh base-sepolia rehearse
```

The rehearsal uses a temporary Anvil chain with the target ID and the locally compiled announcer at the
canonical ERC-5564 address. With this local reference, the driver warns and clears a supplied
`EXPECTED_ANNOUNCER_CODEHASH` for the rehearsal deployment only. To check the pin locally, also supply
`REHEARSE_ANNOUNCER_RUNTIME_HEX` as nonempty, even-length, `0x`-prefixed runtime bytecode.

The driver still refuses an existing `broadcast/Deploy.s.sol/<chainId>/run-latest.json` under
`packages/contracts`. It keeps the broadcast and cache files for `Deploy.s.sol` and `SmokeSepolia.s.sol`
in a temporary directory, builds the manifest from that rehearsal's broadcast and removes only that
directory on exit. Check for `REHEARSAL OK for base-sepolia (84532)` in the final line.

### Driver and client coverage

| Scope | Testnets |
| --- | --- |
| Deployment driver and enabled client | `sepolia` (11155111), `base-sepolia` (84532), `op-sepolia` (11155420), `arbitrum-sepolia` (421614), `polygon-amoy` (80002) |
| Driver only | `hoodi` (560048) |
| Enabled client only | BNB Smart Chain Testnet (97), Avalanche Fuji (43113) |

`scripts/testnet/deploy.sh` and the built-in allowlist in `packages/contracts/script/DeployBase.s.sol` cover
six testnets. Neither includes 97 or 43113. Those two require an explicit operator decision on
`ALLOWED_CHAIN_IDS` for the contract script. This guide grants no such approval. For chain 31337, `DeployBase.s.sol`
requires `ALLOW_LOCAL=1` unless the chain is explicitly allowlisted.

The seven enabled testnets in `packages/chain-adapters/src/config/chains.ts` identify eligible client networks.
Each still requires verified configuration, a signed deployment and independent readback. Check the token
and feed rows separately. Chain 97 currently has no allowlisted ERC-20. All configured mainnets are disabled.

## 3. Public testnet (owner approval required)

The examples use Ethereum Sepolia. Stop without owner approval for that network, custody of a funded testnet
deployer account, the designated fee recipient and approved RPC providers. Confirm explicit authorization
for each broadcast. No step in this guide enables payments on the Pages demo.

1. **Confirm custody and funding.** Use the designated testnet keystore and enough testnet ETH for the
   reviewed deployment. Never reuse a mainnet key. Verify any token addresses against the issuer’s sources.
2. **Confirm the owner-approved fee recipient** is distinct from the deployer and meets the requirements
   in the [deployment runbook](deployment-runbook.md).
3. **Check the canonical announcer.** The client requires `0x55649E01B5Df198D18D95b5cc5051630cfD45564`.
   A custom announcer cannot qualify a client deployment. Stop if the code is absent. Compare runtime hashes
   and record independent provider evidence for both the announcer and registry as described in the
   [chain matrix](chain-matrix.md).
4. **Simulate first.** Set `RPC_URL`, `FEE_RECIPIENT` and the public `DEPLOYER_ADDRESS` for the approved
   testnet. The default mode runs the pre-deployment checks and simulation without broadcasting.
   ```sh
   bash scripts/testnet/deploy.sh sepolia
   ```
   Check for `SIMULATION ONLY: nothing was broadcast.`
5. **Only the authorized operator may broadcast.** Confirm the approved signer, matching chain ID and
   absence of an earlier `run-latest.json`. The example assumes an existing keystore account named
   `ghostpay-testnet`.
   ```sh
   CONFIRM_BROADCAST=1 KEYSTORE_ACCOUNT=ghostpay-testnet bash scripts/testnet/deploy.sh sepolia broadcast
   ```
   Before it sends anything, the driver runs `make-manifest.mjs --check-rpc` and requires it to print the expected
   chain ID. `RPC_URL` must be an `http(s)` URL, not `ws(s)`. Give the final URL: that script follows no redirect
   and takes no `.onion` name. The refusal does not show the reason. To see it, run the same check by hand from the
   repository root:
   ```sh
   node scripts/testnet/make-manifest.mjs --check-rpc --rpc "$RPC_URL"
   ```
   It prints the chain ID when it works. The output of a failed run can show the URL with its API key, so do not
   paste it into tickets, chats or logs.
   After a successful broadcast, `make-manifest.mjs` writes an unsigned `deployments/11155111.json`.
   `SmokeSepolia.s.sol` checks the deployment with read-only calls. The driver finishes with
   `DEPLOYED sepolia (11155111)`. It leaves the web bundle unchanged.
6. **Verify sources.** `scripts/testnet/verify-sources.sh sepolia` prints commands by default. Only a
   separately authorized operator may submit them with `CONFIRM_VERIFY=1`. Check the explorer’s current
   requirements for `ETHERSCAN_API_KEY` or `VERIFIER_URL` and keep credentials out of shell history.
7. **Review and sign the deployment manifest.** Follow sections 4 through 7 of the
   [deployment runbook](deployment-runbook.md). Verify the exact commit, code and immutable values.
   Only the approved offline signer may sign the validated manifest. The reviewed PR must include the same
   signed bytes in `deployments/11155111.json` and `apps/web/deployments/11155111.json`.
8. **Qualify the payment journey separately.** A read-only deployment check cannot demonstrate an invoice
   payment. After the owner approves the test build and wallet transactions, verify invoice creation, payment,
   finality, scanning, receipts, reconciliation and reviewed sweeps. Retain the required evidence in the
   approved test records. Keep wallet identifiers and transaction history out of public logs.

## 4. Rollback

The contracts are immutable. A rollback stops further use of the deployment.

1. Preserve the deployment and broadcast evidence. Remove the affected `deployments/<chainId>.json` and
   `apps/web/deployments/<chainId>.json` in a reviewed change and mark the matrix evidence pending.
   An already distributed build retains its bundled manifest. Follow the owner-controlled release process
   to replace it with a payments-disabled build.
2. Stop use of the affected chain in any separately operated relayer.
3. Reconcile any incomplete broadcast before the owner decides on a replacement. `deploy.sh` refuses to
   overwrite an existing `run-latest.json`. Preserve it for review.
4. For a manifest correction, repeat independent checks, offline signing and review before any new build.

## 5. Files

| Path | Purpose |
|---|---|
| `scripts/devnet/{up,down}.sh`, `lib.sh`, `write-state.mjs` | local anvil + deploy + manifest |
| `scripts/devnet/e2e.mjs` | scripted end-to-end on the devnet |
| `scripts/testnet/deploy.sh` | simulate / rehearse / broadcast driver (guards above) |
| `scripts/testnet/make-manifest.mjs` (+ `.test.mjs`) | broadcast json + chain reads -> validated `deployments/<chainId>.json` |
| `scripts/testnet/verify-sources.sh` | `forge verify-contract` wrapper |
| `packages/contracts/script/devnet/` | `DeployDevnet.s.sol`, devnet-only mock stablecoins |
| `packages/contracts/script/SmokeSepolia.s.sol` | read-only post-deploy check for any allowed chain |
| `infra/devnet/` | docker-compose + Dockerfiles, UNTESTED (no Docker daemon available) |
