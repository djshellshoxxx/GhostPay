# Deployment runbook (contracts and manifests)

This guide covers `GhostPayRouter`, `GhostPaySweepRelayer` and their signed manifests for the standard
testnet beta. This candidate ships no signed testnet deployments. Keep payments disabled and the release
unsigned pending owner approval and qualification. Mainnets remain disabled.

Only the owner can authorize a public testnet deployment or broadcast. Confirm the target chain, funded
deployer, fee recipient, RPC providers and approval before acting. The [testnet runbook](testnet-runbook.md)
distinguishes local rehearsal from public operations and lists the supported networks.

## 1. Before you start

- Contracts are **immutable**. There is no owner, pause, rescue or fee setter. A mistake in `FEE_RECIPIENT` or `ANNOUNCER` means deploying again and publishing a new manifest.
- Use Foundry 1.8.5 and solc 0.8.28 from a clean checkout of the exact commit that will be recorded in the manifest.
  `packages/contracts/foundry.toml` pins the compiler. Run `forge build`, `forge test` and `forge fmt --check` in
  `packages/contracts` first.
- Use the approved testnet keystore for the deployment driver. Keep private keys out of commands and shell history.

## 2. Fee recipient requirements

The fee recipient is an immutable constructor argument of the router, recorded in the manifest and shown to payers. Obtain the owner’s approval of the exact address for each testnet.

| Requirement | Why |
|---|---|
| Must accept native currency | If the recipient rejects a fee, `payNative` reverts for amounts of at least 400 base units. A contract recipient triggers a script warning. Require independent evidence that the recipient accepts native fees. |
| Hardware wallet or multisig | A compromised fee key can divert the fees it holds. |
| Separate from the broadcaster | The deployment script rejects a recipient equal to the broadcaster. |
| Eligible to receive each allowlisted token | If an issuer blocks the recipient, router payments of that token with a nonzero fee revert. The immutable router cannot redirect those fees. |
| Distinct from the router and relayer addresses. | The manifest validator rejects collisions. |
| Same on every chain? Not required. | A different recipient per chain is allowed and recorded per manifest. Same-address-on-all-chains is not guaranteed for contract wallets. |
| Recoverable under your own key-loss plan. | Losing the recipient key loses fees; there is no way to change it in the contract. |
| Public by design. | The address and all fee flows are visible on-chain and in the app. |

Monitor issuer blacklist and pause events and the revert rate of router calls. Rehearse the migration procedure in section 8 on an approved testnet.

## 3. Deploy the core contracts

Set these environment variables locally. Keep operator credentials out of version control.

| Variable | Required | Meaning |
|---|---|---|
| `FEE_RECIPIENT` | yes | See section 2. Reverts when unset, zero or equal to the broadcaster. |
| `ANNOUNCER` | no | Defaults to the canonical `0x55649E01B5Df198D18D95b5cc5051630cfD45564`. Any other address is rejected unless `ALLOW_CUSTOM_ANNOUNCER=1`. |
| `ALLOW_CUSTOM_ANNOUNCER` | no | A script override cannot qualify a deployment for the client. The client requires the canonical address on configured chains. |
| `EXPECTED_ANNOUNCER_CODEHASH` | no | Simulation and broadcast check the supplied hash. Only local rehearsal with the compiled reference warns and ignores it. Supply `REHEARSE_ANNOUNCER_RUNTIME_HEX` to rehearse with the pinned runtime. Record independently confirmed runtime hashes for matrix acceptance. |
| `GAS_MULTIPLIER` | no | The testnet driver accepts an integer percentage from 100 through 1000 for Forge's deployment gas estimate. Leave unset for Forge's default. |
| `ALLOWED_CHAIN_IDS` | outside the built-in list | The contract script accepts explicit extra chain IDs. The built-in list covers Sepolia, Base Sepolia, OP Sepolia, Arbitrum Sepolia, Polygon Amoy and Hoodi. Owner approval is separate. |
| `ALLOW_LOCAL` | no | `1` additionally allows chain ID 31337 (Anvil). |

Use the guarded driver and approval steps in the [testnet runbook](testnet-runbook.md). Hoodi is absent from
the client registry. BNB Smart Chain Testnet (97) and Avalanche Fuji (43113) have client entries but no
driver aliases or built-in deployment approval. Do not treat client eligibility as authorization to deploy.

The script requires announcer code, checks the optional hash and reads back the router and sweep relayer
configuration. It verifies `FEE_RECIPIENT`, `ANNOUNCER`, `FEE_BPS == 25`, nonempty code and a nonzero
`DOMAIN_SEPARATOR`. Preserve the output and ignored `broadcast/` records privately.

Where a chain has no ERC-5564 announcer, deploying the CC0 reference through the deterministic deployer with the ERC's salt, and comparing code hashes, is specified but **not scripted** (audit C-21, G-22). Do not enable such a chain until that exists.

### Policy contracts (experimental; skip unless ADR-0014 changes)

`script/DeployPolicy.s.sol` needs `FEE_RECIPIENT`, `FEE_TOKEN`, `FLAT_FEE` (in token base units), `MAX_FLAT_FEE` (hard upper bound that guards decimals typos) and the same chain variables. `FLAT_FEE != 0` also needs `FEE_TOKEN_FREEZE_ACK` equal to `FEE_TOKEN`: an upgradeable or fee-switch fee token can freeze the counterfactual funds of every policy the factory creates (residual N1), so the script refuses a fee-charging factory without that token-specific statement; prefer `FLAT_FEE=0`. Do not deploy it for real use: there is no client support and no recovery path.

## 4. Verify what you deployed

1. Verify source on the block explorer for each contract (compiler 0.8.28, optimizer 200 runs, EVM `cancun`, constructor arguments).
2. Repeat the reads through an independent RPC provider. Use its URL for `RPC` and set `ROUTER` and
   `SWEEP_RELAYER` to the recorded addresses.

```bash
cast call "$ROUTER" "FEE_RECIPIENT()(address)" --rpc-url "$RPC"
cast call "$ROUTER" "FEE_BPS()(uint256)"       --rpc-url "$RPC"   # 25
cast call "$ROUTER" "ANNOUNCER()(address)"     --rpc-url "$RPC"
cast codehash "$ROUTER" --rpc-url "$RPC"
cast codehash "$SWEEP_RELAYER" --rpc-url "$RPC"
```

3. Check the deployment transactions on the explorer: the `from` is the intended deployer, the chain id is right.
4. The driver runs `SmokeSepolia.s.sol` after deployment. It reads code and configuration, including the router
   fee, fee recipient, announcer and sweep relayer domain separator. It sends no transactions. Collect separate
   evidence of the approved payment, scan and sweep journeys before claiming public testnet qualification.

## 5. Compute the bytecode hashes for the manifest

`bytecodeHashes.<contract>` is `keccak256` of the **runtime** bytecode on chain: `cast codehash <address>` (equivalently `cast keccak $(cast code <address>)`).

Caveats you must understand before treating the hash as proof of anything:

- `foundry.toml` sets `bytecode_hash = "none"` and `cbor_metadata = false`, so there is no metadata hash in the code and the same source/compiler/settings yield the same bytes.
- The router's runtime code embeds `ANNOUNCER` and `FEE_RECIPIENT` (immutables); the sweep relayer's embeds its own address and EIP-712 domain separator (OpenZeppelin `EIP712`). Hashes therefore differ between deployments from identical source. To check a hash independently, rebuild at the manifest `commit` with the same compiler settings, deploy on a local anvil with the same constructor arguments (and, for the relayer, a matching chain id and address), and compare `cast codehash`, or compare code after masking immutables. **No script in this repository does this yet.**
- A matching hash proves the bytes, not that the source is safe.

## 6. Create the manifest

The driver calls `scripts/testnet/make-manifest.mjs` with the broadcast record and chain reads. It validates
the unsigned record against `deployments/schema.json` and the chain adapter, then writes
`deployments/<chainId>.json`. It never copies this unsigned output to the web app.

Have a reviewer independent of the deployer compare the chain ID, addresses, fee of 25 basis points, deployment
transactions, build commit, compiler version, date and runtime hashes against the build records, explorer and
independent RPC readback. Preserve this evidence with the deployment record. See
[Deployment manifest](../DEPLOYMENT_MANIFEST.md) for the validation rules.

## 7. Sign and review the deployment

1. The owner-approved offline signer signs the validated deployment using the structured `manifestDigest`
   procedure in [Deployment manifest](../DEPLOYMENT_MANIFEST.md). Verify the signer’s public key through
   an independent channel. Keep the private key offline.
2. Place the signed file in `deployments/<chainId>.json` and copy the identical bytes to
   `apps/web/deployments/<chainId>.json`. Supply the approved compressed public key through
   `GHOSTPAY_RELEASE_PUBKEYS`. From the repository root after `npm run build:libs`, run
   `npm run validate:deployments -w @ghostpay/web`. For any bundled deployment, validation requires an approved
   public key and valid signature. An empty directory can pass without qualifying any deployment.
3. Submit both signed copies for independent review. Compare the files byte for byte. Record the SHA-256
   checksum of the signed deployment and its independent readback report in the [chain matrix](chain-matrix.md).
   Check pending cells with `node scripts/check-chain-matrix.mjs --pending-json`. The strict
   `node scripts/check-chain-matrix.mjs --release` gate requires all mandatory evidence for every enabled chain.
4. Keep deployment signing separate from the owner-controlled [release qualification](release-candidate-qualification.md)
   and [release signing](release-and-verify.md) gates. Require the [chain checklist](chain-enablement-checklist.md),
   approvals and successful checks on the exact candidate before release. No command here authorizes publication.

The web app validates signed manifests at build time and loads them from the bundle. It performs an on-chain
readback before payments. Editing a public directory cannot change the manifests in a distributed bundle.
The Pages build defaults to an empty deployment directory. Keep the approved demo payments-disabled.

## 8. Migration procedure for a replaced router

A router defect, blocked fee transfers or a compromised recipient may require a replacement. The owner must approve the replacement. The router fee remains 25 basis points.

1. **Stop use of the affected deployment.** Follow the [rollback procedure](testnet-runbook.md). The client selects its router from the bundled manifest. Invoice links contain no router address.
2. **Deploy the new router** from a reviewed commit (sections 3-5). New immutables mean a new address.
3. **Generate the replacement manifest** for the same chain ID under section 6. Keep the previous manifest in version history.
4. **Repeat signing, review and release qualification** under section 7. Users on old builds retain the old router until they update.
5. **For any separately operated relayer**, require a matching signed record and check `/v1/info` before resuming use.
6. **Tokens left in the old router?** The router holds nothing between transactions; accidental transfers to it are unrecoverable by design.
7. **Scanners.** Retain the previous signed deployment and its evidence for historical verification. Reconcile payments against the router that processed them.
8. **Write down** what happened, the dates and both manifests' commits.

## 9. Checklist

- [ ] Owner-approved hardware wallet or multisig, distinct from the broadcaster and tested to receive native fees.
- [ ] Deployed from a clean checkout at a recorded commit; full script output saved.
- [ ] Sources verified on the explorer; immutables read back with a different RPC.
- [ ] Bytecode hashes recorded with the immutable caveat understood.
- [ ] Both signed manifest copies match, pass validation and have independent review.
- [ ] Chain, token, feed and deployment evidence passes the strict release matrix gate.
- [ ] Read-only deployment smoke check recorded separately from authorized end-to-end payment evidence.
- [ ] Migration procedure rehearsed on a testnet.
