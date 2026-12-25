# Run sheet: first deployment on Base Sepolia (84532)

One page for the owner. It deploys the router and the sweep relayer on one public **testnet** and ends with a signed manifest in a pull request. No mainnet, no release, and no payments until that pull request is merged. Background: [testnet runbook](testnet-runbook.md), [deployment runbook](deployment-runbook.md). Do not run the testnet runbook's broadcast example: it is for Ethereum Sepolia, where it fails and costs gas (see the end of this page).

**You need:** Bash as a normal user at the repository root, Node 22, Foundry 1.8.5, a clean checkout of the reviewed commit, a testnet-only deployer keystore with about 0.001 Base Sepolia ETH (the simulation on 2026-12-24 asked for 0.000033), and a fee recipient that is not the deployer and can receive ETH.

**Contracts are immutable.** A wrong fee recipient or commit cannot be repaired, only replaced.

Use one terminal for steps 1 to 3. In a new one, paste the two `export` lines again and compare the fee recipient again.

## 1. Rehearse and simulate (sends nothing)

Fill in the two addresses in EIP-55 spelling. No key is used here.

```bash
clear
export RPC_URL=https://sepolia.base.org
export FEE_RECIPIENT=PASTE_FEE_RECIPIENT DEPLOYER_ADDRESS=PASTE_DEPLOYER_ADDRESS
( set -euo pipefail
  test -z "$(git status --porcelain)" || { echo "STOP: the checkout is not clean"; exit 1; }
  npm ci --ignore-scripts
  npm run build:libs
  (cd packages/contracts && forge build)
  node scripts/testnet/rehearse-fork.mjs --chain 84532
  EXPECTED_ANNOUNCER_CODEHASH=0x80ed491c57edc6d92b5a85cc7db2dfeb40bbab52476b5b09b9b21c5c907b77c4 \
    bash scripts/testnet/deploy.sh base-sepolia simulate
  echo "deployer nonce: $(cast nonce "$DEPLOYER_ADDRESS" --rpc-url "$RPC_URL")"
  git rev-parse HEAD )
```

Go on only after both `FORK REHEARSAL OK for Base Sepolia` and `SIMULATION ONLY: nothing was broadcast.` Compare the printed fee recipient, character by character, with a separate record of the approved address. Write down the deployer nonce and the commit.

## 2. Broadcast (the only step that spends)

If the keystore does not exist yet, create it with `cast wallet import ghostpay-testnet --interactive`. Never paste a key into a command.

The script prints `FEE_RECIPIENT` again before it asks for the keystore password. Compare it once more with your record. If it differs, press Ctrl-C instead of typing the password.

```bash
clear
( set -euo pipefail
  test -z "$(git status --porcelain)" || { echo "STOP: the checkout is not clean"; exit 1; }
  read -rp "Reviewed commit, all 40 characters: " want
  test "$(git rev-parse HEAD)" = "$want" || { echo "STOP: this is not the reviewed commit"; exit 1; }
  CONFIRM_BROADCAST=1 KEYSTORE_ACCOUNT=ghostpay-testnet \
  EXPECTED_ANNOUNCER_CODEHASH=0x80ed491c57edc6d92b5a85cc7db2dfeb40bbab52476b5b09b9b21c5c907b77c4 \
    bash scripts/testnet/deploy.sh base-sepolia broadcast )
```

Expect `SMOKE OK` and `DEPLOYED base-sepolia (84532)`. It writes the unsigned `deployments/84532.json`. Keep `broadcast/Deploy.s.sol/84532/` and `cache/Deploy.s.sol/84532/` in `packages/contracts`: they are the deployment record.

**If it stopped before `DEPLOYED`,** stay in this checkout. Git ignores the record of what was sent, so a new clone would not know about it and could deploy a second router. Look for `packages/contracts/broadcast/Deploy.s.sol/84532/run-latest.json`. Repeat step 2 only if that file does not exist **and** `cast nonce "$DEPLOYER_ADDRESS" --rpc-url "$RPC_URL"` still prints the nonce from step 1. If the file exists, use this block instead. It sends only what is missing, through the endpoint saved by the first run, and nothing when both contracts already exist:

```bash
clear
( set -euo pipefail
  record=broadcast/Deploy.s.sol/84532/run-latest.json; field() { node -p "JSON.parse(require('fs').readFileSync('deployments/84532.json','utf8')).$1"; }
  (cd packages/contracts && forge script script/Deploy.s.sol --rpc-url "$RPC_URL" --resume --slow --account ghostpay-testnet)
  node scripts/testnet/make-manifest.mjs --rpc "$RPC_URL" --broadcast "packages/contracts/$record" --out deployments/84532.json
  export ROUTER=$(field router) SWEEP_RELAYER=$(field sweepRelayer)
  cd packages/contracts && forge script script/SmokeSepolia.s.sol --rpc-url "$RPC_URL" )
```

## 3. Wait for finality, read back, verify sources

Base Sepolia needs about half an hour to finalize on Ethereum. The readback asks two providers run by different operators and stops with `not final yet` until both deployment transactions are final. Then run the block again.

```bash
clear
( set -euo pipefail
  node scripts/testnet/collect-evidence.mjs readback --manifest deployments/84532.json --out ../readback-84532-unsigned.json
  bash scripts/testnet/verify-sources.sh base-sepolia )
```

Expect `READBACK OK for Base Sepolia (84532)`. The last command only prints the source verification commands. To submit them, set `ETHERSCAN_API_KEY` in the environment and run it again with `CONFIRM_VERIFY=1`.

## 4. Sign offline and open the pull request

1. Have a second person compare every field of `deployments/84532.json` with the explorer, the commit from step 1, and their own record of the approved fee recipient. The readback cannot confirm `commit`, `date` and `solcVersion`.
2. Sign with the release key on the offline machine. The signer and its commands come with [pull request 1082](https://github.com/djshellshoxxx/GhostPay/pull/1082), which also lets the other CI web builds read the release key. Until it has merged, stop here and keep the unsigned file.
3. Choose the [serving origin](../pages/README.md#serving-origin-read-before-publishing). Set two repository variables: `GHOSTPAY_PAGES_ORIGIN` to that origin, and `GHOSTPAY_RELEASE_PUBKEYS` to the compressed release **public** key. Without them the checks of the pull request fail: every web build refuses a manifest without the key, and the Pages build refuses the default shared `github.io` origin unless `GHOSTPAY_PAGES_ALLOW_SHARED_ORIGIN=testnet` accepts that risk.
4. Run the readback again on the signed file with `--out docs/chains/evidence/readback-84532.json`. Its `manifestSha256` is the checksum the matrix needs.
5. In one reviewed pull request: the signed file in `deployments/` and, byte for byte the same, in `apps/web/deployments/`; the readback report; and `chains[84532].deployment` in `packages/chain-adapters/config/matrix.json`. Before that, run `node scripts/check-chain-matrix.mjs` and `GHOSTPAY_RELEASE_PUBKEYS=PUBLIC_KEY npm run validate:deployments -w @ghostpay/web`.

Opening the pull request enables nothing. **Merging it does:** the next web build published with that key and an approved origin offers Base Sepolia payments.

## Stop conditions

Stop, change nothing and keep the output when any of these happens.

| When | Sign | Do |
| --- | --- | --- |
| Any | A line with `FAIL`, `REFUSED`, `STOP` or `Error`, or no go-ahead line at the end | Stop at that step. The rows below cover the usual causes. |
| 1 | `announcer codehash differs`, `no code` at the announcer, or `RPC_URL reports chain id` | The RPC endpoint is wrong or lying. Do not work around the check. |
| 1 | `FEE_RECIPIENT equals the broadcaster`, `AddressNotChecksummed`, or the fee recipient has code and nobody has tested that it accepts ETH | Fix the address before anything else. |
| 1 | `lack of funds` | The deployer has no Base Sepolia ETH, or `DEPLOYER_ADDRESS` is wrong. Compare the address first, then fund it and repeat step 1. |
| 1 | The commit is not the reviewed one, or a check is red | Get the right commit reviewed first. |
| 2 | `run-latest.json already exists`, or it stopped before `DEPLOYED` and that file exists | Do not delete the file or switch to another clone. Use the recovery block in step 2. |
| 2 | The file does not exist but the deployer nonce has changed | Something was sent from elsewhere. Look the deployer up on the explorer before anything else. |
| 3 | `DEPLOYMENT_UNVERIFIED`, a code hash difference, or fewer than two providers | Do not sign. Repeat with other endpoints through `GHOSTPAY_EVIDENCE_RPC_84532`. A repeated difference is an incident. |
| 4 | Any field differs, or a key ever appeared in a terminal, log or chat | Do not sign. Replace that key. |

**Undo:** contracts cannot be removed. Before the merge, close the pull request. After it, one reviewed change removes both manifest copies and sets `chains[84532].deployment` back to unverified; then publish a new web build. A site that is already published keeps offering payments until that build replaces it. Details: [rollback](testnet-runbook.md#4-rollback).

**Other testnets:** the same sheet works for OP Sepolia and Arbitrum Sepolia. Use a fresh checkout of the reviewed commit for each, because step 1 refuses the files that the first one left, and change the endpoint, the network name and every `84532`. On Ethereum Sepolia contract creation costs about seven times more gas than Foundry 1.8.5 estimates, so `deploy.sh` runs out of gas there: rehearse with `--gas-multiplier 800` and do not broadcast until the script can pass that value. Polygon Amoy and Avalanche Fuji have no canonical announcer, and BNB testnet and Fuji are not in the deployment script's allowlist.
